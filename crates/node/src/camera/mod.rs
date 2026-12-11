pub mod h264;
pub mod rtsp;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::{broadcast, Mutex, Notify, RwLock};
use tokio::task::JoinHandle;
use uuid::Uuid;

use crate::camera::h264::AccessUnit;
use crate::camera::rtsp::{validate_and_sanitize_rtsp_url, PierCameraError, PierCameraErrorReason};
use crate::config::is_safe_local_executable_path;
use crate::types::{
    CameraServerMode, ObservatoryCameraDevice, ObservatoryCameraServerAction,
    ObservatoryCameraServerStatus, ObservatoryPierCameraState, ObservatorySettings,
    PierCameraStateKind,
};

const ASTROCAM_REPO: &str = "rcw-io/astrocam-rtsp";
const ASTROCAM_VERSION: &str = "0.2.5";
const ASTROCAM_WINDOWS_X64_SHA256: &str =
    "db99b09e83a8358d714cf96e57438ec1ef732a276b685d4020eccfe23db294f3";
const SUBSCRIBER_BUFFER: usize = 16;
const MAX_CACHED_UNITS: usize = 16;
const MAX_REPLAY_AGE: Duration = Duration::from_secs(5);
const IDLE_TTL: Duration = Duration::from_secs(10);

#[derive(Debug, Clone)]
pub struct IndexedUnit {
    pub index: u64,
    pub unit: Arc<AccessUnit>,
    received_at: tokio::time::Instant,
}

pub struct CameraStreamSubscription {
    pub codec: Option<String>,
    pub replay: Vec<IndexedUnit>,
    pub rx: broadcast::Receiver<IndexedUnit>,
    dead: Arc<std::sync::atomic::AtomicBool>,
    _guard: StreamSubscriberGuard,
}

impl CameraStreamSubscription {
    pub fn is_closed(&self) -> bool {
        self.dead.load(std::sync::atomic::Ordering::SeqCst)
    }
}

struct StreamSubscriberGuard {
    idle_notify: Arc<Notify>,
    active_count: Arc<Mutex<usize>>,
}

impl Drop for StreamSubscriberGuard {
    fn drop(&mut self) {
        let count = Arc::clone(&self.active_count);
        let notify = Arc::clone(&self.idle_notify);
        tokio::spawn(async move {
            let mut g = count.lock().await;
            *g = g.saturating_sub(1);
            if *g == 0 {
                notify.notify_waiters();
            }
        });
    }
}

struct SharedCameraFeed {
    codec: Arc<RwLock<Option<String>>>,
    group: Arc<RwLock<Vec<IndexedUnit>>>,
    tx: broadcast::Sender<IndexedUnit>,
    active_count: Arc<Mutex<usize>>,
    idle_notify: Arc<Notify>,
    dead: Arc<std::sync::atomic::AtomicBool>,
    task: JoinHandle<()>,
}

struct ManagedCameraChild {
    child: Child,
    output: Arc<Mutex<String>>,
    #[cfg(windows)]
    _job: std::os::windows::io::OwnedHandle,
}

#[cfg(windows)]
fn spawn_in_camera_job(
    cmd: &mut Command,
) -> std::io::Result<(Child, std::os::windows::io::OwnedHandle)> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    // Windows closes this handle even when the node is terminated without running cleanup.
    let raw = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if raw.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let set = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&limits).cast(),
            std::mem::size_of_val(&limits) as u32,
        )
    };
    if set == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let child = cmd.spawn()?;
    let process = child.raw_handle().ok_or_else(|| {
        std::io::Error::other("The camera process exited during startup")
    })?;
    if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((child, job))
}

pub struct CameraManager {
    base_dir: PathBuf,
    managed: Arc<Mutex<Option<ManagedCameraChild>>>,
    last_error: Arc<Mutex<Option<String>>>,
    shutting_down: Mutex<bool>,
    feeds: Mutex<HashMap<String, Arc<SharedCameraFeed>>>,
}

