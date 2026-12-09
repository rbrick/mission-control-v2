//! A real rig node and the Mission Control server, in-process: pairing, the relay (HTTP and the
//! camera WebSocket), fleet MCP, agents, and forgetting a node.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use futures_util::StreamExt;
use reqwest::StatusCode;
use serde_json::{json, Value};
use tokio::sync::Mutex;

use mission_control_node::config::load_node_config;
use mission_control_node::server::{start_node_http_server, ServerOptions as NodeOptions};
use mission_control_node::service::RigService;
use mission_control_node::types::AgentProviderKind;
use mission_control_server::agents::{
    AgentCommandResult, AgentExecutor, AgentProcessHandle, AgentService, GetServerUrlFn, GetTokenFn,
};
use mission_control_server::config::{load_server_config, rotate_server_token};
use mission_control_server::fleet::Fleet;
use mission_control_server::host::verify_running_server_identity;
use mission_control_server::server::{start_server, ServerOptions};

type CallbackPair = (
    Arc<dyn Fn(String) + Send + Sync>,
    Arc<dyn Fn(Option<i32>) + Send + Sync>,
);

struct MockExecutor {
    login_callbacks: Arc<Mutex<Option<CallbackPair>>>,
}

struct MockProcessHandle;

impl AgentProcessHandle for MockProcessHandle {
    fn kill(&self) {}
}

#[async_trait]
impl AgentExecutor for MockExecutor {
    async fn discover_models(&self, provider: AgentProviderKind, _executable: &str) -> Result<Vec<Value>, String> {
        assert_eq!(provider, AgentProviderKind::Claude);
        Ok(vec![
            json!({"value": "sonnet", "displayName": "Sonnet 5.5", "description": "Everyday work"}),
            json!({"value": "hidden", "displayName": "Hidden", "hidden": true}),
        ])
    }
    async fn resolve_executable(&self, candidates: &[&str]) -> Option<String> {
        if candidates.contains(&"claude") {
            Some("/usr/local/bin/claude".to_string())
        } else if candidates.contains(&"codex") {
            Some("/usr/local/bin/codex".to_string())
        } else if candidates.contains(&"gemini") {
            Some("/usr/local/bin/gemini".to_string())
        } else {
            None
        }
    }

