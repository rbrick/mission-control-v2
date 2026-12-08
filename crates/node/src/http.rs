//! JSON responses, body parsing and CORS shared by the node and the Mission Control server.

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;

use crate::drivers::DriverError;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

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

pub fn apply_cors_headers(headers: &mut HeaderMap) {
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

pub async fn cors_middleware(req: Request<Body>, next: Next) -> Response {
    if req.method() == Method::OPTIONS {
        let mut res = StatusCode::NO_CONTENT.into_response();
        apply_cors_headers(res.headers_mut());
        return res;
    }
    let mut res = next.run(req).await;
    apply_cors_headers(res.headers_mut());
    res
}