impl CameraManager {
    pub fn new(base_dir: PathBuf) -> Self {
        Self {
            base_dir,
            managed: Arc::new(Mutex::new(None)),
            last_error: Arc::new(Mutex::new(None)),
            shutting_down: Mutex::new(false),
            feeds: Mutex::new(HashMap::new()),
        }
    }

    fn astrocam_dir(&self) -> PathBuf {
        self.base_dir
            .join("tools")
            .join("astrocam-rtsp")
            .join(ASTROCAM_VERSION)
    }

    fn astrocam_default_exe(&self) -> PathBuf {
        self.astrocam_dir().join("astrocam-rtsp.exe")
    }

    pub async fn is_managed_running(&self) -> bool {
        let mut guard = self.managed.lock().await;
        let Some(ref mut mc) = *guard else {
            return false;
        };
        matches!(mc.child.try_wait(), Ok(None))
    }

    async fn resolve_astrocam_sdk(&self, configured: &str) -> Option<String> {
        if !configured.is_empty() {
            return Some(configured.to_string());
        }
        if !cfg!(windows) {
            return None;
        }
        let mut search_dirs = vec![self.astrocam_dir()];
        if let Ok(path_val) = std::env::var("PATH").or_else(|_| std::env::var("Path")) {
            for dir in path_val.split(';').take(64) {
                let clean = dir.trim_matches('"');
                if !clean.is_empty() {
                    search_dirs.push(PathBuf::from(clean));
                }
            }
        }
        for dir in search_dirs {
            let candidate = dir.join("ASICamera2.dll");
            if tokio::fs::metadata(&candidate).await.is_ok_and(|m| m.is_file()) {
                return Some(candidate.to_string_lossy().to_string());
            }
        }

        let mut pending = std::collections::VecDeque::new();
        for key in ["ProgramW6432", "ProgramFiles"] {
            if let Ok(root) = std::env::var(key) {
                if let Ok(mut rd) = tokio::fs::read_dir(root).await {
                    while let Ok(Some(entry)) = rd.next_entry().await {
                        let name = entry.file_name().to_string_lossy().to_string();
                        let upper = name.to_uppercase();
                        if upper.starts_with("N.I.N.A")
                            || upper.starts_with("NINA")
                            || upper.starts_with("ZWO")
                            || upper.starts_with("ASISTUDIO")
                        {
                            pending.push_back((entry.path(), 0usize));
                        }
                    }
                }
            }
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let programs = PathBuf::from(local).join("Programs");
            if let Ok(mut rd) = tokio::fs::read_dir(programs).await {
                while let Ok(Some(entry)) = rd.next_entry().await {
                    let name = entry.file_name().to_string_lossy().to_string();
                    let upper = name.to_uppercase();
                    if upper.starts_with("N.I.N.A")
                        || upper.starts_with("NINA")
                        || upper.starts_with("ZWO")
                        || upper.starts_with("ASISTUDIO")
                    {
                        pending.push_back((entry.path(), 0usize));
                    }
                }
            }
        }

        let mut inspected = 0usize;
        while let Some((dir, depth)) = pending.pop_front() {
            if inspected >= 5000 {
                break;
            }
            let Ok(mut rd) = tokio::fs::read_dir(&dir).await else {
                continue;
            };
            while let Ok(Some(entry)) = rd.next_entry().await {
                inspected += 1;
                if inspected > 5000 {
                    break;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                let lower = name.to_ascii_lowercase();
                if matches!(lower.as_str(), "x86" | "win32" | "32bit") {
                    continue;
                }
                if lower == "asicamera2.dll" {
                    return Some(entry.path().to_string_lossy().to_string());
                }
                if depth < 5 {
                    if let Ok(ft) = entry.file_type().await {
                        if ft.is_dir() {
                            pending.push_back((entry.path(), depth + 1));
                        }
                    }
                }
            }
        }
        None
    }

    async fn download_astrocam(&self) -> Result<PathBuf, String> {
        let default_exe = self.astrocam_default_exe();
        if tokio::fs::metadata(&default_exe).await.is_ok_and(|m| m.is_file()) {
            return Ok(default_exe);
        }
        if !(cfg!(target_os = "windows") && cfg!(target_arch = "x86_64")) {
            return Err("Automatic camera server installation currently supports Windows x64.".into());
        }
        let dir = self.astrocam_dir();
        tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
        let url = format!(
            "https://github.com/{ASTROCAM_REPO}/releases/download/v{ASTROCAM_VERSION}/astrocam-rtsp-windows-x64.exe"
        );
        let http = reqwest::Client::builder()
            .https_only(true)
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| format!("Could not initialize camera server downloader: {e}"))?;
        let resp = http
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("Could not download the camera server: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Camera server download failed (HTTP {}).",
                resp.status().as_u16()
            ));
        }
        let bytes = resp
            .bytes()
            .await
            .map_err(|e| format!("Could not download the camera server: {e}"))?;
        if bytes.len() > 32 * 1024 * 1024 {
            return Err("Camera server download exceeded 32 MB.".into());
        }
        verify_astrocam_sha256(&bytes, ASTROCAM_WINDOWS_X64_SHA256)?;

        let temp_path = dir.join(format!(
            "astrocam-rtsp.{}.{}.tmp",
            std::process::id(),
            Uuid::new_v4().simple()
        ));
        let mut opts = tokio::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        let write_res: std::io::Result<()> = async {
            use tokio::io::AsyncWriteExt;
            let mut file = opts.open(&temp_path).await?;
            file.write_all(&bytes).await?;
            file.flush().await
        }
        .await;
        if let Err(err) = write_res {
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(err.to_string());
        }
        let out = run_hidden_output(&temp_path, &["--version"], Duration::from_secs(10)).await;
        match out {
            Ok(stdout) if stdout.contains(&format!("astrocam-rtsp {ASTROCAM_VERSION}")) => {
                tokio::fs::rename(&temp_path, &default_exe)
                    .await
                    .map_err(|e| e.to_string())?;
                Ok(default_exe)
            }
            _ => {
                let _ = tokio::fs::remove_file(&temp_path).await;
                Err("The downloaded camera server did not pass its version check.".into())
            }
        }
    }

    pub async fn camera_server(
        &self,
        action: ObservatoryCameraServerAction,
        settings: &ObservatorySettings,
    ) -> ObservatoryCameraServerStatus {
        let shutting_down = self.shutting_down.lock().await;
        if *shutting_down && action == ObservatoryCameraServerAction::Start {
            return ObservatoryCameraServerStatus {
                running: false,
                detail: Some("The node is shutting down.".into()),
                installed: None,
                devices: None,
            };
        }
        let running = self.is_managed_running().await;
        let installed = tokio::fs::metadata(self.astrocam_default_exe())
            .await
            .is_ok_and(|m| m.is_file());

        let result = match action {
            ObservatoryCameraServerAction::Devices => match self.download_astrocam().await {
                Ok(cmd) => {
                    let sdk = self.resolve_astrocam_sdk(&settings.camera_server.sdk_path).await;
                    if let Some(ref s) = sdk {
                        if !is_safe_local_executable_path(s) {
                            return ObservatoryCameraServerStatus {
                                running,
                                detail: Some("The configured camera SDK path is invalid.".into()),
                                installed: Some(true),
                                devices: None,
                            };
                        }
                    }
                    let mut args = vec!["--list-cameras".to_string()];
                    if let Some(s) = sdk {
                        args.push("--sdk".to_string());
                        args.push(s);
                    }
                    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
                    match run_hidden_output(&cmd, &arg_refs, Duration::from_secs(15)).await {
                        Ok(stdout) => {
                            let devices: Vec<ObservatoryCameraDevice> =
                                serde_json::from_str(&stdout).unwrap_or_default();
                            ObservatoryCameraServerStatus {
                                running,
                                detail: None,
                                installed: Some(true),
                                devices: Some(devices),
                            }
                        }
                        Err(detail) => ObservatoryCameraServerStatus {
                            running,
                            detail: Some(format!("Could not list camera devices: {detail}")),
                            installed: Some(true),
                            devices: None,
                        },
                    }
                }
                Err(detail) => ObservatoryCameraServerStatus {
                    running,
                    detail: Some(detail),
                    installed: Some(installed),
                    devices: None,
                },
            },
            ObservatoryCameraServerAction::Download => match self.download_astrocam().await {
                Ok(_) => ObservatoryCameraServerStatus {
                    running,
                    detail: None,
                    installed: Some(true),
                    devices: None,
                },
                Err(detail) => ObservatoryCameraServerStatus {
                    running,
                    detail: Some(detail),
                    installed: Some(installed),
                    devices: None,
                },
            },
            ObservatoryCameraServerAction::Status => {
                let managed_out = {
                    let g = self.managed.lock().await;
                    match &*g {
                        Some(m) => Some(m.output.lock().await.trim().to_string()),
                        None => None,
                    }
                };
                let last_err = self.last_error.lock().await.clone();
                let detail = if !running {
                    managed_out.filter(|s| !s.is_empty()).or(last_err)
                } else {
                    None
                };
                ObservatoryCameraServerStatus {
                    running,
                    detail,
                    installed: Some(installed),
                    devices: None,
                }
            }
            ObservatoryCameraServerAction::Stop => {
                self.kill_managed().await;
                ObservatoryCameraServerStatus {
                    running: false,
                    detail: None,
                    installed: None,
                    devices: None,
                }
            }
            ObservatoryCameraServerAction::Start => {
                if running {
                    ObservatoryCameraServerStatus {
                        running: true,
                        detail: None,
                        installed: None,
                        devices: None,
                    }
                } else {
                    self.kill_managed().await;
                    self.start_managed_locked(installed, settings).await
                }
            }
        };

        if action != ObservatoryCameraServerAction::Status {
            *self.last_error.lock().await = result.detail.clone();
        }
        result
    }

    async fn kill_managed(&self) {
        if let Some(mut mc) = self.managed.lock().await.take() {
            let _ = mc.child.kill().await;
        }
        let mut feeds = self.feeds.lock().await;
        for (_, feed) in feeds.drain() {
            feed.dead.store(true, std::sync::atomic::Ordering::SeqCst);
            feed.task.abort();
        }
    }

    async fn start_managed_locked(
        &self,
        installed: bool,
        settings: &ObservatorySettings,
    ) -> ObservatoryCameraServerStatus {
        if settings.camera_server.camera == CameraServerMode::Usb
            && settings.camera_server.device_id.is_empty()
        {
            return ObservatoryCameraServerStatus {
                running: false,
                detail: Some("Select a USB video device first.".into()),
                installed: None,
                devices: None,
            };
        }

        let executable = if settings.camera_server.executable_path == "astrocam-rtsp" {
            if settings.camera_server.camera == CameraServerMode::Usb
                || settings.camera_server.device_id.starts_with("zwo:")
            {
                match self.download_astrocam().await {
                    Ok(p) => p.to_string_lossy().to_string(),
                    Err(detail) => {
                        return ObservatoryCameraServerStatus {
                            running: false,
                            detail: Some(detail),
                            installed: None,
                            devices: None,
                        }
                    }
                }
            } else if installed {
                self.astrocam_default_exe().to_string_lossy().to_string()
            } else {
                "astrocam-rtsp".to_string()
            }
        } else {
            settings.camera_server.executable_path.clone()
        };

        if !is_safe_local_executable_path(&executable) {
            return ObservatoryCameraServerStatus {
                running: false,
                detail: Some("Set a valid local path to astrocam-rtsp first.".into()),
                installed: None,
                devices: None,
            };
        }
        let dev = settings.camera_server.device_id.as_str();
        if dev.starts_with('-') || dev.bytes().any(|b| matches!(b, b'\0' | b'\r' | b'\n')) {
            return ObservatoryCameraServerStatus {
                running: false,
                detail: Some("The selected camera deviceId is invalid.".into()),
                installed: None,
                devices: None,
            };
        }

        let address = if settings.pier_camera_rtsp_url.is_empty() {
            "rtsp://127.0.0.1:8554/piercam"
        } else {
            settings.pier_camera_rtsp_url.as_str()
        };
        let Ok(url) = reqwest::Url::parse(address) else {
            return ObservatoryCameraServerStatus {
                running: false,
                detail: Some("The pier camera address is invalid.".into()),
                installed: None,
                devices: None,
            };
        };
        if url.scheme() != "rtsp"
            || url.host_str() != Some("127.0.0.1")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return ObservatoryCameraServerStatus {
                running: false,
                detail: Some(
                    "The local camera server needs an rtsp://127.0.0.1 address without credentials or query parameters.".into(),
                ),
                installed: None,
                devices: None,
            };
        }

        let mut args = vec![
            "--bind".to_string(),
            format!("127.0.0.1:{}", url.port().unwrap_or(554)),
            "--path".to_string(),
            url.path().trim_start_matches('/').to_string(),
            "--camera".to_string(),
            settings.camera_server.camera.as_str().to_string(),
        ];
        if !settings.camera_server.auto_white_balance {
            args.push("--auto-white-balance".to_string());
            args.push("false".to_string());
        }
        if settings.camera_server.camera == CameraServerMode::Zwo {
            args.push("--gain".to_string());
            args.push(settings.camera_server.gain.to_string());
            if !settings.camera_server.auto_exposure {
                args.push("--min-exposure-ms".to_string());
                args.push(settings.camera_server.max_exposure_ms.to_string());
            }
            args.push("--max-exposure-ms".to_string());
            args.push(settings.camera_server.max_exposure_ms.to_string());
            if let Some(sdk) = self.resolve_astrocam_sdk(&settings.camera_server.sdk_path).await {
                if !is_safe_local_executable_path(&sdk) {
                    return ObservatoryCameraServerStatus {
                        running: false,
                        detail: Some("The configured camera SDK path is invalid.".into()),
                        installed: None,
                        devices: None,
                    };
                }
                args.push("--sdk".to_string());
                args.push(sdk);
            }
        }
        if settings.camera_server.camera != CameraServerMode::TestPattern
            && !settings.camera_server.device_id.is_empty()
        {
            args.push("--device".to_string());
            args.push(settings.camera_server.device_id.clone());
        }

        let mut cmd = Command::new(&executable);
        cmd.args(&args)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);

        #[cfg(windows)]
        let spawned = spawn_in_camera_job(&mut cmd);
        #[cfg(not(windows))]
        let spawned = cmd.spawn();
        #[cfg(windows)]
        let (mut child, job);
        #[cfg(not(windows))]
        let mut child;
        match spawned {
            #[cfg(windows)]
            Ok(spawned) => (child, job) = spawned,
            #[cfg(not(windows))]
            Ok(spawned) => child = spawned,
            Err(e) => {
                return ObservatoryCameraServerStatus {
                    running: false,
                    detail: Some(format!("Could not start astrocam-rtsp: {e}")),
                    installed: None,
                    devices: None,
                }
            }
        }

        let output = Arc::new(Mutex::new(String::new()));
        if let Some(mut stdout) = child.stdout.take() {
            let out_clone = Arc::clone(&output);
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                while let Ok(n) = stdout.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let mut g = out_clone.lock().await;
                    g.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if g.len() > 4096 {
                        let start = g.len() - 4096;
                        *g = g[start..].to_string();
                    }
                }
            });
        }
        if let Some(mut stderr) = child.stderr.take() {
            let out_clone = Arc::clone(&output);
            tokio::spawn(async move {
                let mut buf = [0u8; 1024];
                while let Ok(n) = stderr.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let mut g = out_clone.lock().await;
                    g.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if g.len() > 4096 {
                        let start = g.len() - 4096;
                        *g = g[start..].to_string();
                    }
                }
            });
        }

        *self.managed.lock().await = Some(ManagedCameraChild {
            child,
            output: Arc::clone(&output),
            #[cfg(windows)]
            _job: job,
        });

        // The managed ZWO source may need to finish an exposure before RTSP is ready.
        let exposure_wait = if settings.camera_server.camera == CameraServerMode::Zwo {
            Duration::from_millis(settings.camera_server.max_exposure_ms)
        } else {
            Duration::ZERO
        };
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15) + exposure_wait;
        while tokio::time::Instant::now() < deadline {
            if !self.is_managed_running().await {
                break;
            }
            if rtsp::probe(address).await.is_ok() {
                return ObservatoryCameraServerStatus {
                    running: true,
                    detail: None,
                    installed: None,
                    devices: None,
                };
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        self.kill_managed().await;
        let captured = output.lock().await.trim().to_string();
        ObservatoryCameraServerStatus {
            running: false,
            detail: Some(if captured.is_empty() {
                "The local RTSP server did not become ready.".to_string()
            } else {
                captured
            }),
            installed: None,
            devices: None,
        }
    }

    pub async fn effective_camera_url(&self, settings: &ObservatorySettings) -> String {
        if !settings.pier_camera_rtsp_url.is_empty() {
            settings.pier_camera_rtsp_url.clone()
        } else if self.is_managed_running().await {
            "rtsp://127.0.0.1:8554/piercam".to_string()
        } else {
            String::new()
        }
    }

    pub fn has_managed_camera_config(settings: &ObservatorySettings) -> bool {
        settings.pier_camera_rtsp_url.is_empty()
            && (!settings.camera_server.device_id.is_empty()
                || settings.camera_server.camera == CameraServerMode::TestPattern)
    }

    pub async fn pier_camera_status(&self, settings: &ObservatorySettings) -> ObservatoryPierCameraState {
        let url = self.effective_camera_url(settings).await;
        if url.is_empty() {
            if !Self::has_managed_camera_config(settings) {
                return ObservatoryPierCameraState {
                    state: PierCameraStateKind::NotConfigured,
                    codec: None,
                    detail: None,
                };
            }
            return ObservatoryPierCameraState {
                state: PierCameraStateKind::Offline,
                codec: None,
                detail: Some(
                    self.last_error
                        .lock()
                        .await
                        .clone()
                        .unwrap_or_else(|| "The pier camera server is not running.".to_string()),
                ),
            };
        }
        let feed = self.feeds.lock().await.get(&url).cloned();
        if let Some(feed) = feed.filter(|f| !f.dead.load(std::sync::atomic::Ordering::SeqCst)) {
            return ObservatoryPierCameraState {
                state: PierCameraStateKind::Online,
                codec: feed.codec.read().await.clone(),
                detail: None,
            };
        }
        match rtsp::probe(&url).await {
            Ok(codec) => ObservatoryPierCameraState {
                state: PierCameraStateKind::Online,
                codec,
                detail: None,
            },
            Err(err) => ObservatoryPierCameraState {
                state: PierCameraStateKind::Offline,
                codec: None,
                detail: Some(err.detail),
            },
        }
    }

    pub async fn watch_camera(
        &self,
        settings: &ObservatorySettings,
    ) -> Result<CameraStreamSubscription, PierCameraError> {
        if !self.is_managed_running().await && Self::has_managed_camera_config(settings) {
            let started = self
                .camera_server(ObservatoryCameraServerAction::Start, settings)
                .await;
            if !started.running {
                return Err(PierCameraError::new(
                    PierCameraErrorReason::Unreachable,
                    started
                        .detail
                        .unwrap_or_else(|| "Could not start the local pier camera server.".to_string()),
                ));
            }
        }
        let url = self.effective_camera_url(settings).await;
        if url.is_empty() {
            return Err(PierCameraError::new(
                PierCameraErrorReason::Unsupported,
                "This node has no pier camera configured.",
            ));
        }
        let _ = validate_and_sanitize_rtsp_url(&url)?;

        let feed = {
            let mut feeds_guard = self.feeds.lock().await;
            let existing_alive = if let Some(existing) = feeds_guard.get(&url).cloned() {
                let mut active = existing.active_count.lock().await;
                if !existing.dead.load(std::sync::atomic::Ordering::SeqCst) {
                    *active += 1;
                    drop(active);
                    Some(existing)
                } else {
                    drop(active);
                    feeds_guard.remove(&url);
                    None
                }
            } else {
                None
            };
            if let Some(existing) = existing_alive {
                existing
            } else {
                let mut session = rtsp::play(&url).await?;
                let codec = Arc::new(RwLock::new(session.initial_codec));
                let group = Arc::new(RwLock::new(Vec::<IndexedUnit>::new()));
                let (tx, _) = broadcast::channel(SUBSCRIBER_BUFFER);
                let active_count = Arc::new(Mutex::new(1usize));
                let idle_notify = Arc::new(Notify::new());
                let dead = Arc::new(std::sync::atomic::AtomicBool::new(false));

                let f_codec = Arc::clone(&codec);
                let f_group = Arc::clone(&group);
                let f_tx = tx.clone();
                let f_active = Arc::clone(&active_count);
                let f_idle = Arc::clone(&idle_notify);
                let f_dead = Arc::clone(&dead);

                let task = tokio::spawn(async move {
                    let mut idx = 0u64;
                    let mut idle_since: Option<tokio::time::Instant> = None;
                    loop {
                        {
                            let active = f_active.lock().await;
                            if *active == 0 {
                                let since = *idle_since.get_or_insert_with(tokio::time::Instant::now);
                                if since.elapsed() >= IDLE_TTL {
                                    f_dead.store(true, std::sync::atomic::Ordering::SeqCst);
                                    break;
                                }
                            } else {
                                idle_since = None;
                            }
                        }

                        let recv_fut = session.rx.recv();
                        tokio::select! {
                            _ = f_idle.notified() => {}
                            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                            msg = recv_fut => {
                                match msg {
                                    Some(Ok((units, next_codec))) => {
                                        if let Some(c) = next_codec {
                                            *f_codec.write().await = Some(c);
                                        }
                                        let mut g = f_group.write().await;
                                        for unit in units {
                                            idx += 1;
                                            let indexed = IndexedUnit {
                                                index: idx,
                                                unit: Arc::new(unit),
                                                received_at: tokio::time::Instant::now(),
                                            };
                                            if indexed.unit.keyframe {
                                                *g = vec![indexed.clone()];
                                            } else if !g.is_empty() && g.len() < MAX_CACHED_UNITS {
                                                g.push(indexed.clone());
                                            } else {
                                                g.clear();
                                            }
                                            let _ = f_tx.send(indexed);
                                        }
                                    }
                                    _ => break,
                                }
                            }
                        }
                    }
                    f_dead.store(true, std::sync::atomic::Ordering::SeqCst);
                });

                let created = Arc::new(SharedCameraFeed {
                    codec,
                    group,
                    tx,
                    active_count,
                    idle_notify,
                    dead,
                    task,
                });
                feeds_guard.insert(url.clone(), Arc::clone(&created));
                created
            }
        };

        let guard = StreamSubscriberGuard {
            idle_notify: Arc::clone(&feed.idle_notify),
            active_count: Arc::clone(&feed.active_count),
        };
        let rx = feed.tx.subscribe();
        let codec = feed.codec.read().await.clone();
        let group = feed.group.read().await;
        let max_age = replay_max_age(settings);
        let replay = if should_replay_group(&group, tokio::time::Instant::now(), max_age) {
            group.clone()
        } else {
            Vec::new()
        };

        Ok(CameraStreamSubscription {
            codec,
            replay,
            rx,
            dead: Arc::clone(&feed.dead),
            _guard: guard,
        })
    }

    pub async fn dispose(&self) {
        let mut shutting_down = self.shutting_down.lock().await;
        *shutting_down = true;
        self.kill_managed().await;
    }
}

