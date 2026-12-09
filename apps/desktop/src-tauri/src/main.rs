// No console window behind the app on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use mission_control_node::discovery::build_connect_urls;
use mission_control_server::config::{default_server_dir, load_server_config};
use mission_control_server::host::{host, HostOptions, HostedServer, DEFAULT_PORT};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, RunEvent, State, Url};
use tauri_runtime::ResizeDirection;

/// What the app opens: the server it hosts itself, or one elsewhere.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
enum Connection {
    #[default]
    Unset,
    Host,
    Remote { link: String },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Link {
    label: String,
    url: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LauncherState {
    connection: Connection,
    starting: bool,
    error: Option<String>,
    /// While hosting: the links other devices (phones, other computers) open to connect.
    links: Vec<Link>,
    app_url: Option<String>,
}

struct Desktop {
    settings_path: PathBuf,
    connection: Mutex<Connection>,
    starting: Mutex<bool>,
    error: Mutex<Option<String>>,
    links: Mutex<Vec<Link>>,
    app_url: Mutex<Option<String>>,
    hosted: tokio::sync::Mutex<Option<HostedServer>>,
}

impl Desktop {
    fn save(&self, connection: Connection) {
        if let Ok(json) = serde_json::to_string_pretty(&connection) {
            if let Some(dir) = self.settings_path.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(&self.settings_path, json);
        }
        *self.connection.lock().unwrap() = connection;
    }
}

fn launcher_url() -> Url {
    let origin = if cfg!(windows) { "http://tauri.localhost/" } else { "tauri://localhost/" };
    Url::parse(origin).expect("launcher url")
}

fn navigate(app: &AppHandle, url: &str) -> Result<(), String> {
    let url = Url::parse(url).map_err(|e| format!("That isn't a link: {e}"))?;
    let window = app.get_webview_window("main").ok_or("The window is gone.")?;
    window.navigate(url).map_err(|e| e.to_string())
}

/// Whether a Mission Control server already answers on this port (e.g. one installed as a service).
fn server_already_running(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(800)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut body = String::new();
    let _ = stream.read_to_string(&mut body);
    body.contains("\"role\":\"server\"")
}

/// Release builds embed the web app in the server; dev builds serve the last `pnpm run build:web`.
fn web_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("MISSION_CONTROL_WEB_DIR") {
        return Some(PathBuf::from(dir));
    }
    (mission_control_server::EMBEDDED_WEB_ASSETS.is_empty() && cfg!(debug_assertions))
        .then(|| PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../app/dist")))
}

async fn start_hosting(app: AppHandle) {
    let desktop = app.state::<Desktop>();
    let mut hosted = desktop.hosted.lock().await;
    let result = match hosted.as_ref() {
        Some(server) => Ok(server.links.local_url.clone()),
        None => {
            *desktop.starting.lock().unwrap() = true;
            *desktop.error.lock().unwrap() = None;
            let base_dir = default_server_dir();
            let started = host(HostOptions {
                port: DEFAULT_PORT,
                host: "0.0.0.0".to_string(),
                base_dir: base_dir.clone(),
                web_dir: web_dir(),
            })
            .await;
            match started {
                Ok(server) => {
                    let url = server.links.local_url.clone();
                    *desktop.links.lock().unwrap() = server
                        .links
                        .remote_urls
                        .iter()
                        .map(|r| Link { label: r.label.clone(), url: r.url.clone() })
                        .collect();
                    *hosted = Some(server);
                    Ok(url)
                }
                // A server this computer already runs (as a service) is just as good.
                Err(_) if server_already_running(DEFAULT_PORT) => load_server_config(&base_dir)
                    .await
                    .map(|config| build_connect_urls(DEFAULT_PORT, "127.0.0.1", &config.token).local_url),
                Err(err) => Err(format!("Couldn't start Mission Control on port {DEFAULT_PORT}: {err}")),
            }
        }
    };
    *desktop.starting.lock().unwrap() = false;
    match result.and_then(|url| {
        *desktop.app_url.lock().unwrap() = Some(url.clone());
        navigate(&app, &url)
    }) {
        Ok(()) => {}
        Err(err) => *desktop.error.lock().unwrap() = Some(err),
    }
}

#[tauri::command]
fn launcher_state(desktop: State<'_, Desktop>) -> LauncherState {
    LauncherState {
        connection: desktop.connection.lock().unwrap().clone(),
        starting: *desktop.starting.lock().unwrap(),
        error: desktop.error.lock().unwrap().clone(),
        links: desktop.links.lock().unwrap().clone(),
        app_url: desktop.app_url.lock().unwrap().clone(),
    }
}

#[tauri::command]
async fn host_here(app: AppHandle) -> Result<(), String> {
    app.state::<Desktop>().save(Connection::Host);
    start_hosting(app).await;
    Ok(())
}

#[tauri::command]
async fn connect_to(app: AppHandle, link: String) -> Result<(), String> {
    let link = link.trim().to_string();
    let url = Url::parse(&link).map_err(|_| "Paste the whole link, starting with http:// or https://".to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Paste the whole link, starting with http:// or https://".into());
    }
    let desktop = app.state::<Desktop>();
    // Connecting elsewhere means this computer stops hosting.
    if let Some(server) = desktop.hosted.lock().await.take() {
        server.stop().await;
        desktop.links.lock().unwrap().clear();
    }
    desktop.save(Connection::Remote { link: link.clone() });
    *desktop.app_url.lock().unwrap() = Some(link.clone());
    navigate(&app, &link)
}

#[tauri::command]
fn open_app(app: AppHandle, desktop: State<'_, Desktop>) -> Result<(), String> {
    let url = desktop.app_url.lock().unwrap().clone().ok_or("Nothing to open yet.")?;
    navigate(&app, &url)
}

fn window_chrome() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("window-chrome")
        .js_init_script(include_str!("window-chrome.js").replace("__TELESCOPE_MARK__", include_str!("../../app-icon.svg").trim()))
        .on_navigation(|webview, url| {
            // The desktop can open a remote server. Keep its IPC permissions unchanged
            // and intercept only these fixed window actions, without loading the URL.
            if url.scheme() != "https" || url.host_str() != Some("mission-control-window.invalid") {
                return true;
            }
            let window = webview.window();
            let _ = match url.path() {
                "/drag" => window.start_dragging(),
                "/minimize" => window.minimize(),
                "/maximize" if window.is_maximized().unwrap_or(false) => window.unmaximize(),
                "/maximize" => window.maximize(),
                "/close" => window.close(),
                "/connection" => webview.navigate(launcher_url()),
                "/reload" => webview.eval("location.reload()"),
                "/resize-n" => window.start_resize_dragging(ResizeDirection::North),
                "/resize-ne" => window.start_resize_dragging(ResizeDirection::NorthEast),
                "/resize-e" => window.start_resize_dragging(ResizeDirection::East),
                "/resize-se" => window.start_resize_dragging(ResizeDirection::SouthEast),
                "/resize-s" => window.start_resize_dragging(ResizeDirection::South),
                "/resize-sw" => window.start_resize_dragging(ResizeDirection::SouthWest),
                "/resize-w" => window.start_resize_dragging(ResizeDirection::West),
                "/resize-nw" => window.start_resize_dragging(ResizeDirection::NorthWest),
                _ => Ok(()),
            };
            false
        })
        .build()
}

fn main() {
    tauri::Builder::default()
        .enable_macos_default_menu(false)
        .plugin(window_chrome())
        .setup(|app| {
            let settings_path = app.path().app_config_dir()?.join("connection.json");
            let connection: Connection = std::fs::read_to_string(&settings_path)
                .ok()
                .and_then(|raw| serde_json::from_str(&raw).ok())
                .unwrap_or_default();
            app.manage(Desktop {
                settings_path,
                connection: Mutex::new(connection.clone()),
                starting: Mutex::new(false),
                error: Mutex::new(None),
                links: Mutex::new(Vec::new()),
                app_url: Mutex::new(None),
                hosted: tokio::sync::Mutex::new(None),
            });
            let handle = app.handle().clone();
            match connection {
                Connection::Host => {
                    tauri::async_runtime::spawn(start_hosting(handle));
                }
                Connection::Remote { link } => {
                    *app.state::<Desktop>().app_url.lock().unwrap() = Some(link.clone());
                    let _ = navigate(&handle, &link);
                }
                Connection::Unset => {}
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![launcher_state, host_here, connect_to, open_app])
        .build(tauri::generate_context!())
        .expect("failed to start Mission Control")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                let desktop = app.state::<Desktop>();
                let hosted = tauri::async_runtime::block_on(desktop.hosted.lock()).take();
                if let Some(server) = hosted {
                    tauri::async_runtime::block_on(server.stop());
                }
            }
        });
}
