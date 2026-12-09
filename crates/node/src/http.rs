//! JSON responses, body parsing and CORS shared by the node and the Mission Control server.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use subtle::ConstantTimeEq;

use crate::config::generate_node_token;
use crate::drivers::DriverError;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

const WS_TICKET_TTL: Duration = Duration::from_secs(30);
const WS_TICKET_MAX_ENTRIES: usize = 256;

/// Short-lived, single-use WebSocket authentication tickets so bearer tokens never ride in URLs.
#[derive(Clone, Default)]
pub struct WsTicketStore {
    tickets: Arc<Mutex<HashMap<String, Instant>>>,
}

impl WsTicketStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn issue(&self) -> String {
        let ticket = generate_node_token();
        let now = Instant::now();
        let mut guard = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, issued| now.saturating_duration_since(*issued) < WS_TICKET_TTL);
        while guard.len() >= WS_TICKET_MAX_ENTRIES {
            let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, issued)| *issued)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            guard.remove(&oldest);
        }
        guard.insert(ticket.clone(), now);
        ticket
    }

    pub fn consume(&self, ticket: &str) -> bool {
        let candidate = ticket.trim();
        if candidate.is_empty() {
            return false;
        }
        let now = Instant::now();
        let candidate_bytes = candidate.as_bytes();
        let mut guard = self.tickets.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|_, issued| now.saturating_duration_since(*issued) < WS_TICKET_TTL);

        // Scan every active ticket in constant time before removing the match.
        let mut matched: Option<String> = None;
        for stored in guard.keys() {
            let stored_bytes = stored.as_bytes();
            if stored_bytes.len() == candidate_bytes.len()
                && bool::from(stored_bytes.ct_eq(candidate_bytes))
            {
                matched = Some(stored.clone());
            }
        }
        matched
            .and_then(|key| guard.remove(&key))
            .is_some_and(|issued| now.saturating_duration_since(issued) < WS_TICKET_TTL)
    }
}

#[derive(Clone, Default)]
pub struct CorsPolicy {
    allowed_origins: Vec<String>,
}

impl CorsPolicy {
    fn normalize_origin(raw: &str) -> Option<String> {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() || trimmed == "*" || trimmed.chars().any(char::is_whitespace) {
            return None;
        }
        Some(trimmed.to_string())
    }

    pub fn from_env(allow_dev_origins: bool) -> Self {
        let raw = std::env::var("MISSION_CONTROL_CORS_ORIGINS").ok();
        Self::from_list(raw.as_deref(), allow_dev_origins)
    }

    pub fn from_list(raw_origins: Option<&str>, allow_dev_origins: bool) -> Self {
        let mut allowed_origins = Vec::new();
        if let Some(raw) = raw_origins {
            for item in raw.split(',') {
                if let Some(norm) = Self::normalize_origin(item) {
                    if !allowed_origins
                        .iter()
                        .any(|existing: &String| existing.eq_ignore_ascii_case(&norm))
                    {
                        allowed_origins.push(norm);
                    }
                }
            }
        }
        if allow_dev_origins {
            for dev in ["http://localhost:8081", "http://127.0.0.1:8081"] {
                if !allowed_origins
                    .iter()
                    .any(|existing: &String| existing.eq_ignore_ascii_case(dev))
                {
                    allowed_origins.push(dev.to_string());
                }
            }
        }
        Self { allowed_origins }
    }

    pub fn is_allowed(&self, origin: &str) -> bool {
        let Some(norm) = Self::normalize_origin(origin) else {
            return false;
        };
        self.allowed_origins
            .iter()
            .any(|allowed| allowed.eq_ignore_ascii_case(&norm))
    }
}

pub fn json_error(status: StatusCode, code: &str, detail: impl Into<String>) -> Response {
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

pub fn json_ok(value: impl serde::Serialize) -> Response {
    (
        StatusCode::OK,
        [(header::CACHE_CONTROL, "no-store")],
        Json(value),
    )
        .into_response()
}

pub fn driver_error_response(err: DriverError) -> Response {
    let status = match err {
        DriverError::NotConfigured { .. } | DriverError::Refused { .. } => StatusCode::BAD_REQUEST,
        DriverError::Unreachable { .. } => StatusCode::SERVICE_UNAVAILABLE,
    };
    json_error(status, err.reason(), err.detail())
}

pub fn parse_json_value_or_empty(bytes: &[u8]) -> Result<Value, Response> {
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

pub fn parse_json_body<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, Response> {
    let val = parse_json_value_or_empty(bytes)?;
    serde_json::from_value(val).map_err(|err| {
        json_error(StatusCode::BAD_REQUEST, "invalid_request", err.to_string())
    })
}

pub fn apply_cors_headers(policy: &CorsPolicy, req_headers: &HeaderMap, res_headers: &mut HeaderMap) {
    if let Some(origin) = req_headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        if policy.is_allowed(origin) {
            if let Ok(val) = HeaderValue::from_str(origin.trim().trim_end_matches('/')) {
                res_headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
                res_headers.insert(header::VARY, HeaderValue::from_static("Origin"));
            }
        }
    }
    res_headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("authorization, content-type"),
    );
    res_headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
}

pub async fn cors_middleware_with_policy(
    State(policy): State<CorsPolicy>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let req_headers = req.headers().clone();
    if req.method() == Method::OPTIONS {
        let mut res = StatusCode::NO_CONTENT.into_response();
        apply_cors_headers(&policy, &req_headers, res.headers_mut());
        return res;
    }
    let mut res = next.run(req).await;
    apply_cors_headers(&policy, &req_headers, res.headers_mut());
    res
}

pub async fn cors_middleware(req: Request<Body>, next: Next) -> Response {
    let policy = CorsPolicy::from_env(false);
    let req_headers = req.headers().clone();
    if req.method() == Method::OPTIONS {
        let mut res = StatusCode::NO_CONTENT.into_response();
        apply_cors_headers(&policy, &req_headers, res.headers_mut());
        return res;
    }
    let mut res = next.run(req).await;
    apply_cors_headers(&policy, &req_headers, res.headers_mut());
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ws_tickets_are_single_use_and_reject_invalid() {
        let store = WsTicketStore::new();
        let ticket = store.issue();
        assert!(!ticket.is_empty());
        assert!(!store.consume("wrong-ticket"));
        assert!(store.consume(&ticket));
        assert!(!store.consume(&ticket), "ticket must be single-use");
    }

    #[test]
    fn cors_policy_rejects_wildcard_and_unknown_origins() {
        let policy = CorsPolicy::from_list(Some("*, https://app.example.com/"), false);
        assert!(policy.is_allowed("https://app.example.com"));
        assert!(!policy.is_allowed("*"));
        assert!(!policy.is_allowed("https://evil.example"));
        assert!(!policy.is_allowed("http://localhost:8081"));

        let dev_policy = CorsPolicy::from_list(None, true);
        assert!(dev_policy.is_allowed("http://localhost:8081"));
        assert!(!dev_policy.is_allowed("https://evil.example"));
    }
}

