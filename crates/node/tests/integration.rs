use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use axum::extract::Request;
use axum::http::StatusCode;
use axum::routing::any;
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, Notify};

use mission_control_node::agents::{
    AgentCommandResult, AgentExecutor, AgentProcessHandle, AgentService, GetServerUrlFn,
    GetTokenFn,
};
use mission_control_node::config::load_node_config;
use mission_control_node::discovery::DiscoverLocalOptions;
use mission_control_node::server::{start_node_http_server, ServerOptions};
use mission_control_node::service::RigService;

struct MockNinaRig {
    port: u16,
    safe: Arc<AtomicBool>,
    _commands: Arc<Mutex<Vec<String>>>,
}

async fn start_mock_nina(name: &'static str, filters: Vec<&'static str>) -> MockNinaRig {
    let safe = Arc::new(AtomicBool::new(true));
    let commands = Arc::new(Mutex::new(Vec::new()));
    let safe_clone = Arc::clone(&safe);
    let cmds_clone = Arc::clone(&commands);

    let app = Router::new().route(
        "/v2/api/{*rest}",
        any(move |req: Request| {
            let safe = Arc::clone(&safe_clone);
            let commands = Arc::clone(&cmds_clone);
            let filters = filters.clone();
            async move {
                let route = format!("/{}", req.uri().path().trim_start_matches("/v2/api/"));
                let ok = |resp: Value| Json(json!({ "Response": resp, "Success": true }));

                match route.as_str() {
                    "/version" => ok(json!("3.1.2.0")),
                    "/equipment/mount/info" => ok(json!({
                        "Connected": true,
                        "Name": format!("{name} Mount"),
                        "RightAscension": 5.5,
                        "Declination": -5.4,
                        "Altitude": 48.0,
                        "Azimuth": 185.0,
                        "SiteLatitude": 33.4,
                        "SiteLongitude": -112.1,
                        "SiteElevation": 350.0,
                        "SideOfPier": "pierEast",
                        "AtPark": false,
                        "TrackingEnabled": true,
                        "Slewing": false
                    })),
                    "/equipment/camera/info" => ok(json!({
                        "Connected": true,
                        "Name": format!("{name} Cam"),
                        "XSize": 4000,
                        "YSize": 3000,
                        "PixelSize": 3.76,
                        "Temperature": -10.0,
                        "TargetTemp": -10.0,
                        "CoolerOn": true,
                        "CanSetTemperature": true,
                        "IsExposing": false
                    })),
                    "/equipment/filterwheel/info" => {
                        let avail: Vec<Value> = filters
                            .iter()
                            .enumerate()
                            .map(|(id, f)| json!({ "Name": f, "Id": id }))
                            .collect();
                        ok(json!({
                            "Connected": true,
                            "Name": "FilterWheel",
                            "SelectedFilter": { "Name": filters[0], "Id": 0 },
                            "AvailableFilters": avail
                        }))
                    }
                    "/equipment/safetymonitor/info" => ok(json!({
                        "Connected": true,
                        "Name": "Safety",
                        "IsSafe": safe.load(Ordering::Relaxed)
                    })),
                    "/profile/show" => ok(json!({ "TelescopeSettings": { "FocalLength": 400 } })),
                    "/image-history" => ok(json!([])),
                    "/sequence/json" => ok(json!([
                        { "Name": "Targets", "Status": "CREATED", "Items": [{ "Name": "M42", "Items": [] }] }
                    ])),
                    "/sequence/state" => ok(json!({ "state": "CREATED" })),
                    "/equipment/mount/park" => {
                        commands.lock().await.push(format!("{name}:park"));
                        ok(json!("Parked"))
                    }
                    "/sequence/start" => {
                        commands.lock().await.push(format!("{name}:start"));
                        ok(json!(true))
                    }
                    "/sequence/load" => {
                        commands.lock().await.push(format!("{name}:load"));
                        ok(json!(true))
                    }
                    other if other.starts_with("/equipment/") => ok(json!({ "Connected": false })),
                    _ => ok(json!(true)),
                }
            }
        }),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    MockNinaRig {
        port,
        safe,
        _commands: commands,
    }
}

struct MockAscom {
    port: u16,
    url: String,
    commands: Arc<Mutex<Vec<String>>>,
}

async fn start_mock_ascom() -> MockAscom {
    let commands = Arc::new(Mutex::new(Vec::new()));
    let cmds_clone = Arc::clone(&commands);

    let app = Router::new().fallback(move |req: Request| {
        let commands = Arc::clone(&cmds_clone);
        async move {
            let path = req.uri().path().to_string();
            let ok = |val: Value| Json(json!({ "Value": val, "ErrorNumber": 0, "ErrorMessage": "" }));
            match path.as_str() {
                "/management/apiversions" => ok(json!([1])),
                "/management/v1/configureddevices" => ok(json!([
                    { "DeviceName": "Alpaca Mount", "DeviceType": "Telescope", "DeviceNumber": 0 },
                    { "DeviceName": "Alpaca Cam", "DeviceType": "Camera", "DeviceNumber": 0 }
                ])),
                "/api/v1/telescope/0/connected" => ok(json!(true)),
                "/api/v1/telescope/0/rightascension" => ok(json!(6.0)),
                "/api/v1/telescope/0/declination" => ok(json!(22.5)),
                "/api/v1/telescope/0/altitude" => ok(json!(55.0)),
                "/api/v1/telescope/0/azimuth" => ok(json!(150.0)),
                "/api/v1/telescope/0/sitelatitude" => ok(json!(31.5)),
                "/api/v1/telescope/0/sitelongitude" => ok(json!(-97.1)),
                "/api/v1/telescope/0/siteelevation" => ok(json!(200.0)),
                "/api/v1/telescope/0/focallength" => ok(json!(0.5)),
                "/api/v1/telescope/0/park" => {
                    commands.lock().await.push("ascom:park".to_string());
                    ok(Value::Null)
                }
                "/api/v1/camera/0/connected" => ok(json!(true)),
                "/api/v1/camera/0/cameraxsize" => ok(json!(3000)),
                "/api/v1/camera/0/cameraysize" => ok(json!(2000)),
                "/api/v1/camera/0/pixelsizex" => ok(json!(3.76)),
                _ => ok(json!(false)),
            }
        }
    });

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    MockAscom {
        port,
        url: format!("http://127.0.0.1:{port}"),
        commands,
    }
}

struct MockIndi {
    port: u16,
    received: Arc<Mutex<String>>,
    notify: Arc<Notify>,
}

impl MockIndi {
    async fn wait_for_received(&self, substr: &str) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            if self.received.lock().await.contains(substr) {
                return;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "Timed out waiting for INDI payload containing: {substr}"
            );
            let _ = tokio::time::timeout(remaining, self.notify.notified()).await;
        }
    }
}

