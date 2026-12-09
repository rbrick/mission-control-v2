use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use regex::Regex;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

mod antigravity;
use tokio::process::Command;
use tokio::sync::{mpsc, Mutex};
use uuid::Uuid;

use mission_control_node::types::{
    AgentChatRole, AgentChatTurn, AgentLoginSession, AgentLoginSessionState, AgentPromptRequest,
    AgentPromptResponse, AgentProviderKind, AgentProviderStatus, AgentStreamEvent,
};

const PROMPT_TIMEOUT: Duration = Duration::from_secs(180);

struct PromptInvocation {
    provider: AgentProviderKind,
    provider_name: &'static str,
    exe: String,
    args: Vec<String>,
    /// Claude's per-turn MCP config, removed once the turn ends.
    mcp_file: Option<PathBuf>,
}

enum RawOutput {
    Line(String),
    Stderr(String),
    Exit(Option<i32>),
}

fn failure_detail(stderr: &str, stdout: &str, provider_name: &str) -> String {
    [stderr.trim(), stdout.trim()]
        .into_iter()
        .find(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{provider_name} prompt failed"))
}

/// Turns a CLI's stdout lines into stream events. Claude speaks `stream-json`; other CLIs print
/// their reply as plain text.
struct StreamParser {
    claude: bool,
    text: String,
    stderr: String,
    reply: Option<String>,
    session_id: Option<String>,
    error: Option<String>,
}

impl StreamParser {
    fn new(claude: bool) -> Self {
        Self {
            claude,
            text: String::new(),
            stderr: String::new(),
            reply: None,
            session_id: None,
            error: None,
        }
    }

    fn line(&mut self, line: &str) -> Vec<AgentStreamEvent> {
        if !self.claude {
            self.text.push_str(line);
            self.text.push('\n');
            return vec![AgentStreamEvent::Text { text: format!("{line}\n") }];
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            return Vec::new();
        };
        let str_at = |v: &serde_json::Value, path: &[&str]| {
            path.iter()
                .try_fold(v, |acc, key| acc.get(key))
                .and_then(|v| v.as_str())
                .map(str::to_string)
        };
        match value.get("type").and_then(|t| t.as_str()) {
            Some("stream_event") => {
                let event = &value["event"];
                match event.get("type").and_then(|t| t.as_str()) {
                    Some("content_block_delta") if event["delta"]["type"] == "text_delta" => str_at(event, &["delta", "text"])
                        .map(|text| vec![AgentStreamEvent::Text { text }])
                        .unwrap_or_default(),
                    Some("content_block_start")
                        if str_at(event, &["content_block", "type"]).as_deref() == Some("tool_use") =>
                    {
                        str_at(event, &["content_block", "name"])
                            .map(|name| vec![AgentStreamEvent::Tool { name }])
                            .unwrap_or_default()
                    }
                    _ => Vec::new(),
                }
            }
            Some("result") => {
                self.session_id = str_at(&value, &["session_id"]);
                let result = str_at(&value, &["result"]).unwrap_or_default();
                if value.get("is_error").and_then(|v| v.as_bool()) == Some(true) {
                    self.error = Some(if result.is_empty() { "Claude reported an error.".into() } else { result });
                } else {
                    self.reply = Some(result);
                }
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn stderr(&mut self, chunk: &str) {
        self.stderr.push_str(chunk);
        if self.stderr.len() > 8192 {
            let cut = self.stderr.len() - 8192;
            let cut = (cut..self.stderr.len()).find(|i| self.stderr.is_char_boundary(*i)).unwrap_or(0);
            self.stderr.drain(..cut);
        }
    }

    fn finish(self, code: Option<i32>, provider_name: &str, elapsed: Duration) -> AgentStreamEvent {
        if let Some(message) = self.error {
            return AgentStreamEvent::Error { message };
        }
        if code != Some(0) && self.reply.is_none() {
            return AgentStreamEvent::Error {
                message: failure_detail(&self.stderr, &self.text, provider_name),
            };
        }
        AgentStreamEvent::Done {
            reply: self.reply.unwrap_or_else(|| self.text.trim().to_string()),
            session_id: self.session_id,
            duration_ms: elapsed.as_millis() as u64,
        }
    }
}

/// Most recent turns only, so a long chat cannot outgrow the command line.
const TRANSCRIPT_MAX_CHARS: usize = 12_000;

fn transcript(history: &[AgentChatTurn]) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut used = 0;
    for turn in history.iter().rev() {
        let who = match turn.role {
            AgentChatRole::User => "User",
            AgentChatRole::Assistant => "Assistant",
        };
        let line = format!("{who}: {}", turn.text.trim());
        used += line.len();
        if used > TRANSCRIPT_MAX_CHARS {
            break;
        }
        lines.push(line);
    }
    if lines.is_empty() {
        return String::new();
    }
    lines.reverse();
    format!("Conversation so far:\n{}\n\n", lines.join("\n"))
}

#[derive(Debug, Clone)]
pub struct AgentCommandResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

pub trait AgentProcessHandle: Send + Sync {
    fn kill(&self);
}

pub struct AgentSpawnedCallbacks {
    pub handle: Box<dyn AgentProcessHandle>,
}

#[async_trait]
pub trait AgentExecutor: Send + Sync {
    async fn resolve_executable(&self, candidates: &[&str]) -> Option<String>;
    async fn run_command(
        &self,
        executable: &str,
        args: &[&str],
        timeout: Duration,
    ) -> AgentCommandResult;
    async fn discover_models(&self, _provider: AgentProviderKind, _executable: &str) -> Result<Vec<serde_json::Value>, String> {
        Err("Model discovery is unavailable.".into())
    }
    fn spawn_command(
        &self,
        executable: &str,
        args: &[&str],
        on_output: Arc<dyn Fn(String) + Send + Sync>,
        on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync>,
    ) -> Box<dyn AgentProcessHandle>;
    /// Like `spawn_command`, but stdout arrives whole line by line, stderr separately, and
    /// `on_exit` only after every stdout line has been delivered.
    fn spawn_streaming(
        &self,
        executable: &str,
        args: &[&str],
        on_stdout_line: Arc<dyn Fn(String) + Send + Sync>,
        on_stderr: Arc<dyn Fn(String) + Send + Sync>,
        on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync>,
    ) -> Box<dyn AgentProcessHandle>;
}

struct TokioProcessHandle {
    cancel: Arc<tokio::sync::Notify>,
}

impl AgentProcessHandle for TokioProcessHandle {
    fn kill(&self) {
        // A stored permit still stops a process whose task has not started waiting yet.
        self.cancel.notify_one();
    }
}

pub struct DefaultAgentExecutor {
    pub env: HashMap<String, String>,
    pub home_dir: PathBuf,
}

impl DefaultAgentExecutor {
    pub fn system() -> Self {
        Self {
            env: std::env::vars().collect(),
            home_dir: dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")),
        }
    }

    fn env_val(&self, key: &str) -> Option<&str> {
        self.env
            .get(key)
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}

#[async_trait]
impl AgentExecutor for DefaultAgentExecutor {
    async fn discover_models(&self, provider: AgentProviderKind, executable: &str) -> Result<Vec<serde_json::Value>, String> {
        use serde_json::{Value, json};

        let mut cmd = Command::new(executable);
        cmd.envs(&self.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        match provider {
            AgentProviderKind::Codex => cmd.arg("app-server"),
            AgentProviderKind::Claude => cmd.args(["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]),
            _ => return Ok(Vec::new()),
        };
        let mut child = cmd.spawn().map_err(|_| "Could not start the harness.")?;
        let mut input = child.stdin.take().unwrap();
        let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
        let write = |value: Value| format!("{value}\n");
        let send = if provider == AgentProviderKind::Codex {
            json!({"id": 0, "method": "initialize", "params": {"clientInfo": {"name": "mission-control", "version": env!("CARGO_PKG_VERSION")}}})
        } else {
            json!({"type": "control_request", "request_id": "models", "request": {"subtype": "initialize"}})
        };
        tokio::time::timeout(Duration::from_secs(8), async {
            input.write_all(write(send).as_bytes()).await.map_err(|_| "Could not query the harness.")?;
            let mut models = Vec::new();
            let mut list_id = 1;
            while let Some(line) = output.next_line().await.map_err(|_| "Could not read the model list.")? {
                let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
                if provider == AgentProviderKind::Claude {
                    let response = &message["response"];
                    if response["request_id"] == "models" {
                        return response["response"]["models"].as_array().cloned().ok_or("Claude Code did not return a model list.");
                    }
                } else if message["id"] == 0 {
                    if message.get("result").is_none() {
                        return Err("Codex app-server could not initialize.");
                    }
                    input.write_all(write(json!({"method": "initialized"})).as_bytes()).await.map_err(|_| "Could not initialize Codex.")?;
                    input.write_all(write(json!({"id": list_id, "method": "model/list", "params": {"includeHidden": false}})).as_bytes()).await.map_err(|_| "Could not query Codex models.")?;
                } else if message["id"] == list_id {
                    let result = &message["result"];
                    models.extend(result["data"].as_array().ok_or("Codex did not return a model list.")?.iter().cloned());
                    let Some(cursor) = result["nextCursor"].as_str() else { return Ok(models) };
                    list_id += 1;
                    input.write_all(write(json!({"id": list_id, "method": "model/list", "params": {"includeHidden": false, "cursor": cursor}})).as_bytes()).await.map_err(|_| "Could not query Codex models.")?;
                }
            }
            Err("The harness closed before returning its models.")
        }).await.map_err(|_| "Model discovery timed out.")?.map_err(str::to_string)
    }

    async fn resolve_executable(&self, candidates: &[&str]) -> Option<String> {
        let is_win = cfg!(windows);
        let sep = if is_win { ';' } else { ':' };
        let raw_path = self.env.get("PATH").or_else(|| self.env.get("Path")).cloned().unwrap_or_default();

        let mut search_dirs: Vec<PathBuf> = raw_path
            .split(sep)
            .filter(|s| !s.is_empty())
            .map(|s| PathBuf::from(s.trim_matches('"')))
            .collect();
        search_dirs.push(self.home_dir.join(".local").join("bin"));
        search_dirs.push(self.home_dir.join(".npm-global").join("bin"));

        if is_win {
            if let Some(appdata) = self.env_val("APPDATA") {
                search_dirs.push(PathBuf::from(appdata).join("npm"));
            }
            if let Some(local) = self.env_val("LOCALAPPDATA") {
                search_dirs.push(PathBuf::from(local).join("Programs"));
                if candidates.contains(&"agy") {
                    search_dirs.push(PathBuf::from(local).join("agy").join("bin"));
                }
            }
        } else {
            search_dirs.push(PathBuf::from("/usr/local/bin"));
            search_dirs.push(PathBuf::from("/opt/homebrew/bin"));
        }

        let extensions: Vec<String> = if is_win {
            self.env_val("PATHEXT")
                .unwrap_or(".EXE;.CMD;.BAT;.COM")
                .split(';')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        } else {
            vec![String::new()]
        };

        for name in candidates {
            for dir in &search_dirs {
                for ext in &extensions {
                    let file_name = if is_win && !name.contains('.') {
                        format!("{name}{ext}")
                    } else {
                        (*name).to_string()
                    };
                    let full = dir.join(file_name);
                    if tokio::fs::metadata(&full).await.is_ok_and(|m| m.is_file()) {
                        return Some(full.to_string_lossy().to_string());
                    }
                }
            }
        }
        None
    }

    async fn run_command(
        &self,
        executable: &str,
        args: &[&str],
        timeout: Duration,
    ) -> AgentCommandResult {
        let mut cmd = Command::new(executable);
        cmd.args(args)
            .envs(&self.env)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);

        match tokio::time::timeout(timeout, cmd.output()).await {
            Ok(Ok(out)) => AgentCommandResult {
                stdout: String::from_utf8_lossy(&out.stdout).to_string(),
                stderr: String::from_utf8_lossy(&out.stderr).to_string(),
                exit_code: out.status.code().unwrap_or(1),
            },
            Ok(Err(err)) => AgentCommandResult {
                stdout: String::new(),
                stderr: err.to_string(),
                exit_code: 1,
            },
            Err(_) => AgentCommandResult {
                stdout: String::new(),
                stderr: "Command timed out.".to_string(),
                exit_code: 1,
            },
        }
    }

    fn spawn_command(
        &self,
        executable: &str,
        args: &[&str],
        on_output: Arc<dyn Fn(String) + Send + Sync>,
        on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync>,
    ) -> Box<dyn AgentProcessHandle> {
        let exe = executable.to_string();
        let arg_vec: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
        let env = self.env.clone();
        let cancel = Arc::new(tokio::sync::Notify::new());
        let cancel_task = Arc::clone(&cancel);

        tokio::spawn(async move {
            let mut cmd = Command::new(&exe);
            cmd.args(&arg_vec)
                .envs(&env)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            #[cfg(windows)]
            cmd.creation_flags(0x08000000);

            let Ok(mut child) = cmd.spawn() else {
                on_exit(Some(1));
                return;
            };
            if let Some(mut stdout) = child.stdout.take() {
                let cb = Arc::clone(&on_output);
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    while let Ok(n) = stdout.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        cb(String::from_utf8_lossy(&buf[..n]).to_string());
                    }
                });
            }
            if let Some(mut stderr) = child.stderr.take() {
                let cb = Arc::clone(&on_output);
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    while let Ok(n) = stderr.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        cb(String::from_utf8_lossy(&buf[..n]).to_string());
                    }
                });
            }

            let status = tokio::select! {
                _ = cancel_task.notified() => {
                    let _ = child.kill().await;
                    None
                }
                res = child.wait() => res.ok().and_then(|s| s.code()),
            };
            on_exit(status);
        });

        Box::new(TokioProcessHandle { cancel })
    }

    fn spawn_streaming(
        &self,
        executable: &str,
        args: &[&str],
        on_stdout_line: Arc<dyn Fn(String) + Send + Sync>,
        on_stderr: Arc<dyn Fn(String) + Send + Sync>,
        on_exit: Arc<dyn Fn(Option<i32>) + Send + Sync>,
    ) -> Box<dyn AgentProcessHandle> {
        let exe = executable.to_string();
        let arg_vec: Vec<String> = args.iter().map(|s| (*s).to_string()).collect();
        let env = self.env.clone();
        let cancel = Arc::new(tokio::sync::Notify::new());
        let cancel_task = Arc::clone(&cancel);

        tokio::spawn(async move {
            let mut cmd = Command::new(&exe);
            cmd.args(&arg_vec)
                .envs(&env)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            #[cfg(windows)]
            cmd.creation_flags(0x08000000);

            let mut child = match cmd.spawn() {
                Ok(child) => child,
                Err(err) => {
                    on_stderr(err.to_string());
                    on_exit(None);
                    return;
                }
            };
            let stdout_task = child.stdout.take().map(|stdout| {
                tokio::spawn(async move {
                    let mut lines = BufReader::new(stdout).lines();
                    while let Ok(Some(line)) = lines.next_line().await {
                        on_stdout_line(line);
                    }
                })
            });
            if let Some(mut stderr) = child.stderr.take() {
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    while let Ok(n) = stderr.read(&mut buf).await {
                        if n == 0 {
                            break;
                        }
                        on_stderr(String::from_utf8_lossy(&buf[..n]).to_string());
                    }
                });
            }

            let status = tokio::select! {
                _ = cancel_task.notified() => {
                    let _ = child.kill().await;
                    None
                }
                res = child.wait() => res.ok().and_then(|s| s.code()),
            };
            if let Some(task) = stdout_task {
                let _ = task.await;
            }
            on_exit(status);
        });

        Box::new(TokioProcessHandle { cancel })
    }
}

