//! The node installs itself: double-clicking the downloaded exe copies it into
//! %LOCALAPPDATA%\Programs, starts it at sign-in, adds it to Start and to Installed apps,
//! starts the tray and opens the pairing page.

use std::io::{Read, Write};
use std::net::TcpStream;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use winreg::enums::{HKEY_CURRENT_USER, KEY_READ};
use winreg::RegKey;

use super::win;

pub const EXE_NAME: &str = "mission-control-node.exe";
const APP_NAME: &str = "Mission Control Node";
const LAUNCHER_NAME: &str = "mission-control-node.vbs";
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "MissionControlNode";
const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\MissionControlNode";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
pub const PID_FILE: &str = "node.pid";

/// Starts the exe with a hidden console, so neither sign-in nor the Start shortcut flashes a window.
const LAUNCHER_VBS: &str = "Set fso = CreateObject(\"Scripting.FileSystemObject\")\r\n\
Set shell = CreateObject(\"WScript.Shell\")\r\n\
exe = fso.BuildPath(fso.GetParentFolderName(WScript.ScriptFullName), \"mission-control-node.exe\")\r\n\
args = \"\"\r\n\
For Each arg In WScript.Arguments\r\n\
  args = args & \" \" & arg\r\n\
Next\r\n\
shell.Run Chr(34) & exe & Chr(34) & args, 0, False\r\n";

pub fn install_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("Programs")
        .join(APP_NAME)
}

fn installed_exe() -> PathBuf {
    install_dir().join(EXE_NAME)
}

fn launcher() -> PathBuf {
    install_dir().join(LAUNCHER_NAME)
}

fn shortcut() -> Option<PathBuf> {
    dirs::data_dir().map(|d| {
        d.join(r"Microsoft\Windows\Start Menu\Programs")
            .join(format!("{APP_NAME}.lnk"))
    })
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// True when this process is the installed copy (also when the MSI put it there).
pub fn is_installed_copy() -> bool {
    std::env::current_exe().is_ok_and(|exe| same_file(&exe, &installed_exe()))
}

fn wscript() -> String {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    format!(r"{root}\System32\wscript.exe")
}

pub fn autostart_enabled() -> bool {
    RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(RUN_KEY, KEY_READ)
        .and_then(|key| key.get_value::<String, _>(RUN_VALUE))
        .is_ok()
}

pub fn set_autostart(enabled: bool) -> std::io::Result<()> {
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(RUN_KEY)?;
    if enabled {
        let command = format!("\"{}\" //B //Nologo \"{}\" tray", wscript(), launcher().display());
        key.set_value(RUN_VALUE, &command)
    } else {
        match key.delete_value(RUN_VALUE) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => Err(err),
            _ => Ok(()),
        }
    }
}

fn register_uninstall(exe: &Path) -> std::io::Result<()> {
    let (key, _) = RegKey::predef(HKEY_CURRENT_USER).create_subkey(UNINSTALL_KEY)?;
    let size_kb = std::fs::metadata(exe).map(|m| (m.len() / 1024) as u32).unwrap_or(0);
    key.set_value("DisplayName", &APP_NAME)?;
    key.set_value("DisplayVersion", &env!("CARGO_PKG_VERSION"))?;
    key.set_value("Publisher", &"Mission Control")?;
    key.set_value("DisplayIcon", &exe.display().to_string())?;
    key.set_value("InstallLocation", &install_dir().display().to_string())?;
    key.set_value("UninstallString", &format!("\"{}\" uninstall", exe.display()))?;
    key.set_value("QuietUninstallString", &format!("\"{}\" uninstall --quiet", exe.display()))?;
    key.set_value("NoModify", &1u32)?;
    key.set_value("NoRepair", &1u32)?;
    key.set_value("EstimatedSize", &size_kb)
}

