use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;

use clap::{Args, Parser, Subcommand};
use tokio::sync::RwLock;

use mission_control_node::agents::{AgentService, GetServerUrlFn, GetTokenFn};
use mission_control_node::config::{
    config_file_path, default_node_dir, load_node_config, rotate_node_token, NodeServerConfig,
};
use mission_control_node::discovery::{
    build_connect_urls, discover_local_observatories, format_rig_summary, ConnectUrls,
    DiscoverLocalOptions,
};
use mission_control_node::server::{start_node_http_server, ServerOptions};
use mission_control_node::service::RigService;
use mission_control_node::types::{ObservatoryDiscoveryReport, RigConfig};
use mission_control_node::EMBEDDED_WEB_ASSETS;

#[derive(Parser, Debug)]
#[command(
    name = "mission-control-node",
    version,
    about = "Standalone Mission Control observatory control node",
    args_conflicts_with_subcommands = true
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,

    #[command(flatten)]
    serve: ServeArgs,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Start the HTTP, WebSocket, and MCP server (default)
    Serve(ServeArgs),
    /// Discover local servers and save configuration
    Setup(SetupArgs),
    /// Scan local NINA, ASCOM Alpaca, and INDI servers without saving
    Discover(DiscoverArgs),
    /// Print one-click #token= connect URLs for this node
    Pair(PairArgs),
    /// Print or rotate the node bearer token
    Token(TokenArgs),
    /// Query status from a running node server
    Status(StatusArgs),
    /// Inspect local AI agent CLIs
    Agents(BaseDirArgs),
    /// Download and install the latest release in place of this executable
    Update(UpdateArgs),
}

#[derive(Args, Debug, Clone)]
struct UpdateArgs {
    /// Only report whether a newer release exists
    #[arg(long)]
    check: bool,
    /// GitHub token, needed while the repository is private
    #[arg(long, env = "GH_TOKEN", hide_env_values = true)]
    token: Option<String>,
    #[arg(long, env = "MISSION_CONTROL_UPDATE_REPO", default_value = mission_control_node::update::DEFAULT_REPO)]
    repo: String,
}

#[derive(Args, Debug, Clone)]
struct BaseDirArgs {
    #[arg(long, env = "MISSION_CONTROL_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct ServeArgs {
    #[arg(long, env = "MISSION_CONTROL_PORT", default_value_t = 3790)]
    port: u16,
    #[arg(long, env = "MISSION_CONTROL_HOST", default_value = "0.0.0.0")]
    host: String,
    #[arg(long, env = "MISSION_CONTROL_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
    #[arg(long, env = "MISSION_CONTROL_WEB_DIR", value_name = "DIR")]
    web_dir: Option<PathBuf>,
    #[arg(long)]
    no_auto_detect: bool,
    #[arg(long)]
    open: bool,
}

#[derive(Args, Debug, Clone)]
struct SetupArgs {
    #[arg(long)]
    force: bool,
    #[arg(long)]
    json: bool,
    #[arg(long, env = "MISSION_CONTROL_PORT", default_value_t = 3790)]
    port: u16,
    #[arg(long, env = "MISSION_CONTROL_HOST", default_value = "0.0.0.0")]
    host: String,
    #[arg(long, env = "MISSION_CONTROL_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct DiscoverArgs {
    #[arg(long)]
    json: bool,
    #[arg(long, env = "MISSION_CONTROL_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct PairArgs {
    #[arg(long, env = "MISSION_CONTROL_PORT", default_value_t = 3790)]
    port: u16,
    #[arg(long, env = "MISSION_CONTROL_HOST", default_value = "0.0.0.0")]
    host: String,
    #[arg(long)]
    open: bool,
    #[arg(long, env = "MISSION_CONTROL_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct TokenArgs {
    #[arg(long)]
    rotate: bool,
    #[arg(long, env = "MISSION_CONTROL_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct StatusArgs {
    #[arg(long)]
    url: Option<String>,
    #[arg(long, env = "MISSION_CONTROL_PORT", default_value_t = 3790)]
    port: u16,
    #[arg(long, env = "MISSION_CONTROL_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

fn open_url_in_browser(url: &str) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("cmd.exe")
            .args(["/c", "start", "", url])
            .creation_flags(0x08000000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open")
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

async fn read_existing_rigs_read_only(base_dir: &std::path::Path) -> Vec<RigConfig> {
    let path = config_file_path(base_dir);
    let Ok(raw) = tokio::fs::read_to_string(path).await else {
        return Vec::new();
    };
    let Ok(parsed) = serde_json::from_str::<NodeServerConfig>(&raw) else {
        return Vec::new();
    };
    parsed.observatory.rigs
}

fn print_discovery_human(report: &ObservatoryDiscoveryReport) {
    println!("Local observatory discovery:");
    if !report.nina.executables.is_empty() {
        println!(
            "  NINA executable(s): {}",
            report.nina.executables.join(", ")
        );
        println!(
            "  NINA Advanced API plugin: {}",
            if report.nina.plugin_installed {
                "detected"
            } else {
                "not detected"
            }
        );
        if !report.nina.profiles.is_empty() {
            let formatted: Vec<String> = report
                .nina
                .profiles
                .iter()
                .map(|p| format!("{} ({})", p.name, p.id))
                .collect();
            println!("  NINA profiles: {}", formatted.join(", "));
        }
    }
    if report.rigs.is_empty() {
        println!("  Discovered rigs: none");
    } else {
        println!("  Discovered rigs:");
        for item in &report.rigs {
            let configured_tag = if item.already_configured {
                " [already configured]"
            } else {
                ""
            };
            println!(
                "    - {} ({}, {:?}){} : {}",
                item.rig.name(),
                item.rig.provider().to_string().to_ascii_uppercase(),
                item.status,
                configured_tag,
                item.detail
            );
        }
    }
    for warning in &report.warnings {
        println!("  Warning: {warning}");
    }
}

fn print_connect_urls(urls: &ConnectUrls, token: &str) {
    println!("One-click Web App URL: {}", urls.local_url);
    for remote in &urls.remote_urls {
        println!("{} Connect URL:   {}", remote.label, remote.url);
    }
    println!("Bearer token:          {token}");
}

async fn resolve_default_web_dir() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("web"));
            candidates.push(parent.join("..").join("web"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("web"));
        candidates.push(cwd.join("apps").join("app").join("dist"));
    }
    for candidate in candidates {
        if tokio::fs::metadata(candidate.join("index.html"))
            .await
            .is_ok_and(|m| m.is_file())
        {
            return Some(candidate);
        }
    }
    None
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = sigterm.recv() => {}
            }
            return;
        }
        let _ = tokio::signal::ctrl_c().await;
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

