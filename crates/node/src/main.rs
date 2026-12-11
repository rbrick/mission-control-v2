#[cfg(windows)]
mod desktop;

use std::io::IsTerminal;
use std::path::PathBuf;
use std::sync::Arc;

use clap::{Args, Parser, Subcommand};

use discovery_node::config::{
    config_file_path, default_node_dir, load_node_config, rotate_node_token, NodeServerConfig,
};
use discovery_node::discovery::{
    build_connect_urls, discover_local_observatories, format_rig_summary, ConnectUrls,
    DiscoverLocalOptions,
};
use discovery_node::server::{start_node_http_server, ServerOptions, StartedNodeServer};
use discovery_node::service::RigService;
use discovery_node::types::{ObservatoryDiscoveryReport, RigConfig};

#[derive(Parser, Debug)]
#[command(
    name = "discovery-node",
    version,
    about = "Discovery rig node: bridges this PC's observatory software to your Discovery server",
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
    /// Print the links that pair this rig PC with a Discovery server
    Pair(PairArgs),
    /// Print or rotate the node bearer token
    Token(TokenArgs),
    /// Run a throwaway node with a simulated rig, for trying the app without hardware
    Simulate(SimulateArgs),
    /// Query status from a running node server
    Status(StatusArgs),
    /// Download and install the latest release in place of this executable
    Update(UpdateArgs),
    /// Run the node with a notification-area icon (what Windows starts at sign-in)
    #[cfg(windows)]
    Tray(ServeArgs),
    /// Install for this Windows user: start at sign-in, Start menu, Installed apps
    #[cfg(windows)]
    Install,
    /// Remove the Windows install (settings in the node directory are kept)
    #[cfg(windows)]
    Uninstall {
        #[arg(long)]
        quiet: bool,
    },
}

#[derive(Args, Debug, Clone)]
struct UpdateArgs {
    /// Only report whether a newer release exists
    #[arg(long)]
    check: bool,
    /// GitHub token, needed while the repository is private
    #[arg(long, env = "GH_TOKEN", hide_env_values = true)]
    token: Option<String>,
    #[arg(long, env = "DISCOVERY_UPDATE_REPO", default_value = discovery_node::update::DEFAULT_REPO)]
    repo: String,
}

#[derive(Args, Debug, Clone)]
struct ServeArgs {
    #[arg(long, env = "DISCOVERY_PORT", default_value_t = 3790)]
    port: u16,
    #[arg(long, env = "DISCOVERY_HOST", default_value = "0.0.0.0")]
    host: String,
    #[arg(long, env = "DISCOVERY_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
    #[arg(long)]
    no_auto_detect: bool,
}

#[derive(Args, Debug, Clone)]
struct SetupArgs {
    #[arg(long)]
    force: bool,
    #[arg(long)]
    json: bool,
    #[arg(long, env = "DISCOVERY_PORT", default_value_t = 3790)]
    port: u16,
    #[arg(long, env = "DISCOVERY_HOST", default_value = "0.0.0.0")]
    host: String,
    #[arg(long, env = "DISCOVERY_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct DiscoverArgs {
    #[arg(long)]
    json: bool,
    #[arg(long, env = "DISCOVERY_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct PairArgs {
    #[arg(long, env = "DISCOVERY_PORT", default_value_t = 3790)]
    port: u16,
    #[arg(long, env = "DISCOVERY_HOST", default_value = "0.0.0.0")]
    host: String,
    #[arg(long, env = "DISCOVERY_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct TokenArgs {
    #[arg(long)]
    rotate: bool,
    #[arg(long, env = "DISCOVERY_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct StatusArgs {
    #[arg(long)]
    url: Option<String>,
    #[arg(long, env = "DISCOVERY_PORT", default_value_t = 3790)]
    port: u16,
    #[arg(long, env = "DISCOVERY_DIR", value_name = "DIR")]
    base_dir: Option<PathBuf>,
}

#[derive(Args, Debug, Clone)]
struct SimulateArgs {
    /// Port for the simulator node; differs from the real node's 3790 so both can run
    #[arg(long, default_value_t = 3791)]
    port: u16,
    #[arg(long, default_value = "0.0.0.0")]
    host: String,
    /// Settings folder for the simulator node, kept apart from the real node's
    #[arg(long, value_name = "DIR")]
    base_dir: Option<PathBuf>,
    /// Share of commands that go wrong on purpose, 0 to 100
    #[arg(long, default_value_t = 0, value_parser = clap::value_parser!(u8).range(0..=100))]
    fail_percent: u8,
}

