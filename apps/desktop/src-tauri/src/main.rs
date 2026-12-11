// No console window behind the app on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use discovery_node::discovery::build_connect_urls;
use discovery_server::config::{default_server_dir, load_server_config};
use discovery_server::host::{
    host, verify_running_server_identity, HostOptions, HostedServer, DEFAULT_PORT,
};
use serde::{Deserialize, Serialize};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, State, Url};
use tauri_runtime::ResizeDirection;

mod updater;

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
                let nanos = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                let temp_path = dir.join(format!(
                    ".connection.{}.{}.tmp",
                    std::process::id(),
                    nanos
                ));
                let mut opts = std::fs::OpenOptions::new();
                opts.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    opts.mode(0o600);
                }
                let wrote = opts.open(&temp_path).and_then(|mut file| {
                    file.write_all(json.as_bytes())?;
                    file.flush()
                });
                if wrote.is_ok() {
                    let _ = std::fs::rename(&temp_path, &self.settings_path);
                } else {
                    let _ = std::fs::remove_file(&temp_path);
                }
            }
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

/// Release builds embed the web app in the server; dev builds serve the last `pnpm run build:web`.
fn web_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("DISCOVERY_WEB_DIR") {
        return Some(PathBuf::from(dir));
    }
    (discovery_server::EMBEDDED_WEB_ASSETS.is_empty() && cfg!(debug_assertions))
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
                // Verify via HMAC challenge-response that a local process holding the port owns our server token.
                Err(err) => match load_server_config(&base_dir).await {
                    Ok(config) if verify_running_server_identity(DEFAULT_PORT, &config.token).await => {
                        Ok(build_connect_urls(DEFAULT_PORT, "127.0.0.1", &config.token).local_url)
                    }
                    _ => Err(format!(
                        "Couldn't start Discovery on port {DEFAULT_PORT}: {err}"
                    )),
                },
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct WindowControlsLayout {
    left: Vec<&'static str>,
    right: Vec<&'static str>,
}

fn default_window_controls() -> WindowControlsLayout {
    if cfg!(target_os = "macos") {
        WindowControlsLayout {
            left: vec!["close", "minimize", "maximize"],
            right: vec![],
        }
    } else {
        WindowControlsLayout {
            left: vec![],
            right: vec!["minimize", "maximize", "close"],
        }
    }
}

#[cfg(any(target_os = "linux", test))]
fn parse_gtk_button_layout(raw: &str) -> Option<WindowControlsLayout> {
    let trimmed = raw.trim().trim_matches('\'').trim_matches('"');
    let (left_raw, right_raw) = trimmed.split_once(':')?;
    let parse_side = |side: &str| -> Vec<&'static str> {
        side.split(',')
            .filter_map(|token| match token.trim() {
                "close" => Some("close"),
                "minimize" => Some("minimize"),
                "maximize" => Some("maximize"),
                _ => None,
            })
            .collect()
    };
    let left = parse_side(left_raw);
    let right = parse_side(right_raw);
    if left.is_empty() && right.is_empty() {
        return None;
    }
    Some(WindowControlsLayout { left, right })
}

#[cfg(any(target_os = "linux", test))]
fn parse_kwinrc_button_layout(contents: &str) -> Option<WindowControlsLayout> {
    let mut in_section = false;
    let mut left_raw: Option<&str> = None;
    let mut right_raw: Option<&str> = None;
    for line in contents.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
            continue;
        }
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_section = trimmed == "[org.kde.kdecoration2]";
            continue;
        }
        if !in_section {
            continue;
        }
        if let Some((key, value)) = trimmed.split_once('=') {
            match key.trim() {
                "ButtonsOnLeft" => left_raw = Some(value.trim()),
                "ButtonsOnRight" => right_raw = Some(value.trim()),
                _ => {}
            }
        }
    }
    if left_raw.is_none() && right_raw.is_none() {
        return None;
    }
    let parse_kde = |codes: &str| -> Vec<&'static str> {
        codes
            .chars()
            .filter_map(|ch| match ch {
                'X' => Some("close"),
                'I' => Some("minimize"),
                'A' => Some("maximize"),
                _ => None,
            })
            .collect()
    };
    let left = left_raw.map(parse_kde).unwrap_or_default();
    let right = match right_raw {
        Some(raw) => parse_kde(raw),
        // KWin defaults ButtonsOnRight to "HIAX" when omitted; drop any already moved to the left.
        None => ["minimize", "maximize", "close"]
            .into_iter()
            .filter(|btn| !left.contains(btn))
            .collect::<Vec<&'static str>>(),
    };
    if left.is_empty() && right.is_empty() {
        return None;
    }
    Some(WindowControlsLayout { left, right })
}

