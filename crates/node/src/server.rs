use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Query, State, WebSocketUpgrade};
use axum::http::{header, HeaderMap, Method, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::camera::h264::encode_observatory_camera_frame;
use crate::config::is_valid_bearer_token;
use crate::drivers::MountAction;
use crate::http::{
    cors_middleware, driver_error_response, json_error, json_ok, parse_json_body,
    parse_json_value_or_empty, WsTicketStore,
};
use crate::mcp::handle_mcp_request;
use crate::pairing::{pairing_router, NodeActivity, PairingState, PAIRING_PATH};
use crate::planning::NightQuery;
use crate::service::{RigService, TargetsQueryParams};
use crate::types::{
    ObservatoryCameraServerAction,
    ObservatoryCameraStreamReady, ObservatoryEquipmentCommand, ObservatorySequence,
    ObservatorySequenceCommand, ObservatoryTargetKind, ObservatoryTargetSort, Target,
    OBSERVATORY_CAMERA_STREAM_PATH, OBSERVATORY_CAMERA_TIMESCALE,
};

const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const NODE_VERSION: &str = env!("CARGO_PKG_VERSION");

pub struct ServerOptions {
    pub rig: Arc<RigService>,
    pub port: u16,
    pub host: String,
}

pub struct StartedNodeServer {
    pub port: u16,
    pub host: String,
    pub url: String,
    pub activity: Arc<NodeActivity>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    handle: Option<JoinHandle<()>>,
}

impl StartedNodeServer {
    pub async fn close(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.handle.take() {
            let _ = handle.await;
        }
    }
}

#[derive(Clone)]
struct AppState {
    rig: Arc<RigService>,
    activity: Arc<NodeActivity>,
    ws_tickets: WsTicketStore,
}

fn peer_ip<B>(req: &Request<B>) -> Option<std::net::IpAddr> {
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| addr.ip())
}

fn is_ws_upgrade_headers(headers: &HeaderMap) -> bool {
    headers
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}

async fn is_http_authorized(state: &AppState, headers: &HeaderMap) -> Result<bool, Response> {
    let config = state
        .rig
        .get_config()
        .await
        .map_err(|err| json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", err))?;
    let auth_header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    Ok(is_valid_bearer_token(&config.token, auth_header))
}

fn rig_id_param(params: &HashMap<String, String>) -> Option<&str> {
    params
        .get("rig")
        .or_else(|| params.get("instance"))
        .map(String::as_str)
}

async fn require_auth_middleware(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    req: Request<Body>,
    next: Next,
) -> Response {
    if params.contains_key("token") {
        return json_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Query-string tokens are disabled; use Authorization: Bearer or a wsTicket.",
        );
    }
    let http_ok = match is_http_authorized(&state, req.headers()).await {
        Ok(ok) => ok,
        Err(resp) => return resp,
    };
    let ws_ok = !http_ok
        && req.uri().path() == OBSERVATORY_CAMERA_STREAM_PATH
        && is_ws_upgrade_headers(req.headers())
        && params
            .get("wsTicket")
            .is_some_and(|ticket| state.ws_tickets.consume(ticket));

    if http_ok || ws_ok {
        if let Some(ip) = peer_ip(&req) {
            state.activity.record(ip);
        }
        next.run(req).await
    } else {
        json_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Valid bearer token required.",
        )
    }
}

/// Unauthenticated callers only receive liveness; rig inventory requires a valid bearer token.
async fn health_handler(State(state): State<AppState>, req: Request<Body>) -> Response {
    if matches!(is_http_authorized(&state, req.headers()).await, Ok(true)) {
        if let Some(ip) = peer_ip(&req) {
            state.activity.record(ip);
        }
        let rigs = state.rig.list_rigs().await;
        return json_ok(json!({
            "ok": true,
            "version": NODE_VERSION,
            "role": "node",
            "rigs": rigs,
        }));
    }
    json_ok(json!({
        "ok": true,
        "version": NODE_VERSION,
        "role": "node",
    }))
}

