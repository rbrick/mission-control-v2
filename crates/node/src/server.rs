use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, State, WebSocketUpgrade};
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::agents::AgentService;
use crate::camera::h264::encode_observatory_camera_frame;
use crate::config::is_valid_bearer_token;
use crate::drivers::{DriverError, MountAction};
use crate::mcp::handle_mcp_request;
use crate::service::{RigService, TargetsQueryParams};
use crate::types::{
    AgentPromptRequest, AgentProviderKind, ObservatoryCameraServerAction,
    ObservatoryCameraStreamReady, ObservatoryEquipmentCommand, ObservatorySequence,
    ObservatorySequenceCommand, ObservatoryTargetKind, ObservatoryTargetSort, Target,
    OBSERVATORY_CAMERA_STREAM_PATH, OBSERVATORY_CAMERA_TIMESCALE,
};

const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const NODE_VERSION: &str = env!("CARGO_PKG_VERSION");

pub struct ServerOptions {
    pub rig: Arc<RigService>,
    pub agents: Option<Arc<AgentService>>,
    pub port: u16,
    pub host: String,
    pub web_dir: Option<PathBuf>,
}

pub struct StartedNodeServer {
    pub port: u16,
    pub host: String,
    pub url: String,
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
    agents: Option<Arc<AgentService>>,
    web_dir: Option<PathBuf>,
    embedded_web: bool,
}

fn json_error(status: StatusCode, code: &str, detail: impl Into<String>) -> Response {
    (
        status,
        [(header::CACHE_CONTROL, "no-store")],
        Json(json!({
            "error": code,
            "detail": detail.into(),
        })),
    )
        .into_response()
}

fn json_ok(value: impl serde::Serialize) -> Response {
    (
        StatusCode::OK,
        [(header::CACHE_CONTROL, "no-store")],
        Json(value),
    )
        .into_response()
}

fn driver_error_response(err: DriverError) -> Response {
    let status = match err {
        DriverError::NotConfigured { .. } | DriverError::Refused { .. } => StatusCode::BAD_REQUEST,
        DriverError::Unreachable { .. } => StatusCode::SERVICE_UNAVAILABLE,
    };
    json_error(status, err.reason(), err.detail())
}

fn parse_json_value_or_empty(bytes: &[u8]) -> Result<Value, Response> {
    let text = std::str::from_utf8(bytes).map_err(|_| {
        json_error(StatusCode::BAD_REQUEST, "invalid_request", "Invalid UTF-8 body.")
    })?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(Value::Object(Default::default()));
    }
    serde_json::from_str(trimmed).map_err(|err| {
        json_error(StatusCode::BAD_REQUEST, "invalid_request", err.to_string())
    })
}

fn parse_json_body<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, Response> {
    let val = parse_json_value_or_empty(bytes)?;
    serde_json::from_value(val).map_err(|err| {
        json_error(StatusCode::BAD_REQUEST, "invalid_request", err.to_string())
    })
}

async fn is_authorized(
    state: &AppState,
    headers: &HeaderMap,
    params: &HashMap<String, String>,
) -> Result<bool, Response> {
    let config = state
        .rig
        .get_config()
        .await
        .map_err(|err| json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", err))?;
    let auth_header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    let query_token = params
        .get("token")
        .or_else(|| params.get("wsTicket"))
        .map(String::as_str);
    Ok(is_valid_bearer_token(&config.token, auth_header)
        || is_valid_bearer_token(&config.token, query_token))
}

fn rig_id_param(params: &HashMap<String, String>) -> Option<&str> {
    params
        .get("rig")
        .or_else(|| params.get("instance"))
        .map(String::as_str)
}

fn apply_cors_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("authorization, content-type"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
}

async fn cors_middleware(req: Request<Body>, next: Next) -> Response {
    if req.method() == Method::OPTIONS {
        let mut res = StatusCode::NO_CONTENT.into_response();
        apply_cors_headers(res.headers_mut());
        return res;
    }
    let mut res = next.run(req).await;
    apply_cors_headers(res.headers_mut());
    res
}

async fn require_auth_middleware(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    req: Request<Body>,
    next: Next,
) -> Response {
    match is_authorized(&state, req.headers(), &params).await {
        Ok(true) => next.run(req).await,
        Ok(false) => json_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Valid bearer token required.",
        ),
        Err(resp) => resp,
    }
}

