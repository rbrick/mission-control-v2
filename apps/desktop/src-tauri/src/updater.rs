//! Keeps the desktop app on the latest release: checks GitHub every few hours, downloads a signed
//! update in the background, and asks before restarting into it. The page's Settings can turn the
//! automatic checks off or run one right away (see `window-chrome.js`).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime, Webview};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;

const FIRST_CHECK: Duration = Duration::from_secs(30);
const INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedSettings {
    auto_update: bool,
}

/// Whether the app updates itself, saved next to the connection settings.
pub struct UpdateSettings {
    path: PathBuf,
    auto_update: AtomicBool,
    checking: AtomicBool,
}

impl UpdateSettings {
    pub fn load(path: PathBuf) -> Self {
        let auto_update = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<SavedSettings>(&raw).ok())
            .map_or(true, |s| s.auto_update);
        Self { path, auto_update: AtomicBool::new(auto_update), checking: AtomicBool::new(false) }
    }

    pub fn auto_update(&self) -> bool {
        self.auto_update.load(Ordering::Relaxed)
    }

    pub fn set_auto_update(&self, on: bool) {
        self.auto_update.store(on, Ordering::Relaxed);
        if let Some(dir) = self.path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string_pretty(&SavedSettings { auto_update: on }) {
            let _ = std::fs::write(&self.path, json);
        }
    }
}

/// Whether this build can update itself at all: debug builds (`tauri dev`) never do, and
/// `DISCOVERY_AUTO_UPDATE=0` turns it off.
fn supported() -> bool {
    !cfg!(debug_assertions) && !discovery_node::update::auto_update_disabled_by_env()
}

/// Tells the page what it needs for the Settings "Updates" card.
pub fn publish_state<R: Runtime>(webview: &Webview<R>) {
    let app = webview.app_handle();
    // The page can finish loading before `setup` has stored the settings.
    let Some(settings) = app.try_state::<UpdateSettings>() else {
        return;
    };
    let auto_update = settings.auto_update();
    let state = serde_json::json!({
        "version": app.package_info().version.to_string(),
        "autoUpdate": auto_update,
        "canUpdate": supported(),
    });
    let _ = webview.eval(format!(
        "window.__discoveryDesktopState && window.__discoveryDesktopState({state})"
    ));
}

/// Starts the background checks.
pub fn spawn(app: AppHandle) {
    if !supported() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK).await;
        loop {
            if app.state::<UpdateSettings>().auto_update() {
                if let Err(err) = check_once(&app, false).await {
                    eprintln!("Update check failed: {err}");
                }
            }
            tokio::time::sleep(INTERVAL).await;
        }
    });
}

/// "Check for updates" in Settings: the same check, but it says so when there's nothing new.
pub fn check_now(app: AppHandle) {
    if !supported() {
        message(&app, "Development builds don't update themselves.");
        return;
    }
    tauri::async_runtime::spawn(async move {
        if let Err(err) = check_once(&app, true).await {
            message(&app, &format!("Couldn't check for updates: {err}"));
        }
    });
}

fn message(app: &AppHandle, text: &str) {
    app.dialog().message(text).title("Discovery updates").kind(MessageDialogKind::Info).show(|_| {});
}

async fn check_once(app: &AppHandle, manual: bool) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let settings = app.state::<UpdateSettings>();
    if settings.checking.swap(true, Ordering::AcqRel) {
        if manual {
            message(app, "Already checking for updates.");
        }
        return Ok(());
    }
    let result = check_and_install(app, manual).await;
    settings.checking.store(false, Ordering::Release);
    result
}

async fn check_and_install(app: &AppHandle, manual: bool) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let Some(update) = app.updater()?.check().await? else {
        if manual {
            let version = app.package_info().version.to_string();
            message(app, &format!("You're on the latest version (v{version})."));
        }
        return Ok(());
    };
    let version = update.version.clone();
    // The download is checked against the release's signature before it can be installed.
    let bytes = update.download(|_, _| {}, || {}).await?;

    let (answer_tx, answer_rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .message(format!(
            "Discovery {version} is ready to install. Restart now to update?\n\nIf this computer hosts Discovery, rigs and other devices reconnect on their own after the restart."
        ))
        .title("Update ready")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom("Restart now".into(), "Later".into()))
        .show(move |restart| {
            let _ = answer_tx.send(restart);
        });
    if answer_rx.await.unwrap_or(false) {
        update.install(bytes)?;
        app.restart();
    }
    Ok(())
}
