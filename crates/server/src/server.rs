//! HTTP surface of the Discovery server: client auth, the node registry, the relay to rig
//! nodes, agents, fleet MCP, and the web app.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::extract::{
    DefaultBodyLimit, FromRequestParts, Path as AxumPath, Query, Request, State, WebSocketUpgrade,
};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use discovery_node::config::{
    is_valid_bearer_token, is_valid_challenge_nonce, token_challenge_proof,
};
use discovery_node::http::{
    cors_middleware_with_policy, json_error, json_ok, parse_json_body,
    parse_json_value_or_empty, CorsPolicy, WsTicketStore,
};
use discovery_node::types::{AgentPromptRequest, AgentProviderKind};

use crate::agents::AgentService;
use crate::fleet::Fleet;
use crate::mcp::handle_fleet_mcp;
use crate::proxy::{forward_http, forward_ws, is_allowed_relay_path, is_ws_upgrade};

const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

pub struct ServerOptions {
    pub fleet: Arc<Fleet>,
    pub agents: Option<Arc<AgentService>>,
    pub mcp_internal_token: Option<String>,
    pub port: u16,
    pub host: String,
    pub web_dir: Option<PathBuf>,
}

pub struct StartedServer {
    pub port: u16,
    pub url: String,
    shutdown_tx: Option<oneshot::Sender<()>>,
    handle: Option<JoinHandle<()>>,
}

impl StartedServer {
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
    fleet: Arc<Fleet>,
    agents: Option<Arc<AgentService>>,
    mcp_internal_token: Option<String>,
    ws_tickets: WsTicketStore,
    web_dir: Option<PathBuf>,
    embedded_web: bool,
}

fn is_node_camera_ws_path(path: &str) -> bool {
    path.strip_prefix("/api/nodes/")
        .and_then(|rest| rest.strip_suffix("/ws/observatory/camera"))
        .is_some_and(|node_id| !node_id.is_empty() && !node_id.contains('/'))
}

async fn is_authorized(
    state: &AppState,
    path: &str,
    headers: &HeaderMap,
    params: &HashMap<String, String>,
) -> bool {
    if params.contains_key("token") {
        return false;
    }
    let auth_header = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    if path == "/mcp" {
        if let Some(mcp_token) = state.mcp_internal_token.as_deref() {
            if is_valid_bearer_token(mcp_token, auth_header) {
                return true;
            }
        }
    }
    let token = state.fleet.token().await;
    if is_valid_bearer_token(&token, auth_header) {
        return true;
    }
    is_ws_upgrade(headers)
        && is_node_camera_ws_path(path)
        && params
            .get("wsTicket")
            .is_some_and(|ticket| state.ws_tickets.consume(ticket))
}

async fn require_auth_middleware(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    req: Request,
    next: Next,
) -> Response {
    if is_authorized(&state, req.uri().path(), req.headers(), &params).await {
        next.run(req).await
    } else {
        json_error(StatusCode::UNAUTHORIZED, "unauthorized", "Valid bearer token required.")
    }
}

async fn health_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let mut payload = json!({ "ok": true, "version": SERVER_VERSION, "role": "server" });
    if let Some(challenge) = params.get("challenge").map(String::as_str) {
        if is_valid_challenge_nonce(challenge) {
            let token = state.fleet.token().await;
            payload["challengeProof"] = json!(token_challenge_proof(&token, challenge));
        }
    }
    json_ok(payload)
}

async fn nodes_handler(State(state): State<AppState>) -> Response {
    json_ok(json!({ "nodes": state.fleet.list().await }))
}

#[derive(Deserialize)]
struct PairNodeBody {
    url: String,
    #[serde(default)]
    token: Option<String>,
}

async fn pair_node_handler(State(state): State<AppState>, body: Bytes) -> Response {
    let payload: PairNodeBody = match parse_json_body(&body) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    match state.fleet.pair(&payload.url, payload.token.as_deref()).await {
        Ok(node) => json_ok(json!({ "node": node })),
        Err(detail) => json_error(StatusCode::BAD_REQUEST, "invalid_request", detail),
    }
}

async fn forget_node_handler(State(state): State<AppState>, AxumPath(id): AxumPath<String>) -> Response {
    match state.fleet.forget(&id).await {
        Ok(true) => json_ok(json!({ "ok": true })),
        Ok(false) => json_error(StatusCode::NOT_FOUND, "not_found", "No paired rig PC has that id."),
        Err(detail) => json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", detail),
    }
}

async fn node_ws_ticket_handler(
    State(state): State<AppState>,
    AxumPath(id): AxumPath<String>,
) -> Response {
    if state.fleet.node(&id).await.is_none() {
        return json_error(StatusCode::NOT_FOUND, "not_found", "No paired rig PC has that id.");
    }
    let ticket = state.ws_tickets.issue();
    json_ok(json!({ "ticket": ticket, "expiresInMs": 30_000 }))
}

