use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;

use clap::{Args, Parser, Subcommand};

use mission_control_node::discovery::{build_connect_urls, ConnectUrls};
use mission_control_server::agents::{AgentService, GetServerUrlFn, GetTokenFn};
use mission_control_server::config::{default_server_dir, load_server_config, rotate_server_token};
use mission_control_server::fleet::Fleet;
use mission_control_server::server::{start_server, ServerOptions};
use mission_control_server::EMBEDDED_WEB_ASSETS;

const DEFAULT_PORT: u16 = 3780;

#[derive(Parser, Debug)]
#[command(
    name = "mission-control-server",
    version,
    about = "Mission Control server: pairs your rig PCs and devices, and runs the AI agents that operate them",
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
    /// Start the server (default)
    Serve(ServeArgs),
    /// Print the links that pair a phone, browser or desktop app with this server
    Pair(PairArgs),
    /// Pair a rig PC from its node link (`mission-control-node pair` prints it)
    AddNode(AddNodeArgs),
    /// Print or rotate the token clients pair with
    Token(TokenArgs),
    /// List the AI agent CLIs on this machine and whether they're signed in
    Agents(DirArgs),
    /// Download and install the latest release in place of this executable
    Update(UpdateArgs),
}

#[derive(Args, Debug, Clone)]
struct DirArgs {
    #[arg(long, env = "MISSION_CONTROL_SERVER_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct ServeArgs {
    #[arg(long, env = "MISSION_CONTROL_SERVER_PORT", default_value_t = DEFAULT_PORT)]
    port: u16,
    #[arg(long, env = "MISSION_CONTROL_SERVER_HOST", default_value = "0.0.0.0")]
    host: String,
    #[arg(long, env = "MISSION_CONTROL_SERVER_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
    /// Serve the web app from this folder instead of the copy built into the binary
    #[arg(long, env = "MISSION_CONTROL_WEB_DIR", value_name = "DIR")]
    web_dir: Option<PathBuf>,
    /// Open the web app in the browser once the server is up
    #[arg(long)]
    open: bool,
}

#[derive(Args, Debug, Clone)]
struct PairArgs {
    #[arg(long, env = "MISSION_CONTROL_SERVER_PORT", default_value_t = DEFAULT_PORT)]
    port: u16,
    #[arg(long, env = "MISSION_CONTROL_SERVER_HOST", default_value = "0.0.0.0")]
    host: String,
    #[arg(long)]
    open: bool,
    #[arg(long, env = "MISSION_CONTROL_SERVER_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct AddNodeArgs {
    /// The node's pairing link (`http://rig-pc:3790/#token=…`) or URL
    link: String,
    /// The node's token, when `link` is a bare URL
    #[arg(long)]
    token: Option<String>,
    #[arg(long, env = "MISSION_CONTROL_SERVER_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct TokenArgs {
    #[arg(long)]
    rotate: bool,
    #[arg(long, env = "MISSION_CONTROL_SERVER_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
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

fn open_url_in_browser(url: &str) {
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("cmd.exe");
        cmd.args(["/c", "start", "", url]).creation_flags(0x08000000);
        cmd
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut cmd = std::process::Command::new("open");
        cmd.arg(url);
        cmd
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut cmd = std::process::Command::new("xdg-open");
        cmd.arg(url);
        cmd
    };
    let _ = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

fn print_client_links(urls: &ConnectUrls, token: &str) {
    println!("Open Mission Control (or paste a link into the app) to connect:");
    println!("  This machine:  {}", urls.local_url);
    for remote in &urls.remote_urls {
        println!("  {}:  {}", remote.label, remote.url);
    }
    println!("Client token:    {token}");
}

async fn resolve_default_web_dir() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("web"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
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
    }
    let _ = tokio::signal::ctrl_c().await;
}

fn agent_service(
    base_dir: PathBuf,
    fleet: &Arc<Fleet>,
    url: Arc<std::sync::RwLock<String>>,
) -> AgentService {
    let get_server_url: GetServerUrlFn =
        Arc::new(move || url.read().map(|u| u.clone()).unwrap_or_default());
    let fleet = Arc::clone(fleet);
    let get_token: GetTokenFn = Arc::new(move || {
        let fleet = Arc::clone(&fleet);
        Box::pin(async move { Ok(fleet.token().await) })
    });
    AgentService::new(base_dir, get_server_url, get_token)
}