fn replay_max_age(settings: &ObservatorySettings) -> Duration {
    Duration::from_millis(settings.camera_server.max_exposure_ms)
        .saturating_add(Duration::from_secs(5))
        .max(MAX_REPLAY_AGE)
}

fn should_replay_group(
    group: &[IndexedUnit],
    now: tokio::time::Instant,
    max_age: Duration,
) -> bool {
    group
        .last()
        .is_some_and(|last| now.saturating_duration_since(last.received_at) <= max_age)
}

async fn run_hidden_output(exe: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let output = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| "command timed out".to_string())?
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

fn verify_astrocam_sha256(bytes: &[u8], expected_hex: &str) -> Result<(), String> {
    let expected = expected_hex.trim().to_ascii_lowercase();
    let actual = format!("{:x}", Sha256::digest(bytes));
    if actual.len() == expected.len() && bool::from(actual.as_bytes().ct_eq(expected.as_bytes())) {
        Ok(())
    } else {
        Err(format!(
            "Camera server download failed SHA-256 verification (expected {expected}, got {actual})."
        ))
    }
}

#[cfg(test)]
mod tests {
    #[cfg(windows)]
    #[tokio::test]
    async fn closing_camera_job_terminates_child() {
        let mut cmd = tokio::process::Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", "Start-Sleep -Seconds 60"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true);
        let (mut child, job) = super::spawn_in_camera_job(&mut cmd).unwrap();
        assert!(tokio::time::timeout(std::time::Duration::from_millis(250), child.wait())
            .await
            .is_err());

        drop(job);
        tokio::time::timeout(std::time::Duration::from_secs(5), child.wait())
            .await
            .expect("closing the camera job should stop its child")
            .unwrap();
    }

