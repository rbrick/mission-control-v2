//! The pairing page: what someone sitting at the rig PC needs to pair it with Mission Control.
//! It shows the node token, so it only answers browsers on this PC (loopback peer and a
//! loopback Host header, which also stops DNS rebinding) and never sends CORS headers.

use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Serialize;
use serde_json::json;

use crate::discovery::{build_connect_urls, format_rig_summary, RemoteConnectUrl};
use crate::service::RigService;

pub const PAIRING_PATH: &str = "/pair";
const RESCAN_HEADER: &str = "x-mission-control";

/// When the Mission Control server last reached this node with its token.
#[derive(Default)]
pub struct NodeActivity {
    last_contact: Mutex<Option<(SystemTime, IpAddr)>>,
}

impl NodeActivity {
    pub fn record(&self, from: IpAddr) {
        *self.last_contact.lock().unwrap() = Some((SystemTime::now(), from));
    }

    pub fn last_contact(&self) -> Option<(SystemTime, IpAddr)> {
        *self.last_contact.lock().unwrap()
    }
}

#[derive(Clone)]
pub struct PairingState {
    pub rig: Arc<RigService>,
    pub activity: Arc<NodeActivity>,
    pub port: u16,
    pub host: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingRig {
    pub name: String,
    pub provider: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerContact {
    pub seconds_ago: u64,
    pub from: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingSnapshot {
    pub version: String,
    pub rigs: Vec<PairingRig>,
    /// The link to paste into Mission Control: LAN or Tailscale when there is one.
    pub pairing_link: String,
    pub local_link: String,
    pub remote_links: Vec<RemoteConnectUrl>,
    pub server: Option<ServerContact>,
}

impl PairingSnapshot {
    /// One line for the tray tooltip and status row.
    pub fn summary(&self) -> String {
        let rigs = match self.rigs.len() {
            0 => "no rigs found yet".to_string(),
            1 => format!("1 rig ({})", self.rigs[0].provider),
            n => format!("{n} rigs"),
        };
        format!("Running · {rigs}")
    }

    pub fn server_summary(&self) -> String {
        match &self.server {
            Some(contact) if contact.seconds_ago < 120 => "Connected to Mission Control".to_string(),
            Some(contact) => format!("Mission Control last seen {} ago", ago(contact.seconds_ago)),
            None => "Not paired yet".to_string(),
        }
    }
}

fn ago(secs: u64) -> String {
    match secs {
        0..=89 => format!("{secs} s"),
        90..=5399 => format!("{} min", secs / 60),
        _ => format!("{} h", secs / 3600),
    }
}

pub async fn pairing_snapshot(state: &PairingState) -> Result<PairingSnapshot, String> {
    let config = state.rig.get_config().await?;
    let urls = build_connect_urls(state.port, &state.host, &config.token);
    let rigs = config
        .observatory
        .rigs
        .iter()
        .map(|rig| PairingRig {
            name: rig.name().to_string(),
            provider: rig.provider().to_string().to_ascii_uppercase(),
        })
        .collect();
    let server = state.activity.last_contact().map(|(at, from)| ServerContact {
        seconds_ago: SystemTime::now()
            .duration_since(at)
            .unwrap_or(Duration::ZERO)
            .as_secs(),
        from: from.to_string(),
    });
    Ok(PairingSnapshot {
        version: env!("CARGO_PKG_VERSION").to_string(),
        rigs,
        pairing_link: urls
            .remote_urls
            .first()
            .map(|r| r.url.clone())
            .unwrap_or_else(|| urls.local_url.clone()),
        local_link: urls.local_url,
        remote_links: urls.remote_urls,
        server,
    })
}

fn is_loopback_host_header(headers: &HeaderMap) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let name = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host.rsplit_once(':').map_or(host, |(name, _)| name)
    };
    matches!(name.to_ascii_lowercase().as_str(), "127.0.0.1" | "localhost" | "::1")
}

fn is_local(peer: &SocketAddr, headers: &HeaderMap) -> bool {
    if !peer.ip().is_loopback() || !is_loopback_host_header(headers) {
        return false;
    }
    if headers.contains_key(header::AUTHORIZATION)
        || headers.contains_key("forwarded")
        || headers.contains_key("x-forwarded-for")
        || headers.contains_key("x-forwarded-host")
        || headers.contains_key("x-real-ip")
    {
        return false;
    }
    if let Some(fetch_site) = headers.get("sec-fetch-site") {
        let allowed = fetch_site
            .to_str()
            .ok()
            .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "none" | "same-origin"));
        if !allowed {
            return false;
        }
    }
    true
}