fn content_type_for_path(path: &str) -> &'static str {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("map") => "application/json",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn sanitize_relative_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim_start_matches('/');
    if trimmed.is_empty() {
        return Some("index.html".to_string());
    }
    let mut parts = Vec::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => parts.push(seg.to_string_lossy().to_string()),
            Component::CurDir => {}
            _ => return None,
        }
    }
    if parts.is_empty() {
        Some("index.html".to_string())
    } else {
        Some(parts.join("/"))
    }
}

fn lookup_embedded_asset(rel: &str) -> Option<&'static [u8]> {
    let assets = crate::EMBEDDED_WEB_ASSETS;
    assets
        .binary_search_by_key(&rel, |(name, _)| *name)
        .ok()
        .map(|idx| assets[idx].1)
}

async fn try_serve_web_asset(state: &AppState, pathname: &str) -> Option<Response> {
    let rel = sanitize_relative_path(pathname)?;
    let has_ext = Path::new(&rel).extension().is_some();

    if let Some(ref web_dir) = state.web_dir {
        let Ok(resolved_root) = tokio::fs::canonicalize(web_dir).await else {
            return None;
        };
        let try_file = |candidate_rel: String| {
            let root = resolved_root.clone();
            async move {
                let candidate = root.join(&candidate_rel);
                let canon = tokio::fs::canonicalize(&candidate).await.ok()?;
                if !canon.starts_with(&root) {
                    return None;
                }
                let meta = tokio::fs::metadata(&canon).await.ok()?;
                if !meta.is_file() {
                    return None;
                }
                let data = tokio::fs::read(&canon).await.ok()?;
                let ct = content_type_for_path(&candidate_rel);
                let cc = if candidate_rel.ends_with(".html") {
                    "no-store"
                } else {
                    "public, max-age=3600"
                };
                Some(
                    (
                        StatusCode::OK,
                        [(header::CONTENT_TYPE, ct), (header::CACHE_CONTROL, cc)],
                        data,
                    )
                        .into_response(),
                )
            }
        };

        if let Some(resp) = try_file(rel.clone()).await {
            return Some(resp);
        }
        if !has_ext {
            return try_file("index.html".to_string()).await;
        }
        return None;
    }

    if state.embedded_web {
        let serve_embedded = |target: &str| -> Option<Response> {
            let bytes = lookup_embedded_asset(target)?;
            let ct = content_type_for_path(target);
            let cc = if target.ends_with(".html") {
                "no-store"
            } else {
                "public, max-age=3600"
            };
            Some(
                (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, ct), (header::CACHE_CONTROL, cc)],
                    bytes,
                )
                    .into_response(),
            )
        };

        if let Some(resp) = serve_embedded(&rel) {
            return Some(resp);
        }
        if !has_ext {
            return serve_embedded("index.html");
        }
    }

    None
}

async fn health_handler(State(state): State<AppState>) -> Response {
    let rigs = state.rig.list_rigs().await;
    json_ok(json!({
        "ok": true,
        "version": NODE_VERSION,
        "rigs": rigs,
        "webServed": state.web_dir.is_some() || state.embedded_web,
    }))
}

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
    {
        if let Some(resp) = try_serve_web_asset(&state, pathname).await {
            return resp;
        }
    }

    match is_authorized(&state, &headers, &params).await {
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
        Ok(res) => json_ok(res),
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
        Ok(loaded) => json_ok(json!({ "loaded": loaded.name })),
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

fn require_agents(state: &AppState) -> Result<&Arc<AgentService>, Response> {
    state.agents.as_ref().ok_or_else(|| {
        json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
            "Agent service is disabled.",
        )
    })
}

async fn agents_providers_handler(State(state): State<AppState>) -> Response {
    let agents = match require_agents(&state) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    json_ok(json!({ "providers": agents.list_providers().await }))
}

#[derive(Deserialize)]
struct AgentProviderBody {
    provider: AgentProviderKind,
}

async fn agents_login_handler(State(state): State<AppState>, body: Bytes) -> Response {
    let agents = match require_agents(&state) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let payload: AgentProviderBody = match parse_json_body(&body) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    match agents.start_login(payload.provider).await {
        Ok(session) => json_ok(session),
        Err(detail) => json_error(StatusCode::BAD_REQUEST, "invalid_request", detail),
    }
}

async fn agents_login_get_handler(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    let agents = match require_agents(&state) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    match agents.get_login_session(&session_id).await {
        Some(session) => json_ok(session),
        None => json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "Login session not found.",
        ),
    }
}

async fn agents_login_delete_handler(
    State(state): State<AppState>,
    AxumPath(session_id): AxumPath<String>,
) -> Response {
    let agents = match require_agents(&state) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    match agents.cancel_login(&session_id).await {
        Some(session) => json_ok(session),
        None => json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            "Login session not found.",
        ),
    }
}