async fn run_serve(args: ServeArgs) -> Result<(), String> {
    let base_dir = args.base_dir.unwrap_or_else(default_server_dir);
    let web_dir = match args.web_dir {
        Some(dir) => Some(std::path::absolute(&dir).unwrap_or(dir)),
        None if !EMBEDDED_WEB_ASSETS.is_empty() => None,
        None => resolve_default_web_dir().await,
    };
    let config = load_server_config(&base_dir).await?;
    let token = config.token.clone();
    let node_count = config.nodes.len();
    let fleet = Arc::new(Fleet::new(base_dir.clone(), config));

    // Agents reach the fleet MCP at the address the server ends up bound to.
    let own_url = Arc::new(std::sync::RwLock::new(String::new()));
    let agents = Arc::new(agent_service(base_dir.join("agents"), &fleet, Arc::clone(&own_url)));
    let mut started = start_server(ServerOptions {
        fleet: Arc::clone(&fleet),
        agents: Some(Arc::clone(&agents)),
        port: args.port,
        host: args.host.clone(),
        web_dir: web_dir.clone(),
    })
    .await?;
    if let Ok(mut url) = own_url.write() {
        url.clone_from(&started.url);
    }

    let urls = build_connect_urls(started.port, &args.host, &token);
    println!(
        "Mission Control server listening on {} (dir: {})",
        started.url,
        base_dir.display()
    );
    match (&web_dir, EMBEDDED_WEB_ASSETS.is_empty()) {
        (Some(dir), _) => println!("Serving web app from: {}", dir.display()),
        (None, false) => println!("Serving web app from: embedded binary"),
        (None, true) => println!("No web app found; clients can still connect from the mobile or desktop app."),
    }
    print_client_links(&urls, &token);
    println!(
        "Rig PCs paired:  {node_count} (pair more from the app under Rigs, or with `mission-control-server add-node <link>`)"
    );
    if args.open {
        open_url_in_browser(&urls.local_url);
    }

    // Check in with every rig PC even when no app is open, so each node's tray shows it is paired.
    let heartbeat = tokio::spawn({
        let fleet = Arc::clone(&fleet);
        async move {
            loop {
                fleet.list().await;
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            }
        }
    });

    wait_for_shutdown_signal().await;
    heartbeat.abort();
    agents.dispose().await;
    started.close().await;
    Ok(())
}

async fn run_cli() -> Result<(), String> {
    let cli = Cli::parse();
    match cli.command.unwrap_or(Commands::Serve(cli.serve)) {
        Commands::Serve(args) => run_serve(args).await,
        Commands::Pair(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_server_dir);
            let config = load_server_config(&base_dir).await?;
            let urls = build_connect_urls(args.port, &args.host, &config.token);
            print_client_links(&urls, &config.token);
            if args.open {
                open_url_in_browser(&urls.local_url);
            }
            Ok(())
        }
        Commands::AddNode(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_server_dir);
            let config = load_server_config(&base_dir).await?;
            let fleet = Fleet::new(base_dir, config);
            let node = fleet.pair(&args.link, args.token.as_deref()).await?;
            let rigs: Vec<String> = node.rigs.iter().map(|r| r.name.clone()).collect();
            println!(
                "Paired {} as {} ({}). Restart a running server to pick it up.",
                node.url,
                node.id,
                if rigs.is_empty() { "no rigs yet".to_string() } else { rigs.join(", ") }
            );
            Ok(())
        }
        Commands::Token(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_server_dir);
            let config = if args.rotate {
                rotate_server_token(&base_dir).await?
            } else {
                load_server_config(&base_dir).await?
            };
            println!("{}", config.token);
            Ok(())
        }
        Commands::Agents(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_server_dir);
            let config = load_server_config(&base_dir).await?;
            let fleet = Arc::new(Fleet::new(base_dir.clone(), config));
            let url = Arc::new(std::sync::RwLock::new(format!("http://127.0.0.1:{DEFAULT_PORT}")));
            let agents = agent_service(base_dir.join("agents"), &fleet, url);
            let providers = agents.list_providers().await;
            println!("{}", serde_json::to_string_pretty(&providers).map_err(|e| e.to_string())?);
            agents.dispose().await;
            Ok(())
        }
        Commands::Update(args) => {
            use mission_control_node::update::{run_update, UpdateOutcome};
            let token = args
                .token
                .or_else(|| std::env::var("GITHUB_TOKEN").ok())
                .filter(|t| !t.trim().is_empty());
            match run_update("mission-control-server", &args.repo, token.as_deref(), args.check).await? {
                UpdateOutcome::UpToDate { version } => {
                    println!("Mission Control server {version} is up to date.");
                }
                UpdateOutcome::Available { current, latest } => {
                    println!("Update available: {current} -> {latest}. Run `mission-control-server update` to install it.");
                }
                UpdateOutcome::Updated { from, to, path } => {
                    println!("Updated {from} -> {to} at {}. Restart the server to run it.", path.display());
                }
            }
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
