//! The notification-area icon. It runs its own Win32 message loop on a dedicated thread and
//! talks to the async node through a shared status snapshot and a command channel.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use discovery_node::pairing::PairingSnapshot;
use tokio::sync::mpsc::UnboundedSender;
use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, GetMessageW, SetTimer, TranslateMessage, MSG, WM_TIMER,
};

use super::install;
use super::win;

pub enum TrayCommand {
    Rescan,
    SetAutoUpdate(bool),
    CheckForUpdates,
    Quit,
}

pub type SharedSnapshot = Arc<Mutex<Option<PairingSnapshot>>>;

#[derive(Clone, Copy, PartialEq)]
enum Health {
    Starting,
    Waiting,
    Connected,
}

impl Health {
    fn of(snapshot: Option<&PairingSnapshot>) -> Self {
        match snapshot {
            None => Self::Starting,
            Some(s) if s.server.as_ref().is_some_and(|c| c.seconds_ago < 120) => Self::Connected,
            Some(_) => Self::Waiting,
        }
    }
}

/// A lens: a coloured ring (green when Discovery is in touch, amber otherwise) around a dark aperture.
fn icon(health: Health) -> Icon {
    const SIZE: u32 = 32;
    let ring = match health {
        Health::Connected => [34, 197, 94],
        Health::Waiting => [245, 158, 11],
        Health::Starting => [161, 161, 170],
    };
    let center = (SIZE as f32 - 1.0) / 2.0;
    let mut rgba = Vec::with_capacity((SIZE * SIZE * 4) as usize);
    for y in 0..SIZE {
        for x in 0..SIZE {
            let d = ((x as f32 - center).powi(2) + (y as f32 - center).powi(2)).sqrt();
            let coverage = |r: f32| (r - d + 0.5).clamp(0.0, 1.0);
            let outer = coverage(15.5);
            let inner = coverage(10.0);
            let glint = coverage(3.0);
            let mut color = ring.map(|c| c as f32);
            color = blend(color, [24.0, 24.0, 27.0], inner);
            color = blend(color, [250.0, 250.0, 250.0], glint);
            rgba.extend(color.map(|c| c as u8));
            rgba.push((outer * 255.0) as u8);
        }
    }
    Icon::from_rgba(rgba, SIZE, SIZE).expect("valid tray icon")
}

fn blend(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * t)
}

pub fn spawn_tray(
    snapshot: SharedSnapshot,
    port: u16,
    log_dir: PathBuf,
    auto_update: bool,
    commands: UnboundedSender<TrayCommand>,
) {
    std::thread::Builder::new()
        .name("tray".into())
        .spawn(move || run(snapshot, port, log_dir, auto_update, commands))
        .expect("start tray thread");
}

fn run(
    snapshot: SharedSnapshot,
    port: u16,
    log_dir: PathBuf,
    auto_update: bool,
    commands: UnboundedSender<TrayCommand>,
) {
    let status = MenuItem::new("Starting…", false, None);
    let server = MenuItem::new("Not paired yet", false, None);
    let open_pairing = MenuItem::new("Pair with Discovery…", true, None);
    let copy_link = MenuItem::new("Copy pairing link", true, None);
    let rescan = MenuItem::new("Rescan for rigs", true, None);
    let autostart = CheckMenuItem::new(
        "Start at sign-in",
        install::is_installed_copy(),
        install::autostart_enabled(),
        None,
    );
    let version = MenuItem::new(concat!("Discovery Node v", env!("CARGO_PKG_VERSION")), false, None);
    let auto_update = CheckMenuItem::new("Update automatically", true, auto_update, None);
    let check_updates = MenuItem::new("Check for updates", true, None);
    let logs = MenuItem::new("Open logs folder", true, None);
    let quit = MenuItem::new("Quit", true, None);
    let menu = Menu::new();
    let separator = || PredefinedMenuItem::separator();
    menu.append_items(&[
        &status,
        &server,
        &separator(),
        &open_pairing,
        &copy_link,
        &rescan,
        &separator(),
        &autostart,
        &logs,
        &separator(),
        &version,
        &auto_update,
        &check_updates,
        &separator(),
        &quit,
    ])
    .expect("build tray menu");

    let mut health = Health::Starting;
    let tray = match TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false)
        .with_tooltip("Discovery Node")
        .with_icon(icon(health))
        .build()
    {
        Ok(tray) => tray,
        Err(err) => {
            eprintln!("Couldn't create the tray icon: {err}");
            return;
        }
    };

    let pairing_page = format!("http://127.0.0.1:{port}/pair");
    let refresh = |health: &mut Health| {
        let current = snapshot.lock().unwrap().clone();
        if let Some(s) = &current {
            status.set_text(s.summary());
            server.set_text(s.server_summary());
            let _ = tray.set_tooltip(Some(format!("Discovery Node\n{}\n{}", s.summary(), s.server_summary())));
        }
        let next = Health::of(current.as_ref());
        if next != *health {
            *health = next;
            let _ = tray.set_icon(Some(icon(next)));
        }
    };
    refresh(&mut health);

    unsafe {
        SetTimer(std::ptr::null_mut(), 0, 2000, None);
    }
    let mut msg: MSG = unsafe { std::mem::zeroed() };
    loop {
        if unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } <= 0 {
            break;
        }
        unsafe {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if msg.message == WM_TIMER {
            refresh(&mut health);
        }

        while let Ok(event) = TrayIconEvent::receiver().try_recv() {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                win::open(&pairing_page);
            }
        }
        while let Ok(event) = MenuEvent::receiver().try_recv() {
            let id = event.id();
            if id == open_pairing.id() {
                win::open(&pairing_page);
            } else if id == copy_link.id() {
                let link = snapshot.lock().unwrap().as_ref().map(|s| s.pairing_link.clone());
                if let Some(link) = link {
                    if !win::copy_to_clipboard(&link) {
                        win::open(&pairing_page);
                    }
                }
            } else if id == rescan.id() {
                let _ = commands.send(TrayCommand::Rescan);
            } else if id == autostart.id() {
                if let Err(err) = install::set_autostart(autostart.is_checked()) {
                    autostart.set_checked(install::autostart_enabled());
                    win::message_box(&format!("Couldn't change start at sign-in: {err}"), true);
                }
            } else if id == auto_update.id() {
                let _ = commands.send(TrayCommand::SetAutoUpdate(auto_update.is_checked()));
            } else if id == check_updates.id() {
                let _ = commands.send(TrayCommand::CheckForUpdates);
            } else if id == logs.id() {
                win::open(&log_dir);
            } else if id == quit.id() {
                let _ = commands.send(TrayCommand::Quit);
                return;
            }
        }
    }
}