/// A rig node has no app of its own: browsing to it explains where it fits.
const NODE_LANDING_HTML: &str = concat!(
    "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\">",
    "<title>Discovery rig node</title>",
    "<body style=\"font:16px system-ui;max-width:36rem;margin:3rem auto;padding:0 1rem;background:#09090b;color:#fafafa\">",
    "<h1>Discovery rig node</h1>",
    "<p>This PC runs a rig node: the bridge between its observatory software and your Discovery server.</p>",
    "<p>To pair it, open <b>http://127.0.0.1:3790/pair</b> on this PC (or use the tray icon), then paste the link in Discovery under <b>Rigs &rarr; Pair rig PC</b>.</p>",
    "</body>"
);

async fn fallback_handler(
    State(state): State<AppState>,
    method: Method,
    uri: axum::http::Uri,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let raw_path = uri.path();
    let trimmed = raw_path.trim_end_matches('/');
    let pathname = if trimmed.is_empty() { "/" } else { trimmed };

    if method == Method::GET
        && !pathname.starts_with("/api/")
        && pathname != "/mcp"
        && pathname != OBSERVATORY_CAMERA_STREAM_PATH
        && pathname != PAIRING_PATH
    {
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            NODE_LANDING_HTML,
        )
            .into_response();
    }

    if params.contains_key("token") {
        return json_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Query-string tokens are disabled; use Authorization: Bearer.",
        );
    }

    match is_http_authorized(&state, &headers).await {
        Ok(true) => json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("{method} {pathname} not found."),
        ),
        Ok(false) => json_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Valid bearer token required.",
        ),
        Err(resp) => resp,
    }
}

async fn status_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let status = state.rig.status(rig_id_param(&params)).await;
    json_ok(status)
}

async fn driver_status_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    match state.rig.driver_status(rig_id_param(&params)).await {
        Ok(envelope) => json_ok(envelope),
        Err(err) => driver_error_response(err),
    }
}

async fn guiding_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    match state.rig.guiding(rig_id_param(&params)).await {
        Some(guiding) => json_ok(json!({ "guiding": guiding })),
        None => json_ok(json!({})),
    }
}

async fn profiles_handler(State(state): State<AppState>) -> Response {
    let profiles = state.rig.profiles().await;
    json_ok(json!({ "profiles": profiles }))
}

async fn detect_handler(State(state): State<AppState>) -> Response {
    let paths = state.rig.detect().await;
    json_ok(json!({ "paths": paths }))
}

async fn discover_handler(State(state): State<AppState>) -> Response {
    match state.rig.discover().await {
        Ok(report) => json_ok(report),
        Err(detail) => json_error(StatusCode::BAD_REQUEST, "invalid_request", detail),
    }
}

async fn auto_setup_handler(State(state): State<AppState>, body: Bytes) -> Response {
    let val = match parse_json_value_or_empty(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let replace = val
        .as_object()
        .and_then(|m| m.get("replace"))
        .and_then(|v| v.as_bool())
        == Some(true);
    match state.rig.auto_setup(replace).await {
        Ok(result) => json_ok(result),
        Err(detail) => json_error(StatusCode::BAD_REQUEST, "invalid_request", detail),
    }
}

async fn targets_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let kinds = params.get("kinds").map(|raw| {
        raw.split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .filter_map(|s| serde_json::from_value::<ObservatoryTargetKind>(Value::String(s.into())).ok())
            .collect::<Vec<_>>()
    });
    let kinds = kinds.filter(|v| !v.is_empty());

    let sort = params
        .get("sort")
        .and_then(|s| serde_json::from_value::<ObservatoryTargetSort>(Value::String(s.clone())).ok());

    let min_altitude_deg = params
        .get("minAltitudeDeg")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite());

    let limit = params
        .get("limit")
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<usize>().ok());

    let query = params
        .get("query")
        .filter(|s| !s.is_empty())
        .cloned();

    let query_params = TargetsQueryParams {
        min_altitude_deg,
        kinds,
        query,
        sort,
        limit,
    };
    match state.rig.targets(query_params, rig_id_param(&params)).await {
        Ok(res) => json_ok(res),
        Err(err) => driver_error_response(err),
    }
}

