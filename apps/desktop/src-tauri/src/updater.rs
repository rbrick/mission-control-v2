//! Keeps the desktop app on the latest release: checks GitHub every few hours, downloads a signed
//! update in the background, and asks before restarting into it.

use std::time::Duration;

use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::UpdaterExt;

const FIRST_CHECK: Duration = Duration::from_secs(30);
const INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// Starts the background checks. Debug builds (`tauri dev`) never update themselves, and
/// `DISCOVERY_AUTO_UPDATE=0` turns it off.
pub fn spawn(app: AppHandle) {
    if cfg!(debug_assertions) || discovery_node::update::auto_update_disabled_by_env() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_CHECK).await;
        loop {
            if let Err(err) = check_once(&app).await {
                eprintln!("Update check failed: {err}");
            }
            tokio::time::sleep(INTERVAL).await;
        }
    });
}

async fn check_once(app: &AppHandle) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let Some(update) = app.updater()?.check().await? else {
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