#[cfg(any(target_os = "linux", test))]
fn parse_gtk_settings_ini(contents: &str) -> Option<WindowControlsLayout> {
    for line in contents.lines() {
        let trimmed = line.trim();
        if let Some((key, value)) = trimmed.split_once('=') {
            if key.trim() == "gtk-decoration-layout" {
                return parse_gtk_button_layout(value);
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn detect_window_controls() -> WindowControlsLayout {
    let config_dir = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")));

    let is_kde = std::env::var("XDG_CURRENT_DESKTOP")
        .map(|d| d.to_ascii_lowercase().contains("kde"))
        .unwrap_or(false);

    if let Some(dir) = &config_dir {
        if is_kde {
            if let Ok(raw) = std::fs::read_to_string(dir.join("kwinrc")) {
                if let Some(layout) = parse_kwinrc_button_layout(&raw) {
                    return layout;
                }
            }
        }
        for rel in ["gtk-4.0/settings.ini", "gtk-3.0/settings.ini"] {
            if let Ok(raw) = std::fs::read_to_string(dir.join(rel)) {
                if let Some(layout) = parse_gtk_settings_ini(&raw) {
                    return layout;
                }
            }
        }
        if !is_kde {
            if let Ok(raw) = std::fs::read_to_string(dir.join("kwinrc")) {
                if let Some(layout) = parse_kwinrc_button_layout(&raw) {
                    return layout;
                }
            }
        }
    }

    if let Ok(output) = std::process::Command::new("gsettings")
        .args(["get", "org.gnome.desktop.wm.preferences", "button-layout"])
        .output()
    {
        if output.status.success() {
            if let Ok(raw) = String::from_utf8(output.stdout) {
                if let Some(layout) = parse_gtk_button_layout(&raw) {
                    return layout;
                }
            }
        }
    }

    default_window_controls()
}

#[cfg(not(target_os = "linux"))]
fn detect_window_controls() -> WindowControlsLayout {
    default_window_controls()
}

fn window_chrome() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    let controls_json =
        serde_json::to_string(&detect_window_controls()).unwrap_or_else(|_| r#"{"left":[],"right":["minimize","maximize","close"]}"#.to_string());
    tauri::plugin::Builder::new("window-chrome")
        .js_init_script(
            include_str!("window-chrome.js")
                .replace("__TELESCOPE_MARK__", include_str!("../../titlebar-mark.svg").trim())
                .replace("__WINDOW_CONTROLS__", &controls_json),
        )
        .on_navigation(|webview, url| {
            // The desktop can open a remote server. Keep its IPC permissions unchanged
            // and intercept only these fixed window actions, without loading the URL.
            if url.scheme() != "https" || url.host_str() != Some("discovery-window.invalid") {
                return true;
            }
            let window = webview.window();
            let _ = match url.path() {
                "/drag" => window.start_dragging(),
                "/minimize" => window.minimize(),
                "/maximize" if window.is_maximized().unwrap_or(false) => window.unmaximize(),
                "/maximize" => window.maximize(),
                "/close" => window.close(),
                "/quit" => {
                    webview.app_handle().exit(0);
                    Ok(())
                }
                "/connection" => webview.navigate(launcher_url()),
                "/reload" => webview.eval("location.reload()"),
                "/updates/auto-on" | "/updates/auto-off" => {
                    if let Some(settings) = webview.try_state::<updater::UpdateSettings>() {
                        settings.set_auto_update(url.path() == "/updates/auto-on");
                    }
                    updater::publish_state(webview);
                    Ok(())
                }
                "/updates/check" => {
                    updater::check_now(webview.app_handle().clone());
                    Ok(())
                }
                "/devtools" => {
                    if webview.is_devtools_open() {
                        webview.close_devtools();
                    } else {
                        webview.open_devtools();
                    }
                    Ok(())
                }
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
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                updater::publish_state(webview);
            }
        })
        .build()
}

fn main() {
    // WebView2 can hang the window while initializing its hardware video decoder.
    // Set this before creating the first WebView, including the launcher.
    #[cfg(target_os = "windows")]
    {
        let mut arguments =
            std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
        arguments.push(" --disable-accelerated-video-decode");
        std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", arguments);
    }

    // WebKitGTK's DMABUF renderer and GStreamer hardware H.264 decoders frequently deadlock
    // or silently drop frames on Linux when <video> (MSE/GStreamer) activates. Allow explicit override.
    #[cfg(target_os = "linux")]
    {
        for (key, value) in [
            ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
            ("WEBKIT_GST_DMABUF_SINK_DISABLED", "1"),
            (
                "GST_PLUGIN_FEATURE_RANK",
                "vaapidecodebin:NONE,vaapih264dec:NONE,vah264dec:NONE,nvh264dec:NONE,nvcudah264dec:NONE,nvh264sldec:NONE,v4l2h264dec:NONE,v4l2slh264dec:NONE,avdec_h264:MAX,openh264dec:PRIMARY",
            ),
        ] {
            if std::env::var_os(key).is_none() {
                std::env::set_var(key, value);
            }
        }
    }

    tauri::Builder::default()
        .enable_macos_default_menu(false)
        .plugin(window_chrome())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            app.manage(updater::UpdateSettings::load(config_dir.join("updates.json")));
            updater::spawn(app.handle().clone());
            let settings_path = config_dir.join("connection.json");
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
        .expect("failed to start Discovery")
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_kde_kwinrc_left_buttons() {
        let ini = "[org.kde.kdecoration2]\nButtonsOnLeft=XIA\nButtonsOnRight=\n";
        assert_eq!(
            parse_kwinrc_button_layout(ini),
            Some(WindowControlsLayout {
                left: vec!["close", "minimize", "maximize"],
                right: vec![],
            })
        );
    }

    #[test]
    fn parses_kde_kwinrc_with_omitted_right() {
        let ini = "[org.kde.kdecoration2]\nButtonsOnLeft=XIA\n";
        assert_eq!(
            parse_kwinrc_button_layout(ini),
            Some(WindowControlsLayout {
                left: vec!["close", "minimize", "maximize"],
                right: vec![],
            })
        );
    }

    #[test]
    fn parses_gtk_and_gsettings_layouts() {
        assert_eq!(
            parse_gtk_button_layout("'close,minimize,maximize:'"),
            Some(WindowControlsLayout {
                left: vec!["close", "minimize", "maximize"],
                right: vec![],
            })
        );
        assert_eq!(
            parse_gtk_settings_ini("[Settings]\ngtk-decoration-layout=close:minimize,maximize\n"),
            Some(WindowControlsLayout {
                left: vec!["close"],
                right: vec!["minimize", "maximize"],
            })
        );
    }
}