async fn run_serve(args: ServeArgs) -> Result<(), String> {
    let base_dir = args.base_dir.unwrap_or_else(default_node_dir);
    let explicit_web_dir = args.web_dir.map(|p| {
        if p.is_absolute() {
            p
        } else {
            std::env::current_dir().map(|cwd| cwd.join(&p)).unwrap_or(p)
        }
    });
    let web_dir = if explicit_web_dir.is_some() {
        explicit_web_dir
    } else if !EMBEDDED_WEB_ASSETS.is_empty() {
        None
    } else {
        resolve_default_web_dir().await
    };

    let mut config = load_node_config(&base_dir).await?;
    let rig = Arc::new(RigService::new(base_dir.clone(), None));
    let mut first_boot_warnings = Vec::new();
    let mut first_boot_added = Vec::new();

    if config.observatory.rigs.is_empty() && !args.no_auto_detect {
        if let Ok(auto) = rig.auto_setup(false).await {
            first_boot_added = auto.added;
            first_boot_warnings = auto.discovery.warnings;
            if let Ok(updated) = rig.get_config().await {
                config = updated;
            }
        }
    }

    let initial_url = format!(
        "http://127.0.0.1:{}",
        if args.port == 0 { 3790 } else { args.port }
    );
    let shared_url = Arc::new(RwLock::new(initial_url));
    let url_for_agents = Arc::clone(&shared_url);
    let get_server_url: GetServerUrlFn = Arc::new(move || {
        url_for_agents
            .try_read()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "http://127.0.0.1:3790".to_string())
    });

    let rig_for_tokens = Arc::clone(&rig);
    let get_token: GetTokenFn = Arc::new(move || {
        let rig = Arc::clone(&rig_for_tokens);
        Box::pin(async move { rig.get_config().await.map(|c| c.token) })
    });

    let agents = Arc::new(AgentService::new(base_dir.clone(), get_server_url, get_token));
    let mut started = start_node_http_server(ServerOptions {
        rig: Arc::clone(&rig),
        agents: Some(Arc::clone(&agents)),
        port: args.port,
        host: args.host.clone(),
        web_dir: web_dir.clone(),
    })
    .await?;

    *shared_url.write().await = started.url.clone();
    let urls = build_connect_urls(started.port, &args.host, &config.token);

    println!(
        "Mission Control Node listening on {} (dir: {})",
        started.url,
        base_dir.display()
    );
    if let Some(ref dir) = web_dir {
        println!("Serving web app from:  {}", dir.display());
    } else if !EMBEDDED_WEB_ASSETS.is_empty() {
        println!("Serving web app from:  embedded binary");
    }
    print_connect_urls(&urls, &config.token);

    if !first_boot_added.is_empty() {
        let joined: Vec<String> = first_boot_added.iter().map(format_rig_summary).collect();
        println!("Auto-configured rigs:  {}", joined.join("; "));
    } else if !config.observatory.rigs.is_empty() {
        let joined: Vec<String> = config
            .observatory
            .rigs
            .iter()
            .map(format_rig_summary)
            .collect();
        println!("Configured rigs:       {}", joined.join("; "));
    } else {
        println!(
            "Configured rigs:       none (open Web UI -> Providers or run 'mission-control-node setup')"
        );
    }
    for warning in &first_boot_warnings {
        println!("Warning: {warning}");
    }
    if args.open {
        open_url_in_browser(&urls.local_url);
    }

    wait_for_shutdown_signal().await;
    agents.dispose().await;
    started.close().await;
    rig.dispose().await;
    Ok(())
}