fn local_only() -> Response {
    (
        StatusCode::FORBIDDEN,
        "The pairing page only opens on the rig PC itself: http://127.0.0.1:3790/pair",
    )
        .into_response()
}

async fn page_handler(ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap) -> Response {
    if !is_local(&peer, &headers) {
        return local_only();
    }
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_FRAME_OPTIONS, "DENY"),
            (header::CONTENT_SECURITY_POLICY, "frame-ancestors 'none'"),
        ],
        PAIRING_HTML,
    )
        .into_response()
}

async fn state_handler(
    State(state): State<PairingState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if !is_local(&peer, &headers) || !headers.contains_key(RESCAN_HEADER) {
        return local_only();
    }
    match pairing_snapshot(&state).await {
        Ok(snapshot) => (
            [
                (header::CACHE_CONTROL, "no-store"),
                (header::X_FRAME_OPTIONS, "DENY"),
                (header::CONTENT_SECURITY_POLICY, "frame-ancestors 'none'"),
            ],
            Json(snapshot),
        )
            .into_response(),
        Err(err) => (StatusCode::INTERNAL_SERVER_ERROR, err).into_response(),
    }
}

/// Looks for rigs again. The custom header makes a cross-site form post impossible.
async fn rescan_handler(
    State(state): State<PairingState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if !is_local(&peer, &headers) || !headers.contains_key(RESCAN_HEADER) {
        return local_only();
    }
    match state.rig.auto_setup(false).await {
        Ok(result) => (
            [
                (header::CACHE_CONTROL, "no-store"),
                (header::X_FRAME_OPTIONS, "DENY"),
                (header::CONTENT_SECURITY_POLICY, "frame-ancestors 'none'"),
            ],
            Json(json!({
                "added": result.added.iter().map(format_rig_summary).collect::<Vec<_>>(),
                "warnings": result.discovery.warnings,
            })),
        )
            .into_response(),
        Err(err) => (StatusCode::INTERNAL_SERVER_ERROR, err).into_response(),
    }
}

pub fn pairing_router(state: PairingState) -> Router {
    Router::new()
        .route(PAIRING_PATH, get(page_handler))
        .route("/pair/state", get(state_handler))
        .route("/pair/rescan", post(rescan_handler))
        .with_state(state)
}