async fn target_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let name = params
        .get("name")
        .map(|s| s.trim())
        .unwrap_or("");
    if name.is_empty() {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Missing target name.",
        );
    }
    match state.rig.target(name).await {
        Ok(target) => json_ok(target),
        Err(detail) => json_error(StatusCode::NOT_FOUND, "target_not_found", detail),
    }
}

async fn image_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let raw_index = params.get("index").map(String::as_str).unwrap_or("");
    if raw_index.is_empty() || !raw_index.chars().all(|c| c.is_ascii_digit()) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Invalid image index.",
        );
    }
    let Ok(index) = raw_index.parse::<usize>() else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "Invalid image index.",
        );
    };
    let retry = params.get("retry").map(String::as_str) == Some("1");
    match state.rig.image(index, rig_id_param(&params), retry).await {
        Ok(res) => ([(header::CACHE_CONTROL, "no-store")], json_ok(res)).into_response(),
        Err(err) => driver_error_response(err),
    }
}

async fn sequence_state_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    match state.rig.read_sequence(rig_id_param(&params)).await {
        Ok(sequence) => json_ok(json!({ "sequence": sequence })),
        Err(err) => driver_error_response(err),
    }
}

async fn sequence_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let command: ObservatorySequenceCommand = match parse_json_body(&body) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    match state
        .rig
        .sequence_command(command, rig_id_param(&params))
        .await
    {
        Ok(()) => json_ok(json!({ "ok": true })),
        Err(detail) => json_ok(json!({ "ok": false, "detail": detail })),
    }
}

async fn night_plan_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let query: NightQuery = match parse_json_body(&body) {
        Ok(q) => q,
        Err(resp) => return resp,
    };
    match state.rig.night_plan(query, rig_id_param(&params)).await {
        Ok(report) => json_ok(report),
        Err(err) => driver_error_response(err),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SequenceLoadBody {
    sequence: ObservatorySequence,
    save: Option<bool>,
}

async fn sequence_load_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let payload: SequenceLoadBody = match parse_json_body(&body) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let save = payload.save.unwrap_or(true);
    match state
        .rig
        .load_sequence_object(payload.sequence, rig_id_param(&params), save)
        .await
    {
        Ok((loaded, outline)) => json_ok(json!({ "loaded": loaded.name, "outline": outline })),
        Err(err) => driver_error_response(err),
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
enum MountPayload {
    Home,
    Park,
    Unpark,
    Stop,
    Slew {
        target: Target,
        center: Option<bool>,
    },
}

async fn mount_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let raw: MountPayload = match parse_json_body(&body) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let action = match raw {
        MountPayload::Home => MountAction::Home,
        MountPayload::Park => MountAction::Park,
        MountPayload::Unpark => MountAction::Unpark,
        MountPayload::Stop => MountAction::Stop,
        MountPayload::Slew { target, center } => MountAction::Slew {
            target,
            center: center.unwrap_or(false),
        },
    };
    match state.rig.mount_command(action, rig_id_param(&params)).await {
        Ok(result) => json_ok(json!({ "result": result })),
        Err(err) => driver_error_response(err),
    }
}

async fn equipment_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let command: ObservatoryEquipmentCommand = match parse_json_body(&body) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    match state
        .rig
        .equipment_command(command, rig_id_param(&params))
        .await
    {
        Ok(Some(message)) => json_ok(json!({ "ok": true, "message": message })),
        Ok(None) => json_ok(json!({ "ok": true })),
        Err(detail) => json_ok(json!({ "ok": false, "detail": detail })),
    }
}

#[derive(Deserialize)]
struct CameraServerBody {
    action: ObservatoryCameraServerAction,
}

async fn camera_server_handler(State(state): State<AppState>, body: Bytes) -> Response {
    let payload: CameraServerBody = match parse_json_body(&body) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    match state.rig.camera_server(payload.action).await {
        Ok(status) => json_ok(status),
        Err(detail) => json_error(StatusCode::BAD_REQUEST, "invalid_request", detail),
    }
}

async fn get_config_handler(State(state): State<AppState>) -> Response {
    match state.rig.get_config().await {
        Ok(cfg) => json_ok(json!({ "observatory": cfg.observatory })),
        Err(detail) => json_error(StatusCode::BAD_REQUEST, "invalid_request", detail),
    }
}