async fn run_cli() -> Result<(), String> {
    let cli = Cli::parse();
    let cmd = cli.command.unwrap_or(Commands::Serve(cli.serve));

    match cmd {
        Commands::Serve(args) => run_serve(args).await,
        Commands::Update(args) => {
            use mission_control_node::update::{run_update, UpdateOutcome};
            let token = args
                .token
                .or_else(|| std::env::var("GITHUB_TOKEN").ok())
                .filter(|t| !t.trim().is_empty());
            match run_update(&args.repo, token.as_deref(), args.check).await? {
                UpdateOutcome::UpToDate { version } => {
                    println!("Mission Control Node {version} is up to date.");
                }
                UpdateOutcome::Available { current, latest } => {
                    println!("Update available: {current} -> {latest}. Run `mission-control-node update` to install it.");
                }
                UpdateOutcome::Updated { from, to, path } => {
                    println!("Updated {from} -> {to} at {}.", path.display());
                    println!("Restart the node (or sign out and back in on Windows) to run the new version.");
                }
            }
            Ok(())
        }
        Commands::Discover(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_node_dir);
            let existing_rigs = read_existing_rigs_read_only(&base_dir).await;
            let report = discover_local_observatories(DiscoverLocalOptions {
                existing_rigs,
                ..Default::default()
            })
            .await;
            if args.json {
                let text = serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?;
                println!("{text}");
            } else {
                print_discovery_human(&report);
            }
            Ok(())
        }
        Commands::Setup(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_node_dir);
            let rig = RigService::new(base_dir, None);
            let res = rig.auto_setup(args.force).await;
            let cfg_res = rig.get_config().await;
            rig.dispose().await;

            let result = res?;
            let config = cfg_res?;
            let urls = build_connect_urls(args.port, &args.host, &config.token);
            if args.json {
                let mut val = serde_json::to_value(&result).map_err(|e| e.to_string())?;
                if let Some(obj) = val.as_object_mut() {
                    obj.insert(
                        "urls".to_string(),
                        serde_json::to_value(&urls).map_err(|e| e.to_string())?,
                    );
                }
                let text = serde_json::to_string_pretty(&val).map_err(|e| e.to_string())?;
                println!("{text}");
                return Ok(());
            }

            print_discovery_human(&result.discovery);
            println!();
            if !result.added.is_empty() {
                println!("Added {} rig(s):", result.added.len());
                for added_rig in &result.added {
                    println!("  + {}", format_rig_summary(added_rig));
                }
            } else {
                let joined: Vec<String> = result
                    .observatory
                    .rigs
                    .iter()
                    .map(format_rig_summary)
                    .collect();
                println!(
                    "Configured rigs ({}): {}",
                    result.observatory.rigs.len(),
                    if joined.is_empty() {
                        "none".to_string()
                    } else {
                        joined.join("; ")
                    }
                );
            }
            println!();
            print_connect_urls(&urls, &config.token);
            Ok(())
        }
        Commands::Pair(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_node_dir);
            let config = load_node_config(&base_dir).await?;
            let urls = build_connect_urls(args.port, &args.host, &config.token);
            print_connect_urls(&urls, &config.token);
            if args.open {
                open_url_in_browser(&urls.local_url);
            }
            Ok(())
        }
        Commands::Token(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_node_dir);
            let config = if args.rotate {
                rotate_node_token(&base_dir).await?
            } else {
                load_node_config(&base_dir).await?
            };
            println!("{}", config.token);
            Ok(())
        }
        Commands::Agents(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_node_dir);
            let url_fn: GetServerUrlFn = Arc::new(|| "http://127.0.0.1:3790".to_string());
            let dir_clone = base_dir.clone();
            let token_fn: GetTokenFn = Arc::new(move || {
                let dir = dir_clone.clone();
                Box::pin(async move { load_node_config(&dir).await.map(|c| c.token) })
            });
            let agents = AgentService::new(base_dir, url_fn, token_fn);
            let providers = agents.list_providers().await;
            let text = serde_json::to_string_pretty(&providers).map_err(|e| e.to_string())?;
            println!("{text}");
            agents.dispose().await;
            Ok(())
        }
        Commands::Status(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_node_dir);
            let config = load_node_config(&base_dir).await?;
            let url = args
                .url
                .unwrap_or_else(|| format!("http://127.0.0.1:{}", args.port))
                .trim_end_matches('/')
                .to_string();
            let client = reqwest::Client::new();
            let resp = client
                .get(format!("{url}/api/observatory/status"))
                .header(reqwest::header::AUTHORIZATION, format!("Bearer {}", config.token))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let status = resp.status();
            let text = resp.text().await.map_err(|e| e.to_string())?;
            if !status.is_success() {
                return Err(format!("HTTP {}: {text}", status.as_u16()));
            }
            println!("{text}");
            Ok(())
        }
    }
}

#[tokio::main]
async fn main() {
    if let Err(err) = run_cli().await {
        eprintln!("{err}");
        std::process::exit(1);
    }
}