    use super::*;

    #[test]
    fn verifies_astrocam_sha256_before_writing() {
        let payload = b"astrocam-binary-sample";
        let expected = format!("{:x}", Sha256::digest(payload));
        assert!(verify_astrocam_sha256(payload, &expected).is_ok());
        assert!(verify_astrocam_sha256(b"tampered", &expected).is_err());
    }

    #[test]
    fn replay_eligibility_handles_live_gops_long_exposures_and_stale_frames() {
        let t0 = tokio::time::Instant::now();
        let make_unit = |at, keyframe| IndexedUnit {
            index: 1,
            unit: Arc::new(AccessUnit {
                timestamp: 0,
                keyframe,
                data: vec![0, 0, 0, 1, 0x65],
            }),
            received_at: at,
        };

        let mut settings = ObservatorySettings::default();
        // Default 5000 ms exposure -> 10 s replay window.
        let max_age = replay_max_age(&settings);
        let gop = vec![
            make_unit(t0, true),
            make_unit(t0 + Duration::from_secs(8), false),
        ];
        assert!(should_replay_group(&gop, t0 + Duration::from_secs(9), max_age));

        settings.camera_server.max_exposure_ms = 60_000;
        let slow_age = replay_max_age(&settings);
        let slow_group = vec![make_unit(t0, true)];
        assert!(should_replay_group(&slow_group, t0 + Duration::from_secs(55), slow_age));
        assert!(!should_replay_group(&slow_group, t0 + Duration::from_secs(70), slow_age));
    }
}