async fn patch_config_handler(State(state): State<AppState>, body: Bytes) -> Response {
    let raw = match parse_json_value_or_empty(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let patch = if let Some(obj) = raw.as_object() {
        if let Some(inner) = obj.get("observatory") {
            inner.clone()
        } else {
            raw
        }
    } else {
        raw
    };
    match state.rig.patch_observatory(patch).await {
        Ok(observatory) => json_ok(json!({ "observatory": observatory })),
        Err(detail) => json_error(StatusCode::BAD_REQUEST, "invalid_request", detail),
    }
}

async fn mcp_handler(State(state): State<AppState>, body: Bytes) -> Response {
    let payload = match parse_json_value_or_empty(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (status, maybe_body) = handle_mcp_request(&state.rig, payload).await;
    match maybe_body {
        None => status.into_response(),
        Some(res_body) => (
            status,
            [(header::CACHE_CONTROL, "no-store")],
            Json(res_body),
        )
            .into_response(),
    }
}

async fn ws_ticket_handler(State(state): State<AppState>) -> Response {
    let ticket = state.ws_tickets.issue();
    json_ok(json!({ "ticket": ticket, "expiresInMs": 30_000 }))
}

async fn camera_ws_handler(
    State(state): State<AppState>,
    ws: WebSocketUpgrade,
) -> Response {
    let rig = Arc::clone(&state.rig);
    ws.on_upgrade(move |socket| handle_camera_socket(socket, rig))
}

async fn close_ws_with(mut socket: WebSocket, code: u16, reason: &str) {
    let _ = socket
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.to_string().into(),
        })))
        .await;
}

fn truncate_ws_reason(reason: &str) -> &str {
    const MAX_REASON_BYTES: usize = 120;
    if reason.len() <= MAX_REASON_BYTES {
        return reason;
    }
    let mut end = 0;
    for (idx, ch) in reason.char_indices() {
        let next = idx + ch.len_utf8();
        if next > MAX_REASON_BYTES {
            break;
        }
        end = next;
    }
    &reason[..end]
}

