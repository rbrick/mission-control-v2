//! Windows: one exe that installs itself, sits in the notification area and opens the pairing page.

mod install;
mod tray;
mod win;

pub use install::{launch, uninstall, PID_FILE};
pub use tray::{spawn_tray, SharedSnapshot, TrayCommand};
pub use win::{message_box, redirect_output};