async fn start_mock_indi() -> MockIndi {
    let received = Arc::new(Mutex::new(String::new()));
    let notify = Arc::new(Notify::new());
    let rec_clone = Arc::clone(&received);
    let notify_clone = Arc::clone(&notify);

    let xml_props = [
        r#"<defSwitchVector device="Sim Mount" name="CONNECTION" state="Ok"><defSwitch name="CONNECT">On</defSwitch></defSwitchVector>"#,
        r#"<defNumberVector device="Sim Mount" name="EQUATORIAL_EOD_COORD" state="Ok"><defNumber name="RA">4.0</defNumber><defNumber name="DEC">12.0</defNumber></defNumberVector>"#,
        r#"<defSwitchVector device="Sim Mount" name="TELESCOPE_PARK" state="Ok"><defSwitch name="PARK">Off</defSwitch><defSwitch name="UNPARK">On</defSwitch></defSwitchVector>"#,
    ]
    .join("\n");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let received = Arc::clone(&rec_clone);
            let notify = Arc::clone(&notify_clone);
            let xml_props = xml_props.clone();
            tokio::spawn(async move {
                let (read_half, mut write_half) = socket.into_split();
                let mut reader = BufReader::new(read_half);
                let mut line = String::new();
                while let Ok(n) = reader.read_line(&mut line).await {
                    if n == 0 {
                        break;
                    }
                    received.lock().await.push_str(&line);
                    notify.notify_waiters();
                    if line.contains("<getProperties") {
                        let msg = format!("{xml_props}\n");
                        let _ = write_half.write_all(msg.as_bytes()).await;
                    }
                    line.clear();
                }
            });
        }
    });

    MockIndi {
        port,
        received,
        notify,
    }
}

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
    async fn resolve_executable(&self, candidates: &[&str]) -> Option<String> {
        if candidates.contains(&"claude") {
            Some("/usr/local/bin/claude".to_string())
        } else {
            None
        }
    }

    async fn run_command(
        &self,
        _executable: &str,
        args: &[&str],
        _timeout: Duration,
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
            return AgentCommandResult {
                stdout: json!({ "result": "M42 is currently at 48 deg altitude." }).to_string(),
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
        on_stdout_line: Arc<dyn Fn(String) + Send + Sync>,
        _on_stderr: Arc<dyn Fn(String) + Send + Sync>,
        on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync>,
    ) -> Box<dyn AgentProcessHandle> {
        assert!(args.contains(&"stream-json"), "streaming asks Claude for stream-json");
        let lines = [
            json!({ "type": "system", "subtype": "init" }),
            json!({ "type": "stream_event", "event": { "type": "content_block_delta", "delta": { "type": "text_delta", "text": "Checking " } } }),
            json!({ "type": "stream_event", "event": { "type": "content_block_start", "content_block": { "type": "tool_use", "name": "mcp__mission-control__mc_observatory_status" } } }),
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

#[tokio::test]
async fn serves_multi_provider_mcp_agents_static_web_and_ws_auth() {
    let temp_dir = tempfile::tempdir().unwrap();
    let web_dir = tempfile::tempdir().unwrap();
    tokio::fs::write(
        web_dir.path().join("index.html"),
        "<!doctype html><html><body>Mission Control</body></html>",
    )
    .await
    .unwrap();

    let nina = start_mock_nina("Wide", vec!["L", "Ha"]).await;
    let ascom = start_mock_ascom().await;
    let indi = start_mock_indi().await;

    let rig = Arc::new(RigService::new(
        temp_dir.path().to_path_buf(),
        Some(DiscoverLocalOptions {
            env: Some(HashMap::new()),
            nina_ports: Some(vec![nina.port]),
            ascom_ports: Some(vec![ascom.port]),
            indi_ports: Some(vec![indi.port]),
            skip_udp_discovery: true,
            probe_timeout_ms: Some(1000),
            existing_rigs: Vec::new(),
        }),
    ));

    let login_callbacks: Arc<Mutex<Option<CallbackPair>>> = Arc::new(Mutex::new(None));
    let base_dir_path = temp_dir.path().to_path_buf();
    let server_url_holder = Arc::new(std::sync::RwLock::new(String::new()));
    let url_getter = Arc::clone(&server_url_holder);
    let get_server_url: GetServerUrlFn = Arc::new(move || url_getter.read().unwrap().clone());
    let tok_dir = base_dir_path.clone();
    let get_token: GetTokenFn = Arc::new(move || {
        let dir = tok_dir.clone();
        Box::pin(async move { load_node_config(&dir).await.map(|c| c.token) })
    });

    let agents = Arc::new(AgentService::with_executor(
        base_dir_path.clone(),
        base_dir_path.clone(),
        HashMap::new(),
        get_server_url,
        get_token,
        Arc::new(MockExecutor {
            login_callbacks: Arc::clone(&login_callbacks),
        }),
    ));

    let mut started = start_node_http_server(ServerOptions {
        rig: Arc::clone(&rig),
        agents: Some(Arc::clone(&agents)),
        port: 0,
        host: "127.0.0.1".to_string(),
        web_dir: Some(web_dir.path().to_path_buf()),
    })
    .await
    .unwrap();
    *server_url_holder.write().unwrap() = started.url.clone();

    let config = load_node_config(&base_dir_path).await.unwrap();
    let client = reqwest::Client::new();
    let auth_header = format!("Bearer {}", config.token);

    // 1. CORS preflight & static web UI
    let preflight = client
        .request(
            reqwest::Method::OPTIONS,
            format!("{}/api/observatory/status", started.url),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.status(), StatusCode::NO_CONTENT);
    assert_eq!(
        preflight
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        "*"
    );

    let index_res = client.get(format!("{}/", started.url)).send().await.unwrap();
    assert_eq!(index_res.status(), StatusCode::OK);
    assert!(index_res.text().await.unwrap().contains("Mission Control"));

    let health_res: Value = client
        .get(format!("{}/health", started.url))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(health_res["ok"], true);
    assert_eq!(health_res["webServed"], true);

    let unauth_res = client
        .get(format!("{}/api/observatory/status", started.url))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_res.status(), StatusCode::UNAUTHORIZED);

    // 2. Auto-discovery & auto-setup via HTTP + MCP
    let discover_res: Value = client
        .get(format!("{}/api/observatory/discover", started.url))
        .header("authorization", &auth_header)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let providers: Vec<&str> = discover_res["rigs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["rig"]["provider"].as_str().unwrap())
        .collect();
    assert_eq!(providers, vec!["nina", "ascom", "indi"]);

    let mcp_discover: Value = client
        .post(format!("{}/mcp", started.url))
        .header("authorization", &auth_header)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": { "name": "mc_observatory_discover", "arguments": {} }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let mcp_payload: Value =
        serde_json::from_str(mcp_discover["result"]["content"][0]["text"].as_str().unwrap())
            .unwrap();
    assert_eq!(mcp_payload["rigs"].as_array().unwrap().len(), 3);

    let auto_setup_1: Value = client
        .post(format!("{}/api/observatory/auto-setup", started.url))
        .header("authorization", &auth_header)
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(auto_setup_1["added"].as_array().unwrap().len(), 3);
    assert_eq!(
        auto_setup_1["observatory"]["rigs"]
            .as_array()
            .unwrap()
            .len(),
        3
    );

    let auto_setup_2: Value = client
        .post(format!("{}/api/observatory/auto-setup", started.url))
        .header("authorization", &auth_header)
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(auto_setup_2["added"].as_array().unwrap().len(), 0);

    // 3. Configure all 3 rigs explicitly & query telemetry per rig
    let patch_res = client
        .patch(format!("{}/api/observatory/config", started.url))
        .header("authorization", &auth_header)
        .json(&json!({
            "observatory": {
                "defaultRigId": "nina-1",
                "rigs": [
                    { "id": "nina-1", "name": "RedCat NINA", "provider": "nina", "port": nina.port, "autoStart": false },
                    { "id": "ascom-1", "name": "Alpaca Rig", "provider": "ascom", "baseUrl": ascom.url },
                    { "id": "indi-1", "name": "INDI Rig", "provider": "indi", "host": "127.0.0.1", "port": indi.port }
                ]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(patch_res.status(), StatusCode::OK);

    let nina_status: Value = client
        .get(format!("{}/api/observatory/status?rig=nina-1", started.url))
        .header("authorization", &auth_header)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(nina_status["rigId"], "nina-1");
    assert_eq!(nina_status["provider"], "nina");
    assert_eq!(nina_status["rigs"].as_array().unwrap().len(), 3);

    let ascom_status: Value = client
        .get(format!("{}/api/observatory/status?rig=ascom-1", started.url))
        .header("authorization", &auth_header)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ascom_status["provider"], "ascom");
    assert_eq!(ascom_status["control"]["state"], "online");
    assert_eq!(ascom_status["control"]["driver"], "ASCOM Alpaca");
    assert_eq!(ascom_status["optics"]["focalLengthMm"], 500.0);

    let indi_status: Value = client
        .get(format!("{}/api/observatory/status?rig=indi-1", started.url))
        .header("authorization", &auth_header)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(indi_status["provider"], "indi");
    assert_eq!(indi_status["control"]["state"], "online");
    assert_eq!(indi_status["control"]["driver"], "INDI");

    let guiding_res: Value = client
        .get(format!("{}/api/observatory/guiding?rig=nina-1", started.url))
        .header("authorization", &auth_header)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(guiding_res.is_object());

    // 4. Mount park commands on ASCOM & INDI + Targets on ASCOM
    client
        .post(format!("{}/api/observatory/mount?rig=ascom-1", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "action": "park" }))
        .send()
        .await
        .unwrap();
    assert_eq!(*ascom.commands.lock().await, vec!["ascom:park"]);

    client
        .post(format!("{}/api/observatory/mount?rig=indi-1", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "action": "park" }))
        .send()
        .await
        .unwrap();
    indi.wait_for_received(r#"name="TELESCOPE_PARK""#).await;

    let targets_res: Value = client
        .get(format!(
            "{}/api/observatory/targets?rig=ascom-1&minAltitudeDeg=-90&limit=5",
            started.url
        ))
        .header("authorization", &auth_header)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!targets_res["targets"].as_array().unwrap().is_empty());
    assert!(targets_res["fov"]["widthDeg"].as_f64().unwrap() > 0.0);

    // 5. Safety monitor refusal on sequence start via MCP
    nina.safe.store(false, Ordering::Relaxed);
    let unsafe_start: Value = client
        .post(format!("{}/mcp", started.url))
        .header("authorization", &auth_header)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "mc_observatory_sequence_run",
                "arguments": { "action": "start", "rig": "nina-1" }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(unsafe_start["result"]["isError"], true);
    assert!(unsafe_start["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .contains("safety monitor"));

    // 5a. Targets come with a block the app renders as cards
    let targets_tool: Value = client
        .post(format!("{}/mcp", started.url))
        .header("authorization", &auth_header)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "mc_observatory_targets",
                "arguments": { "rig": "ascom-1", "limit": 3 }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let targets_payload: Value =
        serde_json::from_str(targets_tool["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let targets_block = targets_payload["block"].as_str().unwrap();
    let block_json: Value = serde_json::from_str(
        targets_block
            .strip_prefix("```mc-targets\n")
            .and_then(|b| b.strip_suffix("\n```"))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(block_json["targets"], targets_payload["targets"]);

    // 5b. Framing block for the app to render as a draggable field of view
    let frame: Value = client
        .post(format!("{}/mcp", started.url))
        .header("authorization", &auth_header)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "mc_observatory_frame",
                "arguments": { "target": "M42", "raDeg": 83.82, "decDeg": -5.39, "positionAngleDeg": 90 }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let frame_payload: Value =
        serde_json::from_str(frame["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    let block = frame_payload["block"].as_str().unwrap();
    assert!(block.starts_with("```mc-frame\n"), "{block}");
    let inner: Value = serde_json::from_str(
        block.trim_start_matches("```mc-frame\n").trim_end_matches("\n```"),
    )
    .unwrap();
    assert_eq!(inner["target"], "M42");
    assert_eq!(inner["positionAngleDeg"], 90.0);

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

    let prompt_res: Value = client
        .post(format!("{}/api/agents/prompt", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "provider": "claude", "prompt": "How high is M42?", "rigId": "nina-1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(prompt_res["reply"].as_str().unwrap().contains("48 deg"));

    let stream_res = client
        .post(format!("{}/api/agents/prompt/stream", started.url))
        .header("authorization", &auth_header)
        .json(&json!({ "provider": "claude", "prompt": "How high is M42?" }))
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

    // 7. WebSocket camera rejects unauthenticated connections with 401
    let ws_err = tokio_tungstenite::connect_async(format!(
        "ws://127.0.0.1:{}/ws/observatory/camera",
        started.port
    ))
    .await
    .expect_err("unauthenticated WS connection must fail");
    match ws_err {
        tokio_tungstenite::tungstenite::Error::Http(resp) => {
            assert_eq!(resp.status().as_u16(), 401);
        }
        other => panic!("Expected HTTP 401 on WS handshake, got: {other:?}"),
    }

    agents.dispose().await;
    started.close().await;
    rig.dispose().await;
}