struct ProviderDef {
    id: AgentProviderKind,
    name: &'static str,
    binaries: &'static [&'static str],
    login_command: &'static str,
    login_args: &'static [&'static str],
    logout_args: Option<&'static [&'static str]>,
}

const PROVIDERS: &[ProviderDef] = &[
    ProviderDef {
        id: AgentProviderKind::Claude,
        name: "Claude Code",
        binaries: &["claude"],
        login_command: "claude auth login",
        login_args: &["auth", "login"],
        logout_args: Some(&["auth", "logout"]),
    },
    ProviderDef {
        id: AgentProviderKind::Codex,
        name: "OpenAI Codex",
        binaries: &["codex"],
        login_command: "codex login",
        login_args: &["login"],
        logout_args: Some(&["logout"]),
    },
    ProviderDef {
        id: AgentProviderKind::Opencode,
        name: "OpenCode",
        binaries: &["opencode"],
        login_command: "opencode auth login",
        login_args: &["auth", "login"],
        logout_args: None,
    },
    ProviderDef {
        id: AgentProviderKind::Gemini,
        name: "Gemini CLI",
        binaries: &["gemini"],
        login_command: "gemini",
        login_args: &[],
        logout_args: None,
    },
    ProviderDef {
        id: AgentProviderKind::Antigravity,
        name: "Antigravity",
        binaries: &["agy"],
        login_command: "agy acp --login",
        login_args: &["acp", "--login"],
        logout_args: None,
    },
];