fn create_shortcut() {
    let Some(link) = shortcut() else { return };
    let script = "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:MC_LINK); \
        $s.TargetPath = $env:MC_TARGET; $s.Arguments = $env:MC_ARGS; \
        $s.IconLocation = $env:MC_ICON; $s.WorkingDirectory = $env:MC_DIR; \
        $s.Description = 'Pair this rig PC with Mission Control'; $s.Save()";
    let _ = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("MC_LINK", &link)
        .env("MC_TARGET", wscript())
        .env("MC_ARGS", format!("//B //Nologo \"{}\"", launcher().display()))
        .env("MC_ICON", format!("{},0", installed_exe().display()))
        .env("MC_DIR", install_dir())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

fn stop_running_tray(base_dir: &Path) {
    let pid_file = base_dir.join(PID_FILE);
    if let Some(pid) = std::fs::read_to_string(&pid_file)
        .ok()
        .and_then(|text| text.trim().parse::<u32>().ok())
    {
        if pid != std::process::id() {
            win::terminate_if_running(pid, EXE_NAME);
        }
    }
    let _ = std::fs::remove_file(pid_file);
}

/// Copies this exe into place (replacing a running copy) and registers it with Windows.
pub fn install(base_dir: &Path) -> Result<(), String> {
    let dir = install_dir();
    let target = installed_exe();
    std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
    if !is_installed_copy() {
        stop_running_tray(base_dir);
        let current = std::env::current_exe().map_err(|e| e.to_string())?;
        if target.exists() {
            // A running exe can be renamed but not overwritten.
            let old = target.with_extension("exe.old");
            let _ = std::fs::remove_file(&old);
            std::fs::rename(&target, &old)
                .map_err(|e| format!("Couldn't replace {}: {e}", target.display()))?;
        }
        std::fs::copy(&current, &target)
            .map_err(|e| format!("Couldn't copy to {}: {e}", target.display()))?;
    }
    std::fs::write(launcher(), LAUNCHER_VBS).map_err(|e| e.to_string())?;
    register_uninstall(&target).map_err(|e| format!("Couldn't register with Windows: {e}"))?;
    set_autostart(true).map_err(|e| format!("Couldn't turn on start at sign-in: {e}"))?;
    create_shortcut();
    Ok(())
}

/// A rig node already answers on this port.
pub fn node_running(port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(
        &([127, 0, 0, 1], port).into(),
        Duration::from_millis(500),
    ) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut body = String::new();
    let _ = stream.read_to_string(&mut body);
    body.contains("\"role\":\"node\"")
}

/// What a double-click does: install if needed, make sure the tray runs, show the pairing page.
pub fn launch(port: u16, base_dir: &Path, reinstall: bool) -> Result<(), String> {
    win::detach_console();
    if reinstall || !is_installed_copy() {
        install(base_dir)?;
    }
    if !node_running(port) {
        Command::new(installed_exe())
            .arg("tray")
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Couldn't start the node: {e}"))?;
        let deadline = Instant::now() + Duration::from_secs(20);
        while !node_running(port) {
            if Instant::now() > deadline {
                return Err(format!(
                    "The node didn't start. Its log is in {}.",
                    base_dir.join("node.log").display()
                ));
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    }
    win::open(format!("http://127.0.0.1:{port}/pair"));
    Ok(())
}

pub fn uninstall(base_dir: &Path, quiet: bool) -> Result<(), String> {
    win::detach_console();
    stop_running_tray(base_dir);
    set_autostart(false).map_err(|e| e.to_string())?;
    let _ = RegKey::predef(HKEY_CURRENT_USER).delete_subkey_all(UNINSTALL_KEY);
    if let Some(link) = shortcut() {
        let _ = std::fs::remove_file(link);
    }
    // This exe may be the one being removed, so a detached shell deletes the folder after we exit.
    let dir = install_dir();
    let _ = Command::new("cmd.exe")
        .raw_arg(format!(
            "/c ping -n 3 127.0.0.1 >nul & rmdir /s /q \"{}\"",
            dir.display()
        ))
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
    if !quiet {
        win::message_box(
            &format!(
                "Mission Control Node was removed.\n\nIts settings are still in {} in case you install it again.",
                base_dir.display()
            ),
            false,
        );
    }
    Ok(())
}
