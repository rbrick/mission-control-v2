//! The few Win32 calls the tray and installer need.

use std::ffi::OsStr;
use std::fs::File;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::IntoRawHandle;
use std::path::Path;

use windows_sys::Win32::Foundation::{CloseHandle, GlobalFree, HANDLE};
use windows_sys::Win32::System::Console::{
    FreeConsole, SetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
    PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    MessageBoxW, MB_ICONERROR, MB_ICONINFORMATION, MB_OK, SW_SHOWNORMAL,
};

const CF_UNICODETEXT: u32 = 13;

pub fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain(std::iter::once(0)).collect()
}

/// Opens a URL or folder the way Explorer would.
pub fn open(target: impl AsRef<OsStr>) {
    let target = wide(target);
    let verb = wide("open");
    unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        );
    }
}

pub fn message_box(text: &str, is_error: bool) {
    let text = wide(text);
    let caption = wide("Mission Control Node");
    let icon = if is_error { MB_ICONERROR } else { MB_ICONINFORMATION };
    unsafe {
        MessageBoxW(std::ptr::null_mut(), text.as_ptr(), caption.as_ptr(), MB_OK | icon);
    }
}

pub fn copy_to_clipboard(text: &str) -> bool {
    let data = wide(text);
    let bytes = data.len() * std::mem::size_of::<u16>();
    unsafe {
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return false;
        }
        EmptyClipboard();
        let memory = GlobalAlloc(GMEM_MOVEABLE, bytes);
        let mut ok = false;
        if !memory.is_null() {
            let dest = GlobalLock(memory) as *mut u16;
            if !dest.is_null() {
                std::ptr::copy_nonoverlapping(data.as_ptr(), dest, data.len());
                GlobalUnlock(memory);
                // On success the clipboard owns the memory.
                ok = !SetClipboardData(CF_UNICODETEXT, memory as HANDLE).is_null();
            }
            if !ok {
                GlobalFree(memory);
            }
        }
        CloseClipboard();
        ok
    }
}

/// Lets go of the console window a double-click opened, so it disappears straight away.
pub fn detach_console() {
    unsafe {
        FreeConsole();
    }
}

/// Sends stdout and stderr to `path`; the tray runs without a visible console.
pub fn redirect_output(path: &Path) -> std::io::Result<()> {
    const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
    if std::fs::metadata(path).map(|m| m.len() > MAX_LOG_BYTES).unwrap_or(false) {
        let _ = std::fs::rename(path, path.with_extension("log.old"));
    }
    let out = File::options().create(true).append(true).open(path)?;
    let err = out.try_clone()?;
    unsafe {
        SetStdHandle(STD_OUTPUT_HANDLE, out.into_raw_handle() as HANDLE);
        SetStdHandle(STD_ERROR_HANDLE, err.into_raw_handle() as HANDLE);
    }
    Ok(())
}

/// Ends `pid`, but only if it is still running `exe_name` (the PID came from our own pid file).
pub fn terminate_if_running(pid: u32, exe_name: &str) {
    unsafe {
        let process = OpenProcess(
            PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        if process.is_null() {
            return;
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let image = if QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len) != 0 {
            String::from_utf16_lossy(&buf[..len as usize])
        } else {
            String::new()
        };
        let matches = Path::new(&image)
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case(exe_name));
        if matches && TerminateProcess(process, 0) != 0 {
            WaitForSingleObject(process, 5000);
        }
        CloseHandle(process);
    }
}