/// The server's MCP endpoint, defaulting tool calls to the rig the user has open.
fn mcp_url(server_url: &str, rig: Option<&str>) -> String {
    let base = format!("{server_url}/mcp");
    match rig.map(str::trim).filter(|r| !r.is_empty()) {
        Some(rig) => reqwest::Url::parse_with_params(&base, [("rig", rig)])
            .map(|u| u.to_string())
            .unwrap_or(base),
        None => base,
    }
}

fn observatory_prompt(rig: Option<&str>) -> String {
    let rig_ctx = rig
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| format!("The user has rig {id} open; tools act on it unless you pass another rig from mc_fleet_rigs. "))
        .unwrap_or_default();
    format!(
        "You are an observatory operations assistant for Mission Control. {rig_ctx}Use the mission-control MCP tools to inspect rig status, catalog targets, sequences, config, and equipment safely. Never slew or start an imaging sequence if the safety monitor reports unsafe conditions. When you suggest targets from mc_observatory_targets, put the fenced block it returns in your reply so the user sees them as cards. When the user should choose or adjust how a target is framed, call mc_observatory_frame and put the fenced block it returns in your reply. To set up a night, call mc_observatory_sequence_load with just the target, the framing and any exposures, dither interval or minimum altitude the user asked for; the node builds startup, waits, cooling, guiding and teardown from the rig's session settings, so don't invent those. For darkness, filters or how long to shoot, call mc_observatory_plan and pass its filterSet and strategy on rather than working out counts yourself. Relay the outline it returns."
    )
}

