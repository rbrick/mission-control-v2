//! Forwards app requests to the rig node that owns them, so clients only ever reach this server.
//! The node's token is added here and the client's own token is never passed on.

use std::collections::HashMap;

use axum::body::{Body, Bytes};
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use mission_control_node::http::json_error;
use tokio_tungstenite::tungstenite::{self, protocol::frame::coding::CloseCode};

use crate::config::PairedNode;

const CLIENT_AUTH_PARAMS: [&str; 2] = ["token", "wsTicket"];

fn node_query(params: &HashMap<String, String>) -> Vec<(&str, &str)> {
    params
        .iter()
        .filter(|(k, _)| !CLIENT_AUTH_PARAMS.contains(&k.as_str()))
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect()
}

fn unreachable(node: &PairedNode, err: impl std::fmt::Display) -> Response {
    json_error(
        StatusCode::BAD_GATEWAY,
        "node_unreachable",
        format!("The rig PC at {} did not answer: {err}", node.url),
    )
}

pub async fn forward_http(
    http: &reqwest::Client,
    node: &PairedNode,
    path: &str,
    method: Method,
    params: &HashMap<String, String>,
    headers: &HeaderMap,
    body: Bytes,
) -> Response {
    let Ok(method) = reqwest::Method::from_bytes(method.as_str().as_bytes()) else {
        return json_error(StatusCode::METHOD_NOT_ALLOWED, "invalid_request", "Unsupported method.");
    };
    let mut req = http
        .request(method, format!("{}/{}", node.url, path.trim_start_matches('/')))
        .query(&node_query(params))
        .bearer_auth(&node.token);
    for name in [header::CONTENT_TYPE, header::ACCEPT] {
        if let Some(value) = headers.get(&name) {
            req = req.header(name.as_str(), value.as_bytes());
        }
    }
    if !body.is_empty() {
        req = req.body(body);
    }
    let res = match req.send().await {
        Ok(res) => res,
        Err(err) => return unreachable(node, err),
    };
    let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut out = Response::builder().status(status);
    for name in [header::CONTENT_TYPE, header::CACHE_CONTROL] {
        if let Some(value) = res.headers().get(name.as_str()) {
            out = out.header(name, value.as_bytes());
        }
    }
    out.body(Body::from_stream(res.bytes_stream()))
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

fn to_node(msg: Message) -> Option<tungstenite::Message> {
    Some(match msg {
        Message::Text(text) => tungstenite::Message::Text(text.as_str().into()),
        Message::Binary(bytes) => tungstenite::Message::Binary(bytes),
        Message::Ping(bytes) => tungstenite::Message::Ping(bytes),
        Message::Pong(bytes) => tungstenite::Message::Pong(bytes),
        Message::Close(frame) => tungstenite::Message::Close(frame.map(|f| {
            tungstenite::protocol::CloseFrame {
                code: CloseCode::from(f.code),
                reason: f.reason.as_str().into(),
            }
        })),
    })
}

fn to_client(msg: tungstenite::Message) -> Option<Message> {
    Some(match msg {
        tungstenite::Message::Text(text) => Message::Text(text.as_str().into()),
        tungstenite::Message::Binary(bytes) => Message::Binary(bytes),
        tungstenite::Message::Ping(bytes) => Message::Ping(bytes),
        tungstenite::Message::Pong(bytes) => Message::Pong(bytes),
        tungstenite::Message::Close(frame) => Message::Close(frame.map(|f| CloseFrame {
            code: f.code.into(),
            reason: f.reason.as_str().into(),
        })),
        tungstenite::Message::Frame(_) => return None,
    })
}

/// Connects to the node first so a refused or missing camera fails the client's handshake too.
pub async fn forward_ws(
    ws: WebSocketUpgrade,
    node: &PairedNode,
    path: &str,
    params: &HashMap<String, String>,
) -> Response {
    let ws_base = node
        .url
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    let Ok(mut url) = reqwest::Url::parse(&format!("{ws_base}/{}", path.trim_start_matches('/')))
    else {
        return unreachable(node, "invalid node URL");
    };
    url.query_pairs_mut()
        .extend_pairs(node_query(params))
        .append_pair("token", &node.token);
    let upstream = match tokio_tungstenite::connect_async(url.as_str()).await {
        Ok((stream, _)) => stream,
        Err(tungstenite::Error::Http(res)) => {
            let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
            return json_error(status, "node_refused", "The rig node refused the camera stream.");
        }
        Err(err) => return unreachable(node, err),
    };
    ws.on_upgrade(move |client| pump(client, upstream))
}

async fn pump(
    client: WebSocket,
    upstream: tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
) {
    let (mut client_tx, mut client_rx) = client.split();
    let (mut node_tx, mut node_rx) = upstream.split();
    let down = async {
        while let Some(Ok(msg)) = node_rx.next().await {
            let Some(msg) = to_client(msg) else { continue };
            let closing = matches!(msg, Message::Close(_));
            if client_tx.send(msg).await.is_err() || closing {
                break;
            }
        }
    };
    let up = async {
        while let Some(Ok(msg)) = client_rx.next().await {
            let Some(msg) = to_node(msg) else { continue };
            let closing = matches!(msg, tungstenite::Message::Close(_));
            if node_tx.send(msg).await.is_err() || closing {
                break;
            }
        }
    };
    // Either side hanging up ends the relay; dropping both halves closes the other.
    tokio::select! {
        _ = down => {}
        _ = up => {}
    }
}

pub fn is_ws_upgrade(headers: &HeaderMap) -> bool {
    headers
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}