/// Starts a node whose only rig is the in-memory simulator. Its settings live in their own
/// folder, so pairing, tokens and rigs never mix with the real node's, and it never updates
/// itself.
async fn run_simulate(args: SimulateArgs) -> Result<(), String> {
    let base_dir = args
        .base_dir
        .clone()
        .unwrap_or_else(|| default_node_dir().join("simulator"));
    let mut config = load_node_config(&base_dir).await?;
    let mut sim_rigs: Vec<RigConfig> = config
        .observatory
        .rigs
        .iter()
        .filter(|rig| matches!(rig, RigConfig::Simulator { .. }))
        .cloned()
        .collect();
    if sim_rigs.is_empty() {
        sim_rigs.push(RigConfig::Simulator {
            id: "simulator".to_string(),
            name: "Simulated Rig".to_string(),
            fail_percent: 0,
        });
    }
    for rig in &mut sim_rigs {
        if let RigConfig::Simulator { fail_percent, .. } = rig {
            *fail_percent = args.fail_percent;
        }
    }
    config.observatory.default_rig_id = Some(sim_rigs[0].id().to_string());
    config.observatory.rigs = sim_rigs;
    config.observatory.auto_update = false;
    discovery_node::config::save_node_config(&base_dir, config).await?;
    run_serve(ServeArgs {
        port: args.port,
        host: args.host,
        base_dir: Some(base_dir),
        no_auto_detect: true,
    })
    .await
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

fn strip_fragment(url: &str) -> &str {
    url.split('#').next().unwrap_or(url)
}

fn print_connect_urls(urls: &ConnectUrls, token: &str, show_secrets: bool) {
    println!("Pair this rig PC with your Discovery server (Rigs -> Pair rig PC) using one of:");
    if show_secrets {
        println!("  This machine:  {}", urls.local_url);
        for remote in &urls.remote_urls {
            println!("  {}:  {}", remote.label, remote.url);
        }
        println!("Bearer token:    {token}");
    } else {
        println!("  This machine:  {}", strip_fragment(&urls.local_url));
        for remote in &urls.remote_urls {
            println!("  {}:  {}", remote.label, strip_fragment(&remote.url));
        }
        println!("Bearer token:    [omitted from logs; run `discovery-node pair` in a terminal or open http://127.0.0.1:3790/pair locally]");
    }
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

/// Keeps this node on the latest release, unless turned off in settings or with
/// `DISCOVERY_AUTO_UPDATE=0`. Waits while any rig is running a sequence.
fn spawn_auto_update(rig: Arc<RigService>) {
    use discovery_node::update::{auto_update_disabled_by_env, auto_update_loop, UpdateGate, DEFAULT_REPO};
    if auto_update_disabled_by_env() {
        return;
    }
    let repo = std::env::var("DISCOVERY_UPDATE_REPO").unwrap_or_else(|_| DEFAULT_REPO.to_string());
    let token = std::env::var("GH_TOKEN").ok().filter(|t| !t.is_empty());
    tokio::spawn(async move {
        auto_update_loop("discovery-node", repo, token, || async {
            let Ok(config) = rig.get_config().await else {
                return UpdateGate::Busy;
            };
            if !config.observatory.auto_update {
                return UpdateGate::Disabled;
            }
            for configured in &config.observatory.rigs {
                let status = rig.status(Some(configured.id())).await;
                if status.sequence.is_some_and(|s| s.running) {
                    return UpdateGate::Busy;
                }
            }
            UpdateGate::Ready
        }).await;
        rig.dispose().await;
        discovery_node::update::restart_after_update();
    });
}

struct RunningNode {
    #[cfg_attr(not(windows), allow(dead_code))]
    base_dir: PathBuf,
    rig: Arc<RigService>,
    started: StartedNodeServer,
}

/// Starts the node and prints how to pair it (omitting credentials from log files).
async fn start_node(args: &ServeArgs, show_secrets: bool) -> Result<RunningNode, String> {
    if args.host == "0.0.0.0" || args.host == "::" {
        eprintln!(
            "Warning: binding plaintext HTTP on {} exposes rig traffic on the network; prefer 127.0.0.1 or put a TLS proxy in front.",
            args.host
        );
    }
    discovery_node::update::wait_if_restarted_after_update().await;
    let base_dir = args.base_dir.clone().unwrap_or_else(default_node_dir);
    let mut config = load_node_config(&base_dir).await?;
    let rig = Arc::new(RigService::new(base_dir.clone(), None));
    spawn_auto_update(Arc::clone(&rig));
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

    let started = start_node_http_server(ServerOptions {
        rig: Arc::clone(&rig),
        port: args.port,
        host: args.host.clone(),
    })
    .await?;

    let urls = build_connect_urls(started.port, &args.host, &config.token);

    println!(
        "Discovery rig node {} listening on {} (dir: {})",
        env!("CARGO_PKG_VERSION"),
        started.url,
        base_dir.display()
    );
    print_connect_urls(&urls, &config.token, show_secrets);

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
            "Configured rigs:       none (run 'discovery-node setup', or add them from the Discovery app)"
        );
    }
    for warning in &first_boot_warnings {
        println!("Warning: {warning}");
    }
    Ok(RunningNode { base_dir, rig, started })
}