pub type GetServerUrlFn = Arc<dyn Fn() -> String + Send + Sync>;
pub type GetTokenFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> + Send + Sync>;

struct SessionEntry {
    session: AgentLoginSession,
    handle: Option<Box<dyn AgentProcessHandle>>,
}

pub struct AgentService {
    base_dir: PathBuf,
    home_dir: PathBuf,
    env: HashMap<String, String>,
    get_server_url: GetServerUrlFn,
    get_token: GetTokenFn,
    executor: Arc<dyn AgentExecutor>,
    sessions: Arc<Mutex<HashMap<String, SessionEntry>>>,
}

impl AgentService {
    pub fn new(
        base_dir: PathBuf,
        get_server_url: GetServerUrlFn,
        get_token: GetTokenFn,
    ) -> Self {
        Self::with_executor(
            base_dir,
            dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")),
            std::env::vars().collect(),
            get_server_url,
            get_token,
            Arc::new(DefaultAgentExecutor::system()),
        )
    }

    pub fn with_executor(
        base_dir: PathBuf,
        home_dir: PathBuf,
        env: HashMap<String, String>,
        get_server_url: GetServerUrlFn,
        get_token: GetTokenFn,
        executor: Arc<dyn AgentExecutor>,
    ) -> Self {
        Self {
            base_dir,
            home_dir,
            env,
            get_server_url,
            get_token,
            executor,
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn non_empty_env(&self, key: &str) -> Option<&str> {
        self.env
            .get(key)
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    async fn file_exists(path: &Path) -> bool {
        tokio::fs::metadata(path).await.is_ok_and(|m| m.is_file())
    }

    async fn probe_provider(&self, def: &ProviderDef) -> AgentProviderStatus {
        let Some(exe) = self.executor.resolve_executable(def.binaries).await else {
            return AgentProviderStatus {
                id: def.id,
                name: def.name.to_string(),
                installed: false,
                executable_path: None,
                version: None,
                authenticated: false,
                account_label: None,
                auth_method: None,
                login_command: def.login_command.to_string(),
                detail: Some(format!("{} CLI not found on PATH.", def.name)),
            };
        };

        let ver_res = self
            .executor
            .run_command(&exe, &["--version"], Duration::from_secs(4))
            .await;
        let version = if ver_res.exit_code == 0 {
            ver_res
                .stdout
                .trim()
                .lines()
                .next()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        } else {
            None
        };

        match def.id {
            AgentProviderKind::Claude => {
                let auth_res = self
                    .executor
                    .run_command(&exe, &["auth", "status", "--json"], Duration::from_secs(5))
                    .await;
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&auth_res.stdout) {
                    if parsed.get("loggedIn").and_then(|v| v.as_bool()) == Some(true) {
                        return AgentProviderStatus {
                            id: def.id,
                            name: def.name.to_string(),
                            installed: true,
                            executable_path: Some(exe),
                            version,
                            authenticated: true,
                            account_label: parsed
                                .get("email")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                            auth_method: parsed
                                .get("authMethod")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                            login_command: def.login_command.to_string(),
                            detail: parsed
                                .get("subscriptionType")
                                .and_then(|v| v.as_str())
                                .map(|s| format!("Plan: {s}")),
                        };
                    }
                }
                if self.non_empty_env("ANTHROPIC_API_KEY").is_some() {
                    return AgentProviderStatus {
                        id: def.id,
                        name: def.name.to_string(),
                        installed: true,
                        executable_path: Some(exe),
                        version,
                        authenticated: true,
                        account_label: None,
                        auth_method: Some("apiKey".to_string()),
                        login_command: def.login_command.to_string(),
                        detail: Some("Authenticated via ANTHROPIC_API_KEY".to_string()),
                    };
                }
                AgentProviderStatus {
                    id: def.id,
                    name: def.name.to_string(),
                    installed: true,
                    executable_path: Some(exe),
                    version,
                    authenticated: false,
                    account_label: None,
                    auth_method: None,
                    login_command: def.login_command.to_string(),
                    detail: Some("Not signed in.".to_string()),
                }
            }
            AgentProviderKind::Codex => {
                let status_res = self
                    .executor
                    .run_command(&exe, &["login", "status"], Duration::from_secs(5))
                    .await;
                let output = format!("{}\n{}", status_res.stdout, status_res.stderr);
                let trimmed = output.trim();
                if status_res.exit_code == 0 && !trimmed.to_ascii_lowercase().contains("not logged in") {
                    return AgentProviderStatus {
                        id: def.id,
                        name: def.name.to_string(),
                        installed: true,
                        executable_path: Some(exe),
                        version,
                        authenticated: true,
                        account_label: None,
                        auth_method: Some("chatgpt".to_string()),
                        login_command: def.login_command.to_string(),
                        detail: trimmed.lines().next().map(|s| s.trim().to_string()),
                    };
                }
                let has_auth_file = Self::file_exists(&self.home_dir.join(".codex").join("auth.json")).await;
                let has_api_key = self.non_empty_env("OPENAI_API_KEY").is_some();
                if has_auth_file || has_api_key {
                    return AgentProviderStatus {
                        id: def.id,
                        name: def.name.to_string(),
                        installed: true,
                        executable_path: Some(exe),
                        version,
                        authenticated: true,
                        account_label: None,
                        auth_method: Some(if has_api_key { "apiKey" } else { "oauth" }.to_string()),
                        login_command: def.login_command.to_string(),
                        detail: None,
                    };
                }
                AgentProviderStatus {
                    id: def.id,
                    name: def.name.to_string(),
                    installed: true,
                    executable_path: Some(exe),
                    version,
                    authenticated: false,
                    account_label: None,
                    auth_method: None,
                    login_command: def.login_command.to_string(),
                    detail: Some("Not signed in.".to_string()),
                }
            }
            AgentProviderKind::Opencode => {
                let has_auth = Self::file_exists(
                    &self
                        .home_dir
                        .join(".local")
                        .join("share")
                        .join("opencode")
                        .join("auth.json"),
                )
                .await
                    || self.non_empty_env("OPENCODE_API_KEY").is_some();
                AgentProviderStatus {
                    id: def.id,
                    name: def.name.to_string(),
                    installed: true,
                    executable_path: Some(exe),
                    version,
                    authenticated: has_auth,
                    account_label: None,
                    auth_method: None,
                    login_command: def.login_command.to_string(),
                    detail: if has_auth {
                        None
                    } else {
                        Some("Run `opencode auth login` or set an API key.".to_string())
                    },
                }
            }
            AgentProviderKind::Antigravity => {
                let probe = self.open_antigravity(&exe, Vec::new()).await;
                let authenticated = probe.is_ok();
                AgentProviderStatus {
                    id: def.id,
                    name: def.name.into(),
                    installed: true,
                    executable_path: Some(exe),
                    version,
                    authenticated,
                    account_label: None,
                    auth_method: authenticated.then(|| "Google".into()),
                    login_command: def.login_command.into(),
                    detail: probe.err(),
                }
            }
            AgentProviderKind::Gemini => {
                let has_auth = Self::file_exists(&self.home_dir.join(".gemini").join("oauth_creds.json"))
                    .await
                    || self.non_empty_env("GEMINI_API_KEY").is_some();
                AgentProviderStatus {
                    id: def.id,
                    name: def.name.to_string(),
                    installed: true,
                    executable_path: Some(exe),
                    version,
                    authenticated: has_auth,
                    account_label: None,
                    auth_method: None,
                    login_command: def.login_command.to_string(),
                    detail: if has_auth {
                        None
                    } else {
                        Some("Run `gemini` to sign in or set GEMINI_API_KEY.".to_string())
                    },
                }
            }
        }
    }

    pub async fn list_providers(&self) -> Vec<AgentProviderStatus> {
        futures_util::future::join_all(PROVIDERS.iter().map(|def| self.probe_provider(def))).await
    }

    pub async fn list_models(&self, provider: AgentProviderKind) -> Result<Vec<serde_json::Value>, String> {
        use serde_json::json;

        let def = PROVIDERS.iter().find(|def| def.id == provider).ok_or("Unknown harness.")?;
        let executable = self.executor.resolve_executable(def.binaries).await.ok_or("The harness is not installed.")?;
        if provider == AgentProviderKind::Antigravity {
            return Ok(self.open_antigravity(&executable, Vec::new()).await?.models());
        }
        let models = self.executor.discover_models(provider, &executable).await?;
        Ok(models.iter().filter_map(|model| {
            let id = if provider == AgentProviderKind::Claude { model["value"].as_str()? } else { model["model"].as_str()? };
            if model["hidden"] == true || model["deprecated"] == true {
                return None;
            }
            Some(json!({
                "id": id,
                "name": model["displayName"].as_str().unwrap_or(id),
                "description": model["description"].as_str().unwrap_or_default(),
            }))
        }).collect())
    }

    async fn open_antigravity(&self, executable: &str, servers: Vec<serde_json::Value>) -> Result<antigravity::Session, String> {
        antigravity::Session::open(
            executable,
            &self.env,
            &self.base_dir.join("antigravity-workspace"),
            servers,
        ).await
    }

    async fn prompt_antigravity(
        &self,
        request: &AgentPromptRequest,
        events: Option<&mpsc::Sender<AgentStreamEvent>>,
    ) -> Result<String, String> {
        use serde_json::json;

        let prompt = request.prompt.trim();
        if prompt.is_empty() {
            return Err("Prompt must not be empty.".into());
        }
        let executable = self.executor.resolve_executable(&["agy"]).await
            .ok_or("Antigravity CLI is not installed on this machine.")?;
        let token = (self.get_token)().await?;
        let server_url = (self.get_server_url)();
        let mut session = self.open_antigravity(&executable, vec![json!({
            "type": "http",
            "name": "mission-control",
            "url": mcp_url(server_url.trim_end_matches('/'), request.rig_id.as_deref()),
            "headers": [{ "name": "Authorization", "value": format!("Bearer {token}") }],
        })]).await?;
        let text = format!(
            "{}\n\n{}User request: {prompt}",
            observatory_prompt(request.rig_id.as_deref()),
            transcript(&request.history)
        );
        session.prompt(text, request.model.as_deref(), events).await
    }

    pub async fn start_login(&self, provider: AgentProviderKind) -> Result<AgentLoginSession, String> {
        static URL_RE: OnceLock<Regex> = OnceLock::new();
        let url_re = URL_RE.get_or_init(|| Regex::new(r#"https?://[^\s"'<>]+"#).unwrap());

        let def = PROVIDERS
            .iter()
            .find(|p| p.id == provider)
            .ok_or_else(|| format!("Unknown agent provider: {provider:?}"))?;
        let exe = self
            .executor
            .resolve_executable(def.binaries)
            .await
            .ok_or_else(|| format!("{} CLI is not installed on this machine.", def.name))?;
        if def.id == AgentProviderKind::Gemini {
            return Err("Gemini CLI signs in interactively in a terminal or via GEMINI_API_KEY.".into());
        }

        let id = Uuid::new_v4().to_string();
        let initial = AgentLoginSession {
            id: id.clone(),
            provider,
            state: AgentLoginSessionState::Pending,
            login_url: None,
            output: String::new(),
            started_at: Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            finished_at: None,
            error: None,
        };
        self.sessions.lock().await.insert(
            id.clone(),
            SessionEntry {
                session: initial.clone(),
                handle: None,
            },
        );

        let sessions_out = Arc::clone(&self.sessions);
        let id_out = id.clone();
        let on_output = Arc::new(move |chunk: String| {
            let sessions = Arc::clone(&sessions_out);
            let id = id_out.clone();
            tokio::spawn(async move {
                let mut guard = sessions.lock().await;
                let Some(entry) = guard.get_mut(&id) else {
                    return;
                };
                entry.session.output.push_str(&chunk);
                if entry.session.output.len() > 8192 {
                    let start = entry.session.output.len() - 8192;
                    entry.session.output = entry.session.output[start..].to_string();
                }
                if let Some(m) = url_re.find_iter(&entry.session.output).last() {
                    entry.session.login_url = Some(m.as_str().to_string());
                }
            });
        });

        let sessions_exit = Arc::clone(&self.sessions);
        let id_exit = id.clone();
        let on_exit = Arc::new(move |code: Option<i32>| {
            let sessions = Arc::clone(&sessions_exit);
            let id = id_exit.clone();
            tokio::spawn(async move {
                let mut guard = sessions.lock().await;
                let Some(entry) = guard.get_mut(&id) else {
                    return;
                };
                if entry.session.state != AgentLoginSessionState::Pending {
                    return;
                }
                let ok = code == Some(0);
                entry.session.state = if ok {
                    AgentLoginSessionState::Succeeded
                } else {
                    AgentLoginSessionState::Failed
                };
                entry.session.finished_at =
                    Some(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
                if !ok {
                    entry.session.error = Some(format!(
                        "Login exited with status {}.",
                        code.map(|c| c.to_string())
                            .unwrap_or_else(|| "unknown".into())
                    ));
                }
            });
        });

        let handle = self
            .executor
            .spawn_command(&exe, def.login_args, on_output, on_exit);
        if let Some(entry) = self.sessions.lock().await.get_mut(&id) {
            entry.handle = Some(handle);
        }
        Ok(initial)
    }

    pub async fn get_login_session(&self, id: &str) -> Option<AgentLoginSession> {
        self.sessions.lock().await.get(id).map(|e| e.session.clone())
    }

    pub async fn cancel_login(&self, id: &str) -> Option<AgentLoginSession> {
        let mut guard = self.sessions.lock().await;
        let entry = guard.get_mut(id)?;
        if entry.session.state == AgentLoginSessionState::Pending {
            if let Some(ref handle) = entry.handle {
                handle.kill();
            }
            entry.session.state = AgentLoginSessionState::Canceled;
            entry.session.finished_at =
                Some(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        }
        Some(entry.session.clone())
    }

    pub async fn logout(&self, provider: AgentProviderKind) -> (bool, Option<String>) {
        let Some(def) = PROVIDERS.iter().find(|p| p.id == provider) else {
            return (false, Some(format!("Unknown provider: {provider:?}")));
        };
        let Some(exe) = self.executor.resolve_executable(def.binaries).await else {
            return (false, Some(format!("{} CLI is not installed.", def.name)));
        };
        if provider == AgentProviderKind::Antigravity {
            let result = antigravity::Session::logout(&exe, &self.env, &self.base_dir.join("antigravity-workspace")).await;
            return (result.is_ok(), result.err());
        }
        let Some(logout_args) = def.logout_args else {
            return (
                false,
                Some(format!(
                    "{} logout is managed via its local auth files.",
                    def.name
                )),
            );
        };
        let res = self
            .executor
            .run_command(&exe, logout_args, Duration::from_secs(8))
            .await;
        if res.exit_code == 0 {
            (true, None)
        } else {
            let detail = if !res.stderr.trim().is_empty() {
                res.stderr.trim().to_string()
            } else if !res.stdout.trim().is_empty() {
                res.stdout.trim().to_string()
            } else {
                "Logout failed".to_string()
            };
            (false, Some(detail))
        }
    }

    /// Writes the MCP config (Claude) and builds the CLI invocation for one turn.
    async fn prepare_prompt(
        &self,
        request: &AgentPromptRequest,
        stream: bool,
    ) -> Result<PromptInvocation, String> {
        let prompt_text = request.prompt.trim();
        if prompt_text.is_empty() {
            return Err("Prompt must not be empty.".into());
        }
        let model = request.model.as_deref().map(str::trim).filter(|model| !model.is_empty());
        if model.is_some_and(|model| {
            model.len() > 200 || model.starts_with('-') ||
                !model.bytes().all(|c| c.is_ascii_alphanumeric() || b"._:/@+-[]".contains(&c))
        }) {
            return Err("Enter a valid model ID for the selected harness.".into());
        }
        let def = PROVIDERS
            .iter()
            .find(|p| p.id == request.provider)
            .ok_or_else(|| format!("Unknown provider: {:?}", request.provider))?;
        let exe = self
            .executor
            .resolve_executable(def.binaries)
            .await
            .ok_or_else(|| format!("{} CLI is not installed on this machine.", def.name))?;

        let system_prompt = observatory_prompt(request.rig_id.as_deref());

        if def.id != AgentProviderKind::Claude {
            let combined = format!(
                "{system_prompt}\n\n{}User request: {prompt_text}",
                transcript(&request.history)
            );
            let mut args = match def.id {
                AgentProviderKind::Codex => {
                    let workspace = self.base_dir.join("codex-workspace");
                    tokio::fs::create_dir_all(&workspace).await
                        .map_err(|err| format!("Could not create the Codex workspace: {err}"))?;
                    vec![
                        "exec".into(),
                        "--skip-git-repo-check".into(),
                        "--cd".into(),
                        workspace.to_string_lossy().into_owned(),
                    ]
                }
                AgentProviderKind::Opencode => vec!["run".into()],
                _ => Vec::new(),
            };
            if let Some(model) = model {
                args.extend(["--model".into(), model.into()]);
            }
            if def.id == AgentProviderKind::Gemini {
                args.push("-p".into());
            }
            args.push(combined);
            return Ok(PromptInvocation {
                provider: def.id,
                provider_name: def.name,
                exe,
                args,
                mcp_file: None,
            });
        }

        let token = (self.get_token)().await?;
        let server_url = (self.get_server_url)().trim_end_matches('/').to_string();
        let mcp_file = self.base_dir.join(format!(".mcp-{}.json", Uuid::new_v4()));
        tokio::fs::create_dir_all(&self.base_dir)
            .await
            .map_err(|e| e.to_string())?;
        let mcp_payload = serde_json::json!({
            "mcpServers": {
                "mission-control": {
                    "type": "http",
                    "url": mcp_url(&server_url, request.rig_id.as_deref()),
                    "headers": { "Authorization": format!("Bearer {token}") }
                }
            }
        });
        let mcp_json = serde_json::to_string_pretty(&mcp_payload).map_err(|e| e.to_string())?;
        tokio::fs::write(&mcp_file, mcp_json)
            .await
            .map_err(|e| e.to_string())?;

        let mut args: Vec<String> = vec!["-p".into(), prompt_text.into(), "--output-format".into()];
        if stream {
            // Partial messages carry text deltas and tool starts as they happen.
            args.extend(["stream-json", "--verbose", "--include-partial-messages"].map(String::from));
        } else {
            args.push("json".into());
        }
        args.extend(
            [
                "--mcp-config".to_string(),
                mcp_file.to_string_lossy().to_string(),
                "--strict-mcp-config".into(),
                "--allowedTools".into(),
                "mcp__mission-control__*".into(),
                "--system-prompt".into(),
                system_prompt,
            ],
        );
        if let Some(id) = request
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            args.extend(["--resume".to_string(), id.to_string()]);
        }
        if let Some(model) = model {
            args.extend(["--model".into(), model.into()]);
        }
        Ok(PromptInvocation {
            provider: def.id,
            provider_name: def.name,
            exe,
            args,
            mcp_file: Some(mcp_file),
        })
    }

    pub async fn prompt(&self, request: AgentPromptRequest) -> Result<AgentPromptResponse, String> {
        let started = Instant::now();
        if request.provider == AgentProviderKind::Antigravity {
            let reply = tokio::time::timeout(PROMPT_TIMEOUT, self.prompt_antigravity(&request, None))
                .await.map_err(|_| "Antigravity took too long and was stopped.")??;
            return Ok(AgentPromptResponse {
                provider: request.provider,
                reply,
                duration_ms: started.elapsed().as_millis() as u64,
                session_id: None,
            });
        }
        let inv = self.prepare_prompt(&request, false).await?;
        let arg_refs: Vec<&str> = inv.args.iter().map(String::as_str).collect();
        let result = self
            .executor
            .run_command(&inv.exe, &arg_refs, PROMPT_TIMEOUT)
            .await;
        if let Some(file) = &inv.mcp_file {
            let _ = tokio::fs::remove_file(file).await;
        }
        if result.exit_code != 0 {
            return Err(failure_detail(&result.stderr, &result.stdout, inv.provider_name));
        }
        let mut reply = result.stdout.trim().to_string();
        let mut session_id = None;
        if inv.provider == AgentProviderKind::Claude {
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&reply) {
                session_id = parsed
                    .get("session_id")
                    .and_then(|v| v.as_str())
                    .map(str::to_string);
                if let Some(r) = parsed.get("result").and_then(|v| v.as_str()) {
                    reply = r.to_string();
                }
            }
        }
        Ok(AgentPromptResponse {
            provider: inv.provider,
            reply,
            duration_ms: started.elapsed().as_millis() as u64,
            session_id,
        })
    }

    /// Runs one turn and reports text, tool use, and the final reply as they happen. Dropping the
    /// receiver (the client went away) stops the CLI.
    pub async fn prompt_stream(
        self: &Arc<Self>,
        request: AgentPromptRequest,
    ) -> Result<mpsc::Receiver<AgentStreamEvent>, String> {
        let started = Instant::now();
        if request.provider == AgentProviderKind::Antigravity {
            let service = Arc::clone(self);
            let (tx, rx) = mpsc::channel(64);
            tokio::spawn(async move {
                let outcome = tokio::select! {
                    _ = tx.closed() => return,
                    result = tokio::time::timeout(PROMPT_TIMEOUT, service.prompt_antigravity(&request, Some(&tx))) => result,
                };
                let event = match outcome {
                    Ok(Ok(reply)) => AgentStreamEvent::Done {
                        reply,
                        session_id: None,
                        duration_ms: started.elapsed().as_millis() as u64,
                    },
                    Ok(Err(message)) => AgentStreamEvent::Error { message },
                    Err(_) => AgentStreamEvent::Error { message: "Antigravity took too long and was stopped.".into() },
                };
                let _ = tx.send(event).await;
            });
            return Ok(rx);
        }
        let inv = self.prepare_prompt(&request, true).await?;
        let (raw_tx, mut raw_rx) = mpsc::unbounded_channel::<RawOutput>();
        let (out_tx, err_tx, exit_tx) = (raw_tx.clone(), raw_tx.clone(), raw_tx);
        let arg_refs: Vec<&str> = inv.args.iter().map(String::as_str).collect();
        let handle = self.executor.spawn_streaming(
            &inv.exe,
            &arg_refs,
            Arc::new(move |line| {
                let _ = out_tx.send(RawOutput::Line(line));
            }),
            Arc::new(move |chunk| {
                let _ = err_tx.send(RawOutput::Stderr(chunk));
            }),
            Arc::new(move |code| {
                let _ = exit_tx.send(RawOutput::Exit(code));
            }),
        );

        let (tx, rx) = mpsc::channel(64);
        tokio::spawn(async move {
            let mut parser = StreamParser::new(inv.provider == AgentProviderKind::Claude);
            let deadline = tokio::time::sleep(PROMPT_TIMEOUT);
            tokio::pin!(deadline);
            loop {
                tokio::select! {
                    _ = &mut deadline => {
                        handle.kill();
                        let _ = tx.send(AgentStreamEvent::Error { message: "The agent took too long and was stopped.".into() }).await;
                        break;
                    }
                    _ = tx.closed() => {
                        handle.kill();
                        break;
                    }
                    raw = raw_rx.recv() => match raw {
                        Some(RawOutput::Line(line)) => {
                            let mut gone = false;
                            for event in parser.line(&line) {
                                if tx.send(event).await.is_err() {
                                    gone = true;
                                    break;
                                }
                            }
                            if gone {
                                handle.kill();
                                break;
                            }
                        }
                        Some(RawOutput::Stderr(chunk)) => parser.stderr(&chunk),
                        Some(RawOutput::Exit(code)) => {
                            let event = parser.finish(code, inv.provider_name, started.elapsed());
                            let _ = tx.send(event).await;
                            break;
                        }
                        None => {
                            let event = parser.finish(None, inv.provider_name, started.elapsed());
                            let _ = tx.send(event).await;
                            break;
                        }
                    }
                }
            }
            if let Some(file) = &inv.mcp_file {
                let _ = tokio::fs::remove_file(file).await;
            }
        });
        Ok(rx)
    }

    pub async fn dispose(&self) {
        let mut guard = self.sessions.lock().await;
        for entry in guard.values_mut() {
            if entry.session.state == AgentLoginSessionState::Pending {
                if let Some(ref handle) = entry.handle {
                    handle.kill();
                }
                entry.session.state = AgentLoginSessionState::Canceled;
                entry.session.finished_at =
                    Some(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            }
        }
    }
}

#[cfg(test)]
mod transcript_tests {
    use super::*;

    #[test]
    fn keeps_the_latest_turns_in_order() {
        let turn = |role, text: &str| AgentChatTurn { role, text: text.to_string() };
        let history = vec![
            turn(AgentChatRole::User, &"x".repeat(TRANSCRIPT_MAX_CHARS)),
            turn(AgentChatRole::User, "Frame M42"),
            turn(AgentChatRole::Assistant, "Here is the framing."),
        ];
        assert_eq!(
            transcript(&history),
            "Conversation so far:\nUser: Frame M42\nAssistant: Here is the framing.\n\n"
        );
        assert_eq!(transcript(&[]), "");
    }
}

#[cfg(test)]
mod stream_parser_tests {
    use super::*;

    #[test]
    fn claude_errors_and_plain_text_providers() {
        let mut claude = StreamParser::new(true);
        assert!(claude.line("not json").is_empty());
        claude.line(r#"{"type":"result","is_error":true,"result":"Usage limit reached"}"#);
        assert_eq!(
            claude.finish(Some(1), "Claude Code", Duration::ZERO),
            AgentStreamEvent::Error { message: "Usage limit reached".into() }
        );

        let mut codex = StreamParser::new(false);
        assert_eq!(
            codex.line("M42 is up."),
            vec![AgentStreamEvent::Text { text: "M42 is up.\n".into() }]
        );
        assert!(matches!(
            codex.finish(Some(0), "OpenAI Codex", Duration::ZERO),
            AgentStreamEvent::Done { ref reply, session_id: None, .. } if reply == "M42 is up."
        ));

        let mut failed = StreamParser::new(false);
        failed.stderr("not logged in");
        assert_eq!(
            failed.finish(Some(2), "OpenAI Codex", Duration::ZERO),
            AgentStreamEvent::Error { message: "not logged in".into() }
        );
    }
}