const PAIRING_HTML: &str = r##"<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mission Control Node</title>
<style>
  :root { color-scheme: light dark; --bg:#fafafa; --card:#fff; --fg:#09090b; --muted:#71717a; --border:#e4e4e7; --accent:#2563eb; --ok:#16a34a; --warn:#d97706; }
  @media (prefers-color-scheme: dark) { :root { --bg:#09090b; --card:#18181b; --fg:#fafafa; --muted:#a1a1aa; --border:#27272a; --accent:#60a5fa; --ok:#4ade80; --warn:#fbbf24; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.5 system-ui, sans-serif; }
  main { max-width:40rem; margin:0 auto; padding:2.5rem 1rem; display:grid; gap:1rem; }
  h1 { font-size:1.35rem; margin:0; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:1rem 1.1rem; display:grid; gap:.6rem; }
  .muted { color:var(--muted); font-size:.9rem; margin:0; }
  .status { display:flex; align-items:center; gap:.5rem; font-weight:600; }
  .dot { width:.6rem; height:.6rem; border-radius:50%; background:var(--warn); flex:none; }
  .dot.ok { background:var(--ok); }
  .link { display:flex; gap:.5rem; align-items:center; }
  code { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:.85rem; background:var(--bg); border:1px solid var(--border); border-radius:8px; padding:.45rem .6rem; }
  button { font:inherit; font-size:.9rem; border-radius:8px; border:1px solid var(--border); background:var(--card); color:var(--fg); padding:.4rem .8rem; cursor:pointer; flex:none; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  ol { margin:0; padding-left:1.2rem; }
  ul { margin:0; padding-left:1.2rem; }
  .row { display:flex; justify-content:space-between; align-items:center; gap:.5rem; }
  h2 { font-size:1rem; margin:0; }
</style>
<main>
  <h1>Mission Control Node</h1>
  <div class="card">
    <div class="status"><span id="dot" class="dot"></span><span id="server">Loading…</span></div>
    <p class="muted" id="contact"></p>
  </div>
  <div class="card">
    <h2>Pair this rig PC</h2>
    <ol>
      <li>Open Mission Control and go to <b>Rigs → Pair rig PC</b>.</li>
      <li>Paste this link:</li>
    </ol>
    <div class="link"><code id="link"></code><button class="primary" data-copy="link">Copy</button></div>
    <details>
      <summary class="muted">Other links</summary>
      <div id="others" style="display:grid;gap:.4rem;margin-top:.5rem"></div>
    </details>
  </div>
  <div class="card">
    <div class="row"><h2>Rigs on this PC</h2><button id="rescan">Rescan</button></div>
    <ul id="rigs"></ul>
    <p class="muted" id="rescan-note">Start NINA (with the Advanced API plugin), your ASCOM Alpaca server or INDI first, then rescan.</p>
  </div>
  <p class="muted" id="version"></p>
</main>
<script>
const $ = (id) => document.getElementById(id);
function linkRow(label, url) {
  const row = document.createElement("div");
  row.className = "link";
  const code = document.createElement("code");
  code.textContent = url;
  code.title = label;
  const btn = document.createElement("button");
  btn.textContent = "Copy " + label;
  btn.onclick = () => copy(url, btn);
  row.append(code, btn);
  return row;
}
async function copy(text, btn) {
  try { await navigator.clipboard.writeText(text); } catch { const r = document.createRange(); r.selectNodeContents($("link")); getSelection().removeAllRanges(); getSelection().addRange(r); document.execCommand("copy"); }
  const old = btn.textContent; btn.textContent = "Copied"; setTimeout(() => (btn.textContent = old), 1500);
}
let current = null;
async function refresh() {
  const res = await fetch("/pair/state", { cache: "no-store", headers: { "x-mission-control": "pair" } });
  if (!res.ok) return;
  const s = await res.json();
  current = s;
  const live = s.server && s.server.secondsAgo < 120;
  $("dot").className = live ? "dot ok" : "dot";
  $("server").textContent = live ? "Connected to Mission Control" : s.server ? "Mission Control hasn't checked in lately" : "Waiting for Mission Control";
  $("contact").textContent = s.server ? `Last contact ${s.server.secondsAgo} s ago from ${s.server.from}.` : "Paste the link below into Mission Control to pair this rig PC.";
  $("link").textContent = s.pairingLink;
  const others = $("others");
  others.replaceChildren(linkRow("This PC", s.localLink), ...s.remoteLinks.map((r) => linkRow(r.label, r.url)));
  $("rigs").replaceChildren(...(s.rigs.length ? s.rigs.map((r) => { const li = document.createElement("li"); li.textContent = `${r.name} (${r.provider})`; return li; }) : [Object.assign(document.createElement("li"), { textContent: "None found yet" })]));
  $("version").textContent = "Mission Control Node " + s.version;
}
document.querySelector("[data-copy=link]").onclick = (e) => current && copy(current.pairingLink, e.target);
$("rescan").onclick = async () => {
  const btn = $("rescan"); btn.disabled = true; btn.textContent = "Scanning…";
  try {
    const res = await fetch("/pair/rescan", { method: "POST", headers: { "x-mission-control": "pair" } });
    const out = res.ok ? await res.json() : null;
    $("rescan-note").textContent = !out ? "Rescan failed." : out.added.length ? "Added " + out.added.join("; ") : (out.warnings[0] || "No new rigs found.");
  } finally { btn.disabled = false; btn.textContent = "Rescan"; refresh(); }
};
refresh();
setInterval(refresh, 4000);
</script>
</html>
"##;

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(host: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, host.parse().unwrap());
        h
    }

    #[test]
    fn only_answers_browsers_on_this_pc() {
        let loopback: SocketAddr = "127.0.0.1:50000".parse().unwrap();
        let lan: SocketAddr = "192.168.1.20:50000".parse().unwrap();
        assert!(is_local(&loopback, &headers("127.0.0.1:3790")));
        assert!(is_local(&loopback, &headers("localhost:3790")));
        assert!(is_local(&loopback, &headers("[::1]:3790")));
        assert!(!is_local(&lan, &headers("127.0.0.1:3790")));
        // DNS rebinding: a loopback connection carrying someone else's hostname.
        assert!(!is_local(&loopback, &headers("evil.example:3790")));
        assert!(!is_local(&loopback, &HeaderMap::new()));

        let mut proxied = headers("127.0.0.1:3790");
        proxied.insert(header::AUTHORIZATION, "Bearer abc".parse().unwrap());
        assert!(!is_local(&loopback, &proxied));

        let mut forwarded = headers("127.0.0.1:3790");
        forwarded.insert("x-forwarded-for", "10.0.0.5".parse().unwrap());
        assert!(!is_local(&loopback, &forwarded));

        let mut cross_site = headers("127.0.0.1:3790");
        cross_site.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(!is_local(&loopback, &cross_site));

        let mut same_origin = headers("127.0.0.1:3790");
        same_origin.insert("sec-fetch-site", "same-origin".parse().unwrap());
        assert!(is_local(&loopback, &same_origin));
    }
}