async fn agents_logout_handler(State(state): State<AppState>, body: Bytes) -> Response {
    let agents = match require_agents(&state) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let payload: AgentProviderBody = match parse_json_body(&body) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let (ok, detail) = agents.logout(payload.provider).await;
    match detail {
        Some(d) => json_ok(json!({ "ok": ok, "detail": d })),
        None => json_ok(json!({ "ok": ok })),
    }
}

async fn agents_prompt_handler(State(state): State<AppState>, body: Bytes) -> Response {
    let agents = match require_agents(&state) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let req: AgentPromptRequest = match parse_json_body(&body) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    match agents.prompt(req).await {
        Ok(resp) => json_ok(resp),
        Err(detail) => json_error(StatusCode::BAD_REQUEST, "invalid_request", detail),
    }
}

/// One JSON event per line, so clients can render the reply while the agent works.
async fn agents_prompt_stream_handler(State(state): State<AppState>, body: Bytes) -> Response {
    let agents = match require_agents(&state) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let req: AgentPromptRequest = match parse_json_body(&body) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let rx = match agents.prompt_stream(req).await {
        Ok(rx) => rx,
        Err(detail) => return json_error(StatusCode::BAD_REQUEST, "invalid_request", detail),
    };
    let lines = futures_util::stream::unfold(rx, |mut rx| async move {
        let event = rx.recv().await?;
        let mut line = serde_json::to_vec(&event).unwrap_or_default();
        line.push(b'\n');
        Some((Ok::<_, std::convert::Infallible>(Bytes::from(line)), rx))
    });
    (
        [
            (header::CONTENT_TYPE, "application/x-ndjson"),
            (header::CACHE_CONTROL, "no-store"),
            (header::HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        Body::from_stream(lines),
    )
        .into_response()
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

async fn handle_camera_socket(mut socket: WebSocket, rig: Arc<RigService>) {
    let mut sub = match rig.watch_camera().await {
        Ok(s) => s,
        Err(_) => {
            close_ws_with(socket, 4503, "camera unavailable").await;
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
    for item in sub.replay {
        last_index = item.index;
        let frame = encode_observatory_camera_frame(&item.unit);
        if socket.send(Message::Binary(frame.into())).await.is_err() {
            return;
        }
    }

    loop {
        tokio::select! {
            recv_res = sub.rx.recv() => {
                match recv_res {
                    Ok(item) => {
                        if item.index <= last_index {
                            continue;
                        }
                        last_index = item.index;
                        let frame = encode_observatory_camera_frame(&item.unit);
                        if socket.send(Message::Binary(frame.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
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
    let state = AppState {
        rig: opts.rig,
        agents: opts.agents,
        web_dir: opts.web_dir,
        embedded_web: !crate::EMBEDDED_WEB_ASSETS.is_empty(),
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
        .route("/api/observatory/image", get(image_handler))
        .route("/api/observatory/sequence-state", get(sequence_state_handler))
        .route("/api/observatory/sequence", post(sequence_handler))
        .route("/api/observatory/sequence-load", post(sequence_load_handler))
        .route("/api/observatory/mount", post(mount_handler))
        .route("/api/observatory/equipment", post(equipment_handler))
        .route("/api/observatory/camera-server", post(camera_server_handler))
        .route(
            "/api/observatory/config",
            get(get_config_handler)
                .patch(patch_config_handler)
                .put(patch_config_handler),
        )
        .route("/api/agents/providers", get(agents_providers_handler))
        .route("/api/agents/login", post(agents_login_handler))
        .route(
            "/api/agents/login/{session_id}",
            get(agents_login_get_handler).delete(agents_login_delete_handler),
        )
        .route("/api/agents/logout", post(agents_logout_handler))
        .route("/api/agents/prompt", post(agents_prompt_handler))
        .route("/api/agents/prompt/stream", post(agents_prompt_stream_handler))
        .route("/mcp", post(mcp_handler))
        .route(OBSERVATORY_CAMERA_STREAM_PATH, get(camera_ws_handler))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_auth_middleware,
        ));

    let app = Router::new()
        .route("/health", get(health_handler))
        .merge(protected)
        .fallback(fallback_handler)
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn(cors_middleware))
        .with_state(state);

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

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let server = axum::serve(listener, app).with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        });
        let _ = server.await;
    });

    Ok(StartedNodeServer {
        port: bound_port,
        host: opts.host,
        url,
        shutdown_tx: Some(shutdown_tx),
        handle: Some(handle),
    })
}