async fn run_serve(args: ServeArgs) -> Result<(), String> {
    let show_secrets = std::io::stdout().is_terminal();
    let RunningNode { rig, mut started, .. } = start_node(&args, show_secrets).await?;
    wait_for_shutdown_signal().await;
    started.close().await;
    rig.dispose().await;
    Ok(())
}

/// Shows a message box without blocking the node.
#[cfg(windows)]
fn notify(text: String, is_error: bool) {
    std::thread::spawn(move || desktop::message_box(&text, is_error));
}

/// "Check for updates" in the tray: installs a newer release right away and restarts into it,
/// unless a rig is in the middle of a sequence.
#[cfg(windows)]
async fn check_for_updates_from_tray(rig: &RigService) {
    use discovery_node::update::{restart_after_update, run_update, UpdateOutcome, DEFAULT_REPO};
    let repo = std::env::var("DISCOVERY_UPDATE_REPO").unwrap_or_else(|_| DEFAULT_REPO.to_string());
    let token = std::env::var("GH_TOKEN").ok().filter(|t| !t.is_empty());
    let busy = match rig.get_config().await {
        Ok(config) => {
            let mut busy = false;
            for configured in &config.observatory.rigs {
                busy |= rig.status(Some(configured.id())).await.sequence.is_some_and(|s| s.running);
            }
            busy
        }
        Err(_) => false,
    };
    match run_update("discovery-node", &repo, token.as_deref(), busy).await {
        Ok(UpdateOutcome::UpToDate { version }) => notify(format!("Discovery Node is up to date (v{version})."), false),
        Ok(UpdateOutcome::Available { latest, .. }) => notify(
            format!("Discovery Node v{latest} is available. A rig is imaging, so try again once the sequence finishes."),
            false,
        ),
        Ok(UpdateOutcome::Updated { to, .. }) => {
            eprintln!("Tray update: installed discovery-node {to}; restarting.");
            rig.dispose().await;
            restart_after_update();
        }
        Err(err) => notify(format!("Couldn't check for updates: {err}"), true),
    }
}