async fn handle_camera_socket(mut socket: WebSocket, rig: Arc<RigService>) {
    let mut sub = match rig.watch_camera().await {
        Ok(s) => s,
        Err(err) => {
            let trimmed = err.detail.trim();
            let reason = if trimmed.is_empty() {
                "camera unavailable"
            } else {
                truncate_ws_reason(trimmed)
            };
            close_ws_with(socket, 4503, reason).await;
            return;
        }
    };

    let ready = ObservatoryCameraStreamReady {
        kind: "ready".to_string(),
        version: 1,
        codec: sub.codec.clone(),
        timescale: OBSERVATORY_CAMERA_TIMESCALE,
    };
    let Ok(ready_json) = serde_json::to_string(&ready) else {
        close_ws_with(socket, 1011, "camera stream failed").await;
        return;
    };
    if socket.send(Message::Text(ready_json.into())).await.is_err() {
        return;
    }

    let mut last_index = 0u64;
    for item in std::mem::take(&mut sub.replay) {
        last_index = item.index;
        let frame = encode_observatory_camera_frame(&item.unit);
        if socket.send(Message::Binary(frame.into())).await.is_err() {
            return;
        }
    }

    let mut keepalive = tokio::time::interval(std::time::Duration::from_secs(15));
    keepalive.tick().await;
    // Allow the maximum 60-second exposure plus sensor readout and delivery.
    let frame_timeout = std::time::Duration::from_secs(90);
    let next_frame = tokio::time::sleep(frame_timeout);
    tokio::pin!(next_frame);
    let mut wait_for_keyframe = last_index == 0;
    loop {
        tokio::select! {
            _ = &mut next_frame => {
                close_ws_with(socket, 4503, "Pier camera stopped sending frames.").await;
                break;
            }
            _ = keepalive.tick() => {
                if sub.is_closed() {
                    close_ws_with(socket, 4503, "Pier camera RTSP connection ended.").await;
                    break;
                }
                if socket.send(Message::Ping(Default::default())).await.is_err() {
                    break;
                }
            }
            recv_res = sub.rx.recv() => {
                match recv_res {
                    Ok(item) => {
                        if item.index <= last_index {
                            continue;
                        }
                        last_index = item.index;
                        if wait_for_keyframe && !item.unit.keyframe {
                            continue;
                        }
                        wait_for_keyframe = false;
                        next_frame.as_mut().reset(tokio::time::Instant::now() + frame_timeout);
                        let frame = encode_observatory_camera_frame(&item.unit);
                        if socket.send(Message::Binary(frame.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        wait_for_keyframe = true;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        close_ws_with(socket, 4503, "camera unavailable").await;
                        break;
                    }
                }
            }
            ws_msg = socket.recv() => {
                match ws_msg {
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
}

pub async fn start_node_http_server(opts: ServerOptions) -> Result<StartedNodeServer, String> {
    let formatted_host = if opts.host.contains(':') && !opts.host.starts_with('[') {
        format!("[{}]", opts.host)
    } else {
        opts.host.clone()
    };
    let bind_addr = format!("{formatted_host}:{}", opts.port);
    let listener = TcpListener::bind(&bind_addr)
        .await
        .map_err(|err| format!("Failed to bind {bind_addr}: {err}"))?;
    let local_addr = listener
        .local_addr()
        .map_err(|err| format!("Failed reading bound address: {err}"))?;
    let bound_port = local_addr.port();
    let display_host = if opts.host == "0.0.0.0" || opts.host == "::" {
        "127.0.0.1"
    } else {
        opts.host.as_str()
    };
    let url = format!("http://{display_host}:{bound_port}");

    let activity = Arc::new(NodeActivity::default());
    let pairing = pairing_router(PairingState {
        rig: Arc::clone(&opts.rig),
        activity: Arc::clone(&activity),
        port: bound_port,
        host: opts.host.clone(),
    });
    let state = AppState {
        rig: opts.rig,
        activity: Arc::clone(&activity),
        ws_tickets: WsTicketStore::new(),
    };

    let protected = Router::new()
        .route("/api/observatory/status", get(status_handler))
        .route("/api/observatory/driver-status", get(driver_status_handler))
        .route("/api/observatory/guiding", get(guiding_handler))
        .route("/api/observatory/profiles", get(profiles_handler))
        .route("/api/observatory/detect", get(detect_handler))
        .route("/api/observatory/discover", get(discover_handler))
        .route("/api/observatory/auto-setup", post(auto_setup_handler))
        .route("/api/observatory/targets", get(targets_handler))
        .route("/api/observatory/target", get(target_handler))
        .route("/api/observatory/night-plan", post(night_plan_handler))
        .route("/api/observatory/image", get(image_handler))
        .route("/api/observatory/sequence-state", get(sequence_state_handler))
        .route("/api/observatory/sequence", post(sequence_handler))
        .route("/api/observatory/sequence-load", post(sequence_load_handler))
        .route("/api/observatory/mount", post(mount_handler))
        .route("/api/observatory/equipment", post(equipment_handler))
        .route("/api/observatory/camera-server", post(camera_server_handler))
        .route("/api/observatory/ws-ticket", post(ws_ticket_handler))
        .route(
            "/api/observatory/config",
            get(get_config_handler)
                .patch(patch_config_handler)
                .put(patch_config_handler),
        )
        .route("/mcp", post(mcp_handler))
        .route(OBSERVATORY_CAMERA_STREAM_PATH, get(camera_ws_handler))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_auth_middleware,
        ));

    let api = Router::new()
        .route("/health", get(health_handler))
        .merge(protected)
        .fallback(fallback_handler)
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn(cors_middleware))
        .with_state(state);
    // The pairing routes sit outside the CORS layer so other sites can't read the token.
    let app = pairing.merge(api);


    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let server = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
            .with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        });
        let _ = server.await;
    });

    Ok(StartedNodeServer {
        port: bound_port,
        host: opts.host,
        url,
        activity,
        shutdown_tx: Some(shutdown_tx),
        handle: Some(handle),
    })
}