/// Everything under `/api/nodes/{id}/` is the node's own API, relayed with the node's token.
async fn relay_handler(
    State(state): State<AppState>,
    AxumPath((id, path)): AxumPath<(String, String)>,
    Query(params): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    let is_ws = is_ws_upgrade(req.headers());
    if !is_allowed_relay_path(&path, is_ws) {
        return json_error(StatusCode::FORBIDDEN, "forbidden", "This node path is not relayed.");
    }
    let Some(node) = state.fleet.node(&id).await else {
        return json_error(StatusCode::NOT_FOUND, "not_found", "No paired rig PC has that id.");
    };
    let (mut parts, body) = req.into_parts();
    if is_ws {
        return match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
            Ok(ws) => forward_ws(ws, &node, &path, &params).await,
            Err(rejection) => rejection.into_response(),
        };
    }
    let body = match axum::body::to_bytes(body, MAX_BODY_BYTES).await {
        Ok(bytes) => bytes,
        Err(_) => return json_error(StatusCode::PAYLOAD_TOO_LARGE, "invalid_request", "Request body too large."),
    };
    forward_http(state.fleet.http(), &node, &path, parts.method, &params, &parts.headers, body).await
}

async fn mcp_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let payload = match parse_json_value_or_empty(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (status, maybe_body) =
        handle_fleet_mcp(&state.fleet, payload, params.get("rig").map(String::as_str)).await;
    match maybe_body {
        None => status.into_response(),
        Some(res_body) => (status, [(header::CACHE_CONTROL, "no-store")], Json(res_body)).into_response(),
    }
}

async fn fallback_handler(
    State(state): State<AppState>,
    method: Method,
    uri: axum::http::Uri,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let trimmed = uri.path().trim_end_matches('/');
    let pathname = if trimmed.is_empty() { "/" } else { trimmed };
    if method == Method::GET && !pathname.starts_with("/api/") && pathname != "/mcp" {
        if let Some(resp) = try_serve_web_asset(&state, pathname).await {
            return resp;
        }
    }
    if is_authorized(&state, "", &headers, &params).await {
        json_error(StatusCode::NOT_FOUND, "not_found", format!("{method} {pathname} not found."))
    } else {
        json_error(StatusCode::UNAUTHORIZED, "unauthorized", "Valid bearer token required.")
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
        Some("webmanifest") => "application/manifest+json; charset=utf-8",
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

async fn agents_models_handler(State(state): State<AppState>, AxumPath(provider): AxumPath<AgentProviderKind>) -> Response {
    let agents = match require_agents(&state) {
        Ok(agents) => agents,
        Err(response) => return response,
    };
    match agents.list_models(provider).await {
        Ok(models) => json_ok(json!({ "models": models })),
        Err(detail) => json_error(StatusCode::BAD_GATEWAY, "models_unavailable", &detail),
    }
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


pub async fn start_server(opts: ServerOptions) -> Result<StartedServer, String> {
    let state = AppState {
        fleet: opts.fleet,
        agents: opts.agents,
        mcp_internal_token: opts.mcp_internal_token,
        ws_tickets: WsTicketStore::new(),
        web_dir: opts.web_dir,
        embedded_web: !crate::EMBEDDED_WEB_ASSETS.is_empty(),
    };

    let protected = Router::new()
        .route("/api/nodes", get(nodes_handler).post(pair_node_handler))
        .route("/api/nodes/{id}", delete(forget_node_handler))
        .route("/api/nodes/{id}/api/observatory/ws-ticket", post(node_ws_ticket_handler))
        .route("/api/nodes/{id}/{*path}", any(relay_handler))
        .route("/api/agents/providers", get(agents_providers_handler))
        .route("/api/agents/providers/{provider}/models", get(agents_models_handler))
        .route("/api/agents/login", post(agents_login_handler))
        .route(
            "/api/agents/login/{session_id}",
            get(agents_login_get_handler).delete(agents_login_delete_handler),
        )
        .route("/api/agents/logout", post(agents_logout_handler))
        .route("/api/agents/prompt", post(agents_prompt_handler))
        .route("/api/agents/prompt/stream", post(agents_prompt_stream_handler))
        .route("/mcp", post(mcp_handler))
        .layer(middleware::from_fn_with_state(state.clone(), require_auth_middleware));

    let cors_policy = CorsPolicy::from_env(cfg!(debug_assertions));
    let app = Router::new()
        .route("/health", get(health_handler))
        .merge(protected)
        .fallback(fallback_handler)
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .layer(middleware::from_fn_with_state(cors_policy, cors_middleware_with_policy))
        .with_state(state);

    let host = if opts.host.contains(':') && !opts.host.starts_with('[') {
        format!("[{}]", opts.host)
    } else {
        opts.host.clone()
    };
    let bind_addr = format!("{host}:{}", opts.port);
    let listener = TcpListener::bind(&bind_addr)
        .await
        .map_err(|err| format!("Failed to bind {bind_addr}: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("Failed reading bound address: {err}"))?
        .port();
    let display_host = if opts.host == "0.0.0.0" || opts.host == "::" {
        "127.0.0.1"
    } else {
        opts.host.as_str()
    };
    let url = format!("http://{display_host}:{port}");

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await;
    });

    Ok(StartedServer {
        port,
        url,
        shutdown_tx: Some(shutdown_tx),
        handle: Some(handle),
    })
}
