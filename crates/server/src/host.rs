//! Runs a whole Mission Control server: fleet, agents, HTTP server and the rig PC heartbeat.
//! The `mission-control-server` binary and the desktop app both start it this way.

use std::path::PathBuf;
use std::sync::Arc;

use mission_control_node::config::{generate_node_token, verify_token_challenge_proof};
use mission_control_node::discovery::{build_connect_urls, ConnectUrls};

use crate::agents::{AgentService, GetServerUrlFn, GetTokenFn};
use crate::config::load_server_config;
use crate::fleet::Fleet;
use crate::server::{start_server, ServerOptions, StartedServer};

pub const DEFAULT_PORT: u16 = 3780;

pub struct HostOptions {
    pub port: u16,
    pub host: String,
    pub base_dir: PathBuf,
    /// Serve the web app from this folder instead of the copy built into the binary.
    pub web_dir: Option<PathBuf>,
}

pub struct HostedServer {
    pub port: u16,
    pub url: String,
    pub token: String,
    pub node_count: usize,
    pub links: ConnectUrls,
    started: StartedServer,
    agents: Arc<AgentService>,
    heartbeat: tokio::task::JoinHandle<()>,
}

impl HostedServer {
    pub async fn stop(mut self) {
        self.heartbeat.abort();
        self.agents.dispose().await;
        self.started.close().await;
    }
}

pub fn agent_service(
    base_dir: PathBuf,
    url: Arc<std::sync::RwLock<String>>,
    mcp_token: String,
) -> AgentService {
    let get_server_url: GetServerUrlFn =
        Arc::new(move || url.read().map(|u| u.clone()).unwrap_or_default());
    let get_token: GetTokenFn = Arc::new(move || {
        let token = mcp_token.clone();
        Box::pin(async move { Ok(token) })
    });
    AgentService::new(base_dir, get_server_url, get_token)
}

/// Verifies a running local server owns `expected_token` via an HMAC challenge-response on `/health`.
pub async fn verify_running_server_identity(port: u16, expected_token: &str) -> bool {
    if expected_token.trim().is_empty() {
        return false;
    }
    let Ok(client) = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_millis(1500))
        .build()
    else {
        return false;
    };
    let nonce = generate_node_token();
    let Ok(resp) = client
        .get(format!("http://127.0.0.1:{port}/health"))
        .query(&[("challenge", nonce.as_str())])
        .send()
        .await
    else {
        return false;
    };
    if !resp.status().is_success() {
        return false;
    }
    let Ok(body) = resp.json::<serde_json::Value>().await else {
        return false;
    };
    body.get("ok").and_then(|v| v.as_bool()) == Some(true)
        && body.get("role").and_then(|v| v.as_str()) == Some("server")
        && body
            .get("challengeProof")
            .and_then(|v| v.as_str())
            .is_some_and(|proof| verify_token_challenge_proof(expected_token, &nonce, proof))
}

pub async fn host(opts: HostOptions) -> Result<HostedServer, String> {
    let config = load_server_config(&opts.base_dir).await?;
    let token = config.token.clone();
    let node_count = config.nodes.len();
    let fleet = Arc::new(Fleet::new(opts.base_dir.clone(), config));

    // Agents reach the fleet MCP at the address the server ends up bound to using a scoped internal token.
    let own_url = Arc::new(std::sync::RwLock::new(String::new()));
    let mcp_internal_token = generate_node_token();
    let agents = Arc::new(agent_service(
        opts.base_dir.join("agents"),
        Arc::clone(&own_url),
        mcp_internal_token.clone(),
    ));
    let started = start_server(ServerOptions {
        fleet: Arc::clone(&fleet),
        agents: Some(Arc::clone(&agents)),
        mcp_internal_token: Some(mcp_internal_token),
        port: opts.port,
        host: opts.host.clone(),
        web_dir: opts.web_dir,
    })
    .await?;
    if let Ok(mut url) = own_url.write() {
        url.clone_from(&started.url);
    }

    // Check in with every rig PC even when no app is open, so each node's tray shows it is paired.
    let heartbeat = tokio::spawn(async move {
        loop {
            fleet.list().await;
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        }
    });

    Ok(HostedServer {
        port: started.port,
        url: started.url.clone(),
        links: build_connect_urls(started.port, &opts.host, &token),
        token,
        node_count,
        started,
        agents,
        heartbeat,
    })
}