    async fn run_command(
        &self,
        _executable: &str,
        args: &[&str],
        _timeout: Duration,
        cwd: Option<&Path>,
        _env: Option<&HashMap<String, String>>,
    ) -> AgentCommandResult {
        if args.first() == Some(&"--version") {
            return AgentCommandResult {
                stdout: "2.1.0".to_string(),
                stderr: String::new(),
                exit_code: 0,
            };
        }
        if args.len() >= 2 && args[0] == "auth" && args[1] == "status" {
            return AgentCommandResult {
                stdout: json!({
                    "loggedIn": true,
                    "email": "astro@example.com",
                    "authMethod": "claude.ai",
                    "subscriptionType": "pro"
                })
                .to_string(),
                stderr: String::new(),
                exit_code: 0,
            };
        }
        if args.first() == Some(&"-p") {
            let workspace = cwd.expect("claude prompt must set isolated cwd");
            assert!(workspace.ends_with("claude-workspace") && workspace.is_dir());
            assert!(args.windows(2).any(|w| w == ["--tools", ""]));
            assert!(args.windows(2).any(|w| w == ["--permission-mode", "dontAsk"]));
            assert!(args.windows(2).any(|w| w == ["--setting-sources", ""]));
            assert!(args.contains(&"--strict-mcp-config"));
            assert_eq!(args.get(args.len() - 2), Some(&"--"));
            return AgentCommandResult {
                stdout: json!({ "result": "M42 is currently at 48 deg altitude." }).to_string(),
                stderr: String::new(),
                exit_code: 0,
            };
        }
        if args.first() == Some(&"exec") {
            let workspace = cwd.expect("codex prompt must set isolated cwd");
            assert!(workspace.ends_with("codex-workspace") && workspace.is_dir());
            assert!(args.contains(&"--skip-git-repo-check"));
            assert!(args.windows(2).any(|w| w == ["--sandbox", "read-only"]));
            assert!(args.windows(2).any(|w| w == ["-c", r#"approval_policy="never""#]));
            assert!(args
                .windows(2)
                .any(|w| w == ["--cd", workspace.to_string_lossy().as_ref()]));
            assert_eq!(args.get(args.len() - 2), Some(&"--"));
            assert!(args.last().unwrap().contains("How high is M42?"));
            return AgentCommandResult {
                stdout: "M42 is currently at 48 deg altitude.".to_string(),
                stderr: String::new(),
                exit_code: 0,
            };
        }
        AgentCommandResult {
            stdout: String::new(),
            stderr: String::new(),
            exit_code: 0,
        }
    }

    fn spawn_command(
        &self,
        _executable: &str,
        _args: &[&str],
        _cwd: Option<&Path>,
        _env: Option<&HashMap<String, String>>,
        on_output: Arc<dyn Fn(String) + Send + Sync>,
        on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync>,
    ) -> Box<dyn AgentProcessHandle> {
        let holder = Arc::clone(&self.login_callbacks);
        tokio::spawn(async move {
            *holder.lock().await = Some((on_output, on_exit));
        });
        Box::new(MockProcessHandle)
    }

    fn spawn_streaming(
        &self,
        _executable: &str,
        args: &[&str],
        cwd: Option<&Path>,
        _env: Option<&HashMap<String, String>>,
        on_stdout_line: Arc<dyn Fn(String) + Send + Sync>,
        _on_stderr: Arc<dyn Fn(String) + Send + Sync>,
        on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync>,
    ) -> Box<dyn AgentProcessHandle> {
        let workspace = cwd.expect("streaming prompt must set isolated cwd");
        assert!(workspace.ends_with("claude-workspace") && workspace.is_dir());
        assert!(args.contains(&"stream-json"), "streaming asks Claude for stream-json");
        assert!(args.windows(2).any(|w| w == ["--tools", ""]));
        assert!(args.windows(2).any(|w| w == ["--permission-mode", "dontAsk"]));
        assert!(args.windows(2).any(|w| w == ["--setting-sources", ""]));
        assert!(args.windows(2).any(|pair| pair == ["--model", "haiku"]));
        assert_eq!(args.get(args.len() - 2), Some(&"--"));
        let lines = [
            json!({ "type": "system", "subtype": "init" }),
            json!({ "type": "stream_event", "event": { "type": "content_block_delta", "delta": { "type": "text_delta", "text": "Checking " } } }),
            json!({ "type": "stream_event", "event": { "type": "content_block_start", "content_block": { "type": "tool_use", "name": "mcp__mission-control__mc_observatory_status" } } }),
            json!({ "type": "stream_event", "event": { "type": "content_block_delta", "delta": { "type": "input_json_delta", "partial_json": "{\"rigId\":\"test\"}" } } }),
            json!({ "type": "stream_event", "event": { "type": "content_block_delta", "delta": { "type": "text_delta", "text": "M42 is at 48 deg." } } }),
            json!({ "type": "result", "subtype": "success", "result": "M42 is at 48 deg.", "session_id": "sess-1" }),
        ];
        for line in lines {
            on_stdout_line(line.to_string());
        }
        on_exit(Some(0));
        Box::new(MockProcessHandle)
    }
}

async fn mcp_call(client: &reqwest::Client, url: &str, auth: &str, name: &str, args: Value) -> Value {
    let res: Value = client
        .post(url)
        .header("authorization", auth)
        .json(&json!({ "jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": { "name": name, "arguments": args } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    serde_json::from_str(res["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn pairs_nodes_relays_rigs_and_runs_agents_across_the_fleet() {
    // A rig PC with one ASCOM rig whose server is down (a port nothing listens on fails fast).
    let closed_port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let ascom_url = format!("http://127.0.0.1:{closed_port}");
    let node_dir = tempfile::tempdir().unwrap();
    let rig = Arc::new(RigService::new(node_dir.path().to_path_buf(), None));
    let mut node = start_node_http_server(NodeOptions {
        rig: Arc::clone(&rig),
        port: 0,
        host: "127.0.0.1".into(),
    })
    .await
    .unwrap();
    let node_token = load_node_config(node_dir.path()).await.unwrap().token;
    let client = reqwest::Client::new();
    let patched = client
        .patch(format!("{}/api/observatory/config", node.url))
        .bearer_auth(&node_token)
        .json(&json!({ "observatory": { "rigs": [{ "provider": "ascom", "id": "east", "name": "East Dome", "baseUrl": ascom_url }], "defaultRigId": "east" } }))
        .send()
        .await
        .unwrap();
    assert_eq!(patched.status(), StatusCode::OK);

    // The server, with a mock agent CLI.
    let server_dir = tempfile::tempdir().unwrap();
    let config = load_server_config(server_dir.path()).await.unwrap();
    let auth = format!("Bearer {}", config.token);
    let fleet = Arc::new(Fleet::new(server_dir.path().to_path_buf(), config));
    let url_holder = Arc::new(std::sync::RwLock::new(String::new()));
    let url_getter = Arc::clone(&url_holder);
    let get_server_url: GetServerUrlFn = Arc::new(move || url_getter.read().unwrap().clone());
    let mcp_internal_token = mission_control_node::config::generate_node_token();
    let mcp_token_for_agents = mcp_internal_token.clone();
    let get_token: GetTokenFn = Arc::new(move || {
        let token = mcp_token_for_agents.clone();
        Box::pin(async move { Ok(token) })
    });
    let login_callbacks: Arc<Mutex<Option<CallbackPair>>> = Arc::new(Mutex::new(None));
    let agents = Arc::new(AgentService::with_executor(
        server_dir.path().join("agents"),
        server_dir.path().to_path_buf(),
        HashMap::new(),
        get_server_url,
        get_token,
        Arc::new(MockExecutor { login_callbacks: Arc::clone(&login_callbacks) }),
    ));
    let mut started = start_server(ServerOptions {
        fleet: Arc::clone(&fleet),
        agents: Some(Arc::clone(&agents)),
        mcp_internal_token: Some(mcp_internal_token.clone()),
        port: 0,
        host: "127.0.0.1".into(),
        web_dir: None,
    })
    .await
    .unwrap();
    *url_holder.write().unwrap() = started.url.clone();
    let auth_header = auth.clone();

    // 1. The server says what it is, and wants its own token.
    let health: Value = client.get(format!("{}/health", started.url)).send().await.unwrap().json().await.unwrap();
    assert_eq!(health["role"], "server");
    let unauth = client.get(format!("{}/api/nodes", started.url)).send().await.unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    // 2. Pairing: a wrong token is refused; the node's link is accepted.
    let refused = client
        .post(format!("{}/api/nodes", started.url))
        .header("authorization", &auth)
        .json(&json!({ "url": format!("{}/#token=wrong", node.url) }))
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::BAD_REQUEST);
    let paired: Value = client
        .post(format!("{}/api/nodes", started.url))
        .header("authorization", &auth)
        .json(&json!({ "url": format!("{}/#token={}", node.url, node_token) }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let node_id = paired["node"]["id"].as_str().unwrap().to_string();
    assert_eq!(paired["node"]["rigs"][0]["id"], "east");
    let nodes: Value = client
        .get(format!("{}/api/nodes", started.url))
        .header("authorization", &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(nodes["nodes"][0]["reachable"], true);
    assert!(nodes["nodes"][0].get("token").is_none(), "node tokens stay on the server");

    // 3. The relay: the node's API under /api/nodes/{id}, with only the server's token.
    let status: Value = client
        .get(format!("{}/api/nodes/{node_id}/api/observatory/status?rig=east", started.url))
        .header("authorization", &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status["rigId"], "east");
    assert_eq!(status["rigName"], "East Dome");

    // 3b. Relay allowlist blocks non-observatory/node-local endpoints (pairing & MCP).
    let blocked_pair = client
        .get(format!("{}/api/nodes/{node_id}/pair/state", started.url))
        .header("authorization", &auth)
        .header("x-mission-control", "pair")
        .send()
        .await
        .unwrap();
    assert_eq!(blocked_pair.status(), StatusCode::FORBIDDEN);

    let blocked_mcp = client
        .post(format!("{}/api/nodes/{node_id}/mcp", started.url))
        .header("authorization", &auth)
        .json(&serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"}))
        .send()
        .await
        .unwrap();
    assert_eq!(blocked_mcp.status(), StatusCode::FORBIDDEN);

    // 4. Camera WebSocket relay rejects ?token= and enforces single-use wsTickets.
    let http_query_denied = client
        .get(format!(
            "{}/api/nodes?token={}",
            started.url,
            auth.trim_start_matches("Bearer ")
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(http_query_denied.status(), StatusCode::UNAUTHORIZED);

    let ws_query_err = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{}/api/nodes/{node_id}/ws/observatory/camera?token={}",
        started.port,
        auth.trim_start_matches("Bearer ")
    ))
    .await
    .expect_err("query ?token= on WS relay must fail");
    match ws_query_err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status().as_u16(), 401);
        }
        other => panic!("expected HTTP 401 on ?token= WS relay, got: {other:?}"),
    }

    let ticket_payload: Value = client
        .post(format!("{}/api/nodes/{node_id}/api/observatory/ws-ticket", started.url))
        .header("authorization", &auth)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let ws_ticket = ticket_payload["ticket"].as_str().unwrap();

    let ws_url = format!(
        "ws://127.0.0.1:{}/api/nodes/{node_id}/ws/observatory/camera?wsTicket={ws_ticket}",
        started.port,
    );
    let (mut socket, _) = tokio_tungstenite::connect_async(&ws_url).await.unwrap();
    let closed = tokio::time::timeout(Duration::from_secs(5), socket.next()).await.unwrap();
    match closed {
        Some(Ok(tokio_tungstenite::tungstenite::Message::Close(Some(frame)))) => {
            assert_eq!(u16::from(frame.code), 4503);
        }
        other => panic!("expected the node's 4503 close, got {other:?}"),
    }

    let ws_replay_err = tokio_tungstenite::connect_async(&ws_url)
        .await
        .expect_err("replayed WS ticket must fail");
    match ws_replay_err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status().as_u16(), 401);
        }
        other => panic!("expected HTTP 401 on replayed WS ticket, got: {other:?}"),
    }

    // 5. Fleet MCP: rigs are addressed as nodeId/rigId, or default to the rig the user has open.
    let mcp = format!("{}/mcp", started.url);
    let listed: Value = client
        .post(&mcp)
        .header("authorization", &auth)
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert!(tools.iter().any(|t| t["name"] == "mc_fleet_rigs"));
    assert!(tools.iter().all(|t| t["name"] == "mc_fleet_rigs" || t["inputSchema"]["properties"]["rig"].is_object()));
    let fleet_rigs = mcp_call(&client, &mcp, &auth, "mc_fleet_rigs", json!({})).await;
    let rig_key = format!("{node_id}/east");
    assert_eq!(fleet_rigs["rigs"][0]["rig"], rig_key);
    let rig_status = mcp_call(&client, &mcp, &auth, "mc_observatory_status", json!({ "rig": rig_key })).await;
    // The rig's ASCOM server is offline, so the node answers for that rig with why.
    assert!(rig_status["error"].as_str().unwrap().contains(&ascom_url), "{rig_status}");
    let defaulted = mcp_call(
        &client,
        &format!("{mcp}?rig={node_id}/east"),
        &auth,
        "mc_observatory_frame",
        json!({ "target": "M42", "raDeg": 83.82, "decDeg": -5.39 }),
    )
    .await;
    assert!(defaulted["block"].as_str().unwrap().starts_with("```mc-frame\n"));
    let unknown = mcp_call(&client, &mcp, &auth, "mc_observatory_status", json!({ "rig": "nope/east" })).await;
    assert!(unknown["error"].as_str().unwrap().contains("mc_fleet_rigs"));

    // 5b. Internal MCP token is valid only on /mcp, never on fleet/admin APIs.
    let mcp_auth = format!("Bearer {mcp_internal_token}");
    let internal_mcp_ok = client
        .post(&mcp)
        .header("authorization", &mcp_auth)
        .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }))
        .send()
        .await
        .unwrap();
    assert_eq!(internal_mcp_ok.status(), StatusCode::OK);
    let internal_nodes_denied = client
        .get(format!("{}/api/nodes", started.url))
        .header("authorization", &mcp_auth)
        .send()
        .await
        .unwrap();
    assert_eq!(internal_nodes_denied.status(), StatusCode::UNAUTHORIZED);

    // 6. Agents endpoints: providers, login URL streaming, prompt
    let providers_res: Value = client
        .get(format!("{}/api/agents/providers", started.url))
        .header("authorization", &auth_header)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let claude = providers_res["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "claude")
        .unwrap();
    assert_eq!(claude["authenticated"], true);
    assert_eq!(claude["accountLabel"], "astro@example.com");

    let login_start: Value = client
        .post(format!("{}/api/agents/login", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "provider": "claude" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(login_start["state"], "pending");
    let session_id = login_start["id"].as_str().unwrap();

    // Wait briefly until MockExecutor's spawn stores callbacks, then fire output & exit
    let mut fired = false;
    for _ in 0..40 {
        if let Some((ref on_out, ref on_exit)) = *login_callbacks.lock().await {
            on_out("Open https://claude.ai/oauth/authorize?code=123 to continue\n".to_string());
            on_exit(Some(0));
            fired = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(fired, "MockExecutor callbacks were not registered");

    let mut login_poll = json!({});
    for _ in 0..40 {
        login_poll = client
            .get(format!(
                "{}/api/agents/login/{}",
                started.url, session_id
            ))
            .header("authorization", &auth_header)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if login_poll["state"] == "succeeded" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(login_poll["state"], "succeeded");
    assert_eq!(
        login_poll["loginUrl"],
        "https://claude.ai/oauth/authorize?code=123"
    );

    let model_list: Value = client
        .get(format!("{}/api/agents/providers/claude/models", started.url))
        .header("authorization", &auth_header)
        .send()
        .await.unwrap()
        .error_for_status().unwrap()
        .json().await.unwrap();
    assert_eq!(model_list["models"], json!([
        {"id": "sonnet", "name": "Sonnet 5.5", "description": "Everyday work"}
    ]));

    let prompt_res: Value = client
        .post(format!("{}/api/agents/prompt", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "provider": "claude", "prompt": "How high is M42?", "rigId": rig_key }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(prompt_res["reply"].as_str().unwrap().contains("48 deg"));

    // Unknown/forged --resume session IDs are refused, and unsandboxed harnesses are disabled by default.
    let forged_resume = client
        .post(format!("{}/api/agents/prompt", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "provider": "claude", "prompt": "hi", "sessionId": "forged-session" }))
        .send()
        .await
        .unwrap();
    assert_eq!(forged_resume.status(), StatusCode::BAD_REQUEST);

    let disabled_gemini = client
        .post(format!("{}/api/agents/prompt", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "provider": "gemini", "prompt": "hi" }))
        .send()
        .await
        .unwrap();
    assert_eq!(disabled_gemini.status(), StatusCode::BAD_REQUEST);

    let codex_prompt: Value = client
        .post(format!("{}/api/agents/prompt", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "provider": "codex", "prompt": "How high is M42?" }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(codex_prompt["reply"], "M42 is currently at 48 deg altitude.");

    let stream_res = client
        .post(format!("{}/api/agents/prompt/stream", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "provider": "claude", "model": "haiku", "prompt": "How high is M42?" }))
        .send()
        .await
        .unwrap();
    assert_eq!(
        stream_res.headers()["content-type"].to_str().unwrap(),
        "application/x-ndjson"
    );
    let events: Vec<Value> = stream_res
        .text()
        .await
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(
        events,
        vec![
            json!({ "type": "text", "text": "Checking " }),
            json!({ "type": "tool", "name": "mcp__mission-control__mc_observatory_status" }),
            json!({ "type": "text", "text": "M42 is at 48 deg." }),
            json!({ "type": "done", "reply": "M42 is at 48 deg.", "sessionId": "sess-1", "durationMs": events[3]["durationMs"] }),
        ]
    );

    // Resuming the Claude session learned from the streaming turn succeeds.
    let resumed_prompt = client
        .post(format!("{}/api/agents/prompt", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "provider": "claude", "prompt": "Continue", "sessionId": "sess-1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resumed_prompt.status(), StatusCode::OK);

    // 7. Forgetting the node removes it and its relay.
    let forgot = client
        .delete(format!("{}/api/nodes/{node_id}", started.url))
        .header("authorization", &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(forgot.status(), StatusCode::OK);
    let gone = client
        .get(format!("{}/api/nodes/{node_id}/api/observatory/status", started.url))
        .header("authorization", &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(gone.status(), StatusCode::NOT_FOUND);

    // 8. Live server token rotation rejects the old token and accepts the new token without restart.
    let rotated = rotate_server_token(server_dir.path()).await.unwrap();
    let old_denied = client
        .get(format!("{}/api/nodes", started.url))
        .header("authorization", &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(old_denied.status(), StatusCode::UNAUTHORIZED);
    let rotated_ok = client
        .get(format!("{}/api/nodes", started.url))
        .bearer_auth(&rotated.token)
        .send()
        .await
        .unwrap();
    assert_eq!(rotated_ok.status(), StatusCode::OK);

    // 9. Challenge-response server verification succeeds only with matching server token.
    assert!(verify_running_server_identity(started.port, &rotated.token).await);
    assert!(!verify_running_server_identity(started.port, "wrong-token").await);
    let rogue_app = axum::Router::new().route(
        "/health",
        axum::routing::get(|| async {
            axum::Json(json!({ "ok": true, "version": "0.1.0", "role": "server" }))
        }),
    );
    let rogue_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rogue_port = rogue_listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(rogue_listener, rogue_app).await;
    });
    assert!(!verify_running_server_identity(rogue_port, &rotated.token).await);

    agents.dispose().await;
    started.close().await;
    node.close().await;
    rig.dispose().await;
}
