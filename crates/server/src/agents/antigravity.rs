use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;

use mission_control_node::types::AgentStreamEvent;

pub(super) struct Session {
    _child: Child,
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
    next_id: u64,
    setup: Value,
}

impl Session {
    async fn launch(
        executable: &str,
        env: &HashMap<String, String>,
        cwd: &Path,
    ) -> Result<(Self, PathBuf), String> {
        tokio::fs::create_dir_all(cwd).await.map_err(|err| err.to_string())?;
        let cwd = tokio::fs::canonicalize(cwd).await.map_err(|err| err.to_string())?;
        let mut command = Command::new(executable);
        command.args(["acp", "--stdio"])
            .env_clear()
            .envs(env)
            .current_dir(&cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command.spawn().map_err(|err| format!("Could not start Antigravity: {err}"))?;
        let input = child.stdin.take().ok_or("Antigravity stdin is unavailable.")?;
        let output = child.stdout.take().ok_or("Antigravity stdout is unavailable.")?;
        let session = Self {
            _child: child,
            input,
            output: BufReader::new(output).lines(),
            next_id: 1,
            setup: Value::Null,
        };
        Ok((session, cwd))
    }

    async fn initialize(&mut self) -> Result<(), String> {
        self.call("initialize", json!({
            "protocolVersion": 1,
            "clientCapabilities": {},
            "clientInfo": { "name": "mission-control", "version": env!("CARGO_PKG_VERSION") },
        }), None).await?;
        Ok(())
    }

    pub async fn open(
        executable: &str,
        env: &HashMap<String, String>,
        cwd: &Path,
        mcp_servers: Vec<Value>,
    ) -> Result<Self, String> {
        let (mut session, cwd) = Self::launch(executable, env, cwd).await?;
        tokio::time::timeout(Duration::from_secs(15), async {
            session.initialize().await?;
            let cwd = cwd.to_string_lossy();
            let cwd = cwd.strip_prefix(r"\\?\").unwrap_or(&cwd);
            let params = json!({ "cwd": cwd, "mcpServers": mcp_servers });
            session.setup = session.call("session/new", params, None).await?;
            session.id()?;
            Ok(session)
        }).await.map_err(|_| "Antigravity did not open a session in time.".to_string())?
    }

    pub async fn logout(executable: &str, env: &HashMap<String, String>, cwd: &Path) -> Result<(), String> {
        let (mut session, _) = Self::launch(executable, env, cwd).await?;
        tokio::time::timeout(Duration::from_secs(8), async {
            session.initialize().await?;
            session.call("logout", json!({}), None).await?;
            Ok(())
        }).await.map_err(|_| "Antigravity sign-out timed out.".to_string())?
    }

    fn id(&self) -> Result<&str, String> {
        self.setup["sessionId"].as_str().ok_or_else(|| "Antigravity did not return a session ID.".into())
    }

    fn model_config(&self) -> Option<&Value> {
        self.setup["configOptions"].as_array()?.iter().find(|option| {
            option["category"] == "model" || option["id"] == "model"
        })
    }

    pub fn models(&self) -> Vec<Value> {
        let mut models = Vec::new();
        if let Some(options) = self.model_config().and_then(|option| option["options"].as_array()) {
            for option in options {
                if let Some(group) = option["options"].as_array() {
                    models.extend(group.iter());
                } else {
                    models.push(option);
                }
            }
        }
        if models.is_empty() {
            models.extend(self.setup.pointer("/models/availableModels").and_then(Value::as_array).into_iter().flatten());
        }
        models.into_iter().filter_map(|model| {
            let id = model["value"].as_str().or_else(|| model["modelId"].as_str())?;
            Some(json!({
                "id": id,
                "name": model["name"].as_str().unwrap_or(id),
                "description": model["description"].as_str().unwrap_or_default(),
            }))
        }).collect()
    }

    pub async fn prompt(
        &mut self,
        text: String,
        model: Option<&str>,
        events: Option<&mpsc::Sender<AgentStreamEvent>>,
    ) -> Result<String, String> {
        let id = self.id()?.to_owned();
        if let Some(model) = model {
            let config_id = self.model_config().and_then(|config| config["id"].as_str());
            let (method, params) = match config_id {
                Some(config_id) => ("session/set_config_option", json!({
                    "sessionId": id, "configId": config_id, "value": model,
                })),
                None => ("session/set_model", json!({ "sessionId": id, "modelId": model })),
            };
            self.call(method, params, None).await?;
        }
        let mut reply = String::new();
        self.call("session/prompt", json!({
            "sessionId": id,
            "prompt": [{ "type": "text", "text": text }],
        }), Some((&mut reply, events))).await?;
        if reply.trim().is_empty() {
            return Err("Antigravity finished without replying.".into());
        }
        Ok(reply)
    }

    async fn write(&mut self, message: Value) -> Result<(), String> {
        self.input.write_all(format!("{message}\n").as_bytes()).await
            .map_err(|_| "Could not write to Antigravity.".into())
    }

    async fn call(
        &mut self,
        method: &str,
        params: Value,
        mut turn: Option<(&mut String, Option<&mpsc::Sender<AgentStreamEvent>>)>,
    ) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        self.write(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).await?;
        while let Some(line) = self.output.next_line().await.map_err(|_| "Could not read from Antigravity.")? {
            let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
            if let Some(incoming) = message["method"].as_str() {
                if let Some(request_id) = message.get("id") {
                    let response = if incoming == "session/request_permission" {
                        json!({ "result": { "outcome": permission_outcome(&message["params"]) } })
                    } else {
                        json!({ "error": { "code": -32601, "message": "Client method unavailable" } })
                    };
                    let mut response = response;
                    response["jsonrpc"] = json!("2.0");
                    response["id"] = request_id.clone();
                    self.write(response).await?;
                } else if incoming == "session/update" {
                    if let Some((reply, events)) = turn.as_mut() {
                        let update = &message["params"]["update"];
                        let event = match update["sessionUpdate"].as_str() {
                            Some("agent_message_chunk") => update.pointer("/content/text").and_then(Value::as_str).map(|text| {
                                reply.push_str(text);
                                AgentStreamEvent::Text { text: text.into() }
                            }),
                            Some("tool_call") => update["name"].as_str().or_else(|| update["title"].as_str())
                                .map(|name| AgentStreamEvent::Tool { name: name.into() }),
                            _ => None,
                        };
                        if let (Some(tx), Some(event)) = (events, event) {
                            tx.send(event).await.map_err(|_| "The assistant disconnected.")?;
                        }
                    }
                }
                continue;
            }
            if message["id"] == id {
                if let Some(error) = message.get("error") {
                    if error["code"] == -32000 {
                        return Err("Sign in to Antigravity on the Mission Control server.".into());
                    }
                    return Err(format!("Antigravity {method}: {}", error["message"].as_str().unwrap_or("request failed")));
                }
                return Ok(message["result"].clone());
            }
        }
        Err("Antigravity closed before completing the request.".into())
    }
}

fn permission_outcome(params: &Value) -> Value {
    let tool = params.pointer("/toolCall/name").and_then(Value::as_str)
        .and_then(|name| name.strip_prefix("mcp_mission-control_"));
    // Match the same registered MCP tools the Claude harness can call.
    let registered = crate::mcp::fleet_mcp_tools();
    let allowed = tool.is_some_and(|name| {
        registered.as_array().is_some_and(|tools| tools.iter().any(|tool| tool["name"] == name))
    });
    let options = params["options"].as_array().into_iter().flatten();
    let kind = if allowed { "allow_once" } else { "reject_once" };
    match options.filter(|option| option["kind"] == kind).find_map(|option| option["optionId"].as_str()) {
        Some(id) => json!({ "outcome": "selected", "optionId": id }),
        None => json!({ "outcome": "cancelled" }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approves_only_registered_mission_control_tools() {
        let request = |name| json!({
            "toolCall": { "name": name },
            "options": [
                { "kind": "allow_once", "optionId": "allow" },
                { "kind": "reject_once", "optionId": "deny" }
            ],
        });
        assert_eq!(permission_outcome(&request("mcp_mission-control_mc_observatory_status"))["optionId"], "allow");
        assert_eq!(permission_outcome(&request("mcp_mission-control_other"))["optionId"], "deny");
        assert_eq!(permission_outcome(&request("run_command"))["optionId"], "deny");
    }
}