#[cfg(windows)]
async fn run_tray(args: ServeArgs) -> Result<(), String> {
    use discovery_node::pairing::{pairing_snapshot, PairingState};
    use tokio::sync::mpsc::unbounded_channel;

    let base_dir = args.base_dir.clone().unwrap_or_else(default_node_dir);
    tokio::fs::create_dir_all(&base_dir).await.map_err(|e| e.to_string())?;
    let _ = desktop::redirect_output(&base_dir.join("node.log"));
    let RunningNode { base_dir, rig, mut started } = start_node(&args, false).await?;
    let pid_file = base_dir.join(desktop::PID_FILE);
    let _ = tokio::fs::write(&pid_file, std::process::id().to_string()).await;

    let pairing = PairingState {
        rig: Arc::clone(&rig),
        activity: Arc::clone(&started.activity),
        port: started.port,
        host: args.host.clone(),
    };
    let snapshot: desktop::SharedSnapshot = Default::default();
    let refresher = tokio::spawn({
        let snapshot = Arc::clone(&snapshot);
        async move {
            loop {
                if let Ok(next) = pairing_snapshot(&pairing).await {
                    *snapshot.lock().unwrap() = Some(next);
                }
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            }
        }
    });

    let auto_update = rig.get_config().await.map(|c| c.observatory.auto_update).unwrap_or(true);
    let (tx, mut commands) = unbounded_channel();
    desktop::spawn_tray(snapshot, started.port, base_dir.clone(), auto_update, tx);
    loop {
        tokio::select! {
            command = commands.recv() => match command {
                Some(desktop::TrayCommand::Rescan) => match rig.auto_setup(false).await {
                    Ok(result) if !result.added.is_empty() => {
                        let added: Vec<String> = result.added.iter().map(format_rig_summary).collect();
                        println!("Rescan added: {}", added.join("; "));
                    }
                    Ok(result) => println!("Rescan found no new rigs. {}", result.discovery.warnings.join(" ")),
                    Err(err) => println!("Rescan failed: {err}"),
                },
                Some(desktop::TrayCommand::SetAutoUpdate(on)) => {
                    if let Err(err) = rig.patch_observatory(serde_json::json!({ "autoUpdate": on })).await {
                        notify(format!("Couldn't change automatic updates: {err}"), true);
                    }
                }
                Some(desktop::TrayCommand::CheckForUpdates) => check_for_updates_from_tray(&rig).await,
                Some(desktop::TrayCommand::Quit) | None => break,
            },
            _ = wait_for_shutdown_signal() => break,
        }
    }
    refresher.abort();
    started.close().await;
    rig.dispose().await;
    let _ = tokio::fs::remove_file(pid_file).await;
    Ok(())
}

async fn run_cli() -> Result<(), String> {
    let cli = Cli::parse();
    let cmd = cli.command.unwrap_or(Commands::Serve(cli.serve.clone()));

    match cmd {
        Commands::Serve(args) => run_serve(args).await,
        Commands::Simulate(args) => run_simulate(args).await,
        #[cfg(windows)]
        Commands::Tray(args) => run_tray(args).await,
        #[cfg(windows)]
        Commands::Install => {
            let defaults = cli.serve;
            let base_dir = defaults.base_dir.unwrap_or_else(default_node_dir);
            desktop::launch(defaults.port, &base_dir, true)
        }
        #[cfg(windows)]
        Commands::Uninstall { quiet } => {
            let base_dir = cli.serve.base_dir.unwrap_or_else(default_node_dir);
            desktop::uninstall(&base_dir, quiet)
        }
        Commands::Update(args) => {
            use discovery_node::update::{run_update, UpdateOutcome};
            let token = args
                .token
                .or_else(|| std::env::var("GITHUB_TOKEN").ok())
                .filter(|t| !t.trim().is_empty());
            match run_update("discovery-node", &args.repo, token.as_deref(), args.check).await? {
                UpdateOutcome::UpToDate { version } => {
                    println!("Discovery Node {version} is up to date.");
                }
                UpdateOutcome::Available { current, latest } => {
                    println!("Update available: {current} -> {latest}. Run `discovery-node update` to install it.");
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
            print_connect_urls(&urls, &config.token, std::io::stdout().is_terminal());
            Ok(())
        }
        Commands::Pair(args) => {
            let base_dir = args.base_dir.unwrap_or_else(default_node_dir);
            let config = load_node_config(&base_dir).await?;
            let urls = build_connect_urls(args.port, &args.host, &config.token);
            print_connect_urls(&urls, &config.token, std::io::stdout().is_terminal());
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

/// On Windows a bare double-click installs the node and opens its pairing page.
#[cfg(windows)]
fn double_click() -> bool {
    if std::env::args_os().len() > 1 {
        return false;
    }
    let defaults = Cli::parse_from(["discovery-node"]).serve;
    let base_dir = defaults.base_dir.unwrap_or_else(default_node_dir);
    if let Err(err) = desktop::launch(defaults.port, &base_dir, false) {
        desktop::message_box(&err, true);
        std::process::exit(1);
    }
    true
}

fn main() {
    #[cfg(windows)]
    if double_click() {
        return;
    }
    let runtime = tokio::runtime::Runtime::new().expect("start tokio runtime");
    if let Err(err) = runtime.block_on(run_cli()) {
        eprintln!("{err}");
        #[cfg(windows)]
        if std::env::args_os().nth(1).is_some_and(|a| a == "install" || a == "uninstall") {
            desktop::message_box(&err, true);
        }
        std::process::exit(1);
    }
}
