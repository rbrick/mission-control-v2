use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use tokio::process::Command;
use tokio::sync::{Mutex, Semaphore};

use crate::astronomy::{
    field_of_view, find_catalog_object, resolve_target, targets_up, TargetsQueryInput,
};
use crate::camera::{CameraManager, CameraStreamSubscription};
use crate::camera::rtsp::PierCameraError;
use crate::config::{
    is_safe_local_executable_path, is_valid_nina_profile_id, load_node_config,
    merge_observatory_settings, save_node_config, validate_remote_observatory_patch,
    NodeServerConfig,
};
use crate::discovery::{
    detect_nina_executables, discover_local_observatories, list_nina_profiles,
    merge_discovered_rigs, DiscoverLocalOptions,
};
use crate::hand_move::HandMoves;
use crate::drivers::ascom::AscomDriver;
use crate::drivers::indi::IndiDriver;
use crate::drivers::nina::{NinaDriver, ObservatoryImageQueue};
use crate::drivers::sim::SimDriver;
use crate::drivers::{
    DriverError, DriverSequenceActivity, DriverStatus, MountAction, ObservatoryDriver,
    SequenceRunAction,
};
use crate::planning::{infer_sensor, label_filters, night_report, NightInputs, NightQuery, NightReport};
use crate::session::SessionOutline;
use crate::types::{
    CameraTelemetry, DeviceKind, DeviceState, DomeManualAction, FlatPanelManualCommand,
    MountManualAction, MountTelemetry, NinaProfileSummary, ObservatoryAutoSetupResult,
    ObservatoryCameraServerAction, ObservatoryCameraServerStatus, ObservatoryControlState,
    ObservatoryDiscoveryReport, ObservatoryEquipmentCommand, ObservatoryGuiding,
    ObservatoryImageResult, ObservatoryProviderKind, ObservatoryRigSummary, ObservatorySequence,
    ObservatorySequenceCommand, ObservatorySettings, ObservatoryStatus, ObservatoryTargetKind,
    ObservatoryTargetSort, ObservatoryTargets, RigConfig, RigSessionConfig, SequenceStatus, Target,
};

const STARTUP_TIMEOUT: Duration = Duration::from_secs(180);
const RUNNING_TIMEOUT: Duration = Duration::from_secs(45);
const STARTUP_POLL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub(crate) struct LoadedSequenceRecord {
    name: String,
    target_name: String,
}

struct RigRuntime {
    loaded_sequence: Arc<Mutex<Option<LoadedSequenceRecord>>>,
    starting: Arc<Semaphore>,
    images: Arc<ObservatoryImageQueue>,
}

struct CachedIndiEntry {
    signature: String,
    driver: Arc<IndiDriver>,
}

fn is_safety_monitor_configured(device: &DeviceState) -> bool {
    match device.configured {
        Some(true) => true,
        Some(false) => false,
        None => {
            let name = device.name.trim();
            !name.is_empty()
                && !name.eq_ignore_ascii_case("no device")
                && !name.eq_ignore_ascii_case("no_device")
        }
    }
}

async fn require_safe_conditions(
    driver: &Arc<dyn ObservatoryDriver>,
    action: &str,
) -> Result<(), DriverError> {
    let st = driver.status().await?;
    if st.safe == Some(false) {
        return Err(DriverError::refused(
            action,
            "The safety monitor reports unsafe conditions.",
        ));
    }
    let has_configured_monitor = st
        .devices
        .iter()
        .find(|d| d.kind == DeviceKind::SafetyMonitor)
        .is_some_and(is_safety_monitor_configured);
    if has_configured_monitor && st.safe != Some(true) {
        return Err(DriverError::refused(
            action,
            "The configured safety monitor is disconnected or did not confirm safe conditions.",
        ));
    }
    Ok(())
}

fn equipment_command_requires_safety(command: &ObservatoryEquipmentCommand) -> Option<&'static str> {
    match command {
        ObservatoryEquipmentCommand::Mount {
            action: MountManualAction::Home | MountManualAction::Unpark | MountManualAction::TrackingOn,
        } => Some("move mount"),
        ObservatoryEquipmentCommand::Dome {
            action: DomeManualAction::Open,
        } => Some("open dome"),
        ObservatoryEquipmentCommand::FlatPanel {
            command: FlatPanelManualCommand::OpenCover,
        } => Some("open flat panel cover"),
        _ => None,
    }
}

#[derive(Debug, Default)]
pub struct TargetsQueryParams {
    pub min_altitude_deg: Option<f64>,
    pub kinds: Option<Vec<ObservatoryTargetKind>>,
    pub query: Option<String>,
    pub sort: Option<ObservatoryTargetSort>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverStatusEnvelope {
    #[serde(flatten)]
    pub inner: DriverStatus,
    pub rig_id: String,
    pub rig_name: String,
    pub provider: ObservatoryProviderKind,
    pub rigs: Vec<ObservatoryRigSummary>,
    pub pier_camera: crate::types::ObservatoryPierCameraState,
    pub saved_sequences: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loaded_sequence: Option<String>,
}

#[derive(Debug, Clone)]
pub enum ServiceError {
    Driver(DriverError),
    TargetNotFound(String),
    Config(String),
}

impl ServiceError {
    pub fn detail(&self) -> String {
        match self {
            Self::Driver(d) => d.detail().to_string(),
            Self::TargetNotFound(msg) => msg.clone(),
            Self::Config(msg) => msg.clone(),
        }
    }
}

impl From<DriverError> for ServiceError {
    fn from(value: DriverError) -> Self {
        Self::Driver(value)
    }
}

pub(crate) fn resolve_loaded_sequence_name(
    sequence: Option<&DriverSequenceActivity>,
    last_loaded: Option<&LoadedSequenceRecord>,
) -> Option<String> {
    let targets = sequence.map(|s| s.loaded_targets.as_slice()).unwrap_or(&[]);
    if targets.is_empty() {
        return None;
    }
    if let Some(last) = last_loaded {
        if targets.iter().any(|t| t == &last.target_name) {
            return Some(last.name.clone());
        }
    }
    Some(targets.join(", "))
}

fn is_local_host(host: &str) -> bool {
    let norm = host.trim().to_ascii_lowercase();
    matches!(norm.as_str(), "127.0.0.1" | "localhost" | "::1")
}

fn indi_signature(host: &str, port: u16, devices: Option<&crate::types::IndiDeviceMap>) -> String {
    format!(
        "{host}:{port}:{}",
        serde_json::to_string(&devices).unwrap_or_default()
    )
}

pub struct RigService {
    pub base_dir: PathBuf,
    discover_options: Option<DiscoverLocalOptions>,
    runtimes: Mutex<HashMap<String, Arc<RigRuntime>>>,
    indi_cache: Mutex<HashMap<String, CachedIndiEntry>>,
    config_write_lock: Mutex<()>,
    camera: Arc<CameraManager>,
    hand_moves: HandMoves,
}

impl RigService {
    pub fn new(base_dir: PathBuf, discover_options: Option<DiscoverLocalOptions>) -> Self {
        Self {
            camera: Arc::new(CameraManager::new(base_dir.clone())),
            base_dir,
            discover_options,
            runtimes: Mutex::new(HashMap::new()),
            indi_cache: Mutex::new(HashMap::new()),
            config_write_lock: Mutex::new(()),
            hand_moves: HandMoves::default(),
        }
    }

    async fn resolve_and_remember_filters(
        &self,
        rig: &RigConfig,
        devices: &[DeviceState],
        live_filters: &[String],
    ) -> Vec<String> {
        let cleaned: Vec<String> = live_filters
            .iter()
            .map(|f| f.trim().to_string())
            .filter(|f| !f.is_empty())
            .collect();
        let filter_wheel_unconfigured = devices
            .iter()
            .find(|d| d.kind == DeviceKind::FilterWheel)
            .is_some_and(|d| !d.connected && d.configured == Some(false));

        if !cleaned.is_empty() {
            if matches!(rig, RigConfig::Nina { .. } | RigConfig::Indi { .. })
                && rig.session().known_filters != cleaned
            {
                let _guard = self.config_write_lock.lock().await;
                if let Ok(mut cfg) = load_node_config(&self.base_dir).await {
                    if let Some(target_rig) = cfg
                        .observatory
                        .rigs
                        .iter_mut()
                        .find(|r| r.id() == rig.id())
                    {
                        let changed = match target_rig {
                            RigConfig::Nina { session, .. } => {
                                if session.known_filters != cleaned {
                                    session.known_filters = cleaned.clone();
                                    true
                                } else {
                                    false
                                }
                            }
                            RigConfig::Indi { session, .. } => {
                                let current = session.get_or_insert_with(RigSessionConfig::default);
                                if current.known_filters != cleaned {
                                    current.known_filters = cleaned.clone();
                                    true
                                } else {
                                    false
                                }
                            }
                            _ => false,
                        };
                        if changed {
                            let _ = save_node_config(&self.base_dir, cfg).await;
                        }
                    }
                }
            }
            return cleaned;
        }

        if filter_wheel_unconfigured {
            Vec::new()
        } else {
            rig.session().known_filters
        }
    }

    pub async fn get_config(&self) -> Result<NodeServerConfig, String> {
        load_node_config(&self.base_dir).await
    }

    async fn load_settings(&self) -> Result<ObservatorySettings, DriverError> {
        self.get_config()
            .await
            .map(|c| c.observatory)
            .map_err(|err| DriverError::not_configured("load settings", err))
    }

    /// The session settings sequences on this rig are built from.
    pub async fn rig_session(&self, rig_id: Option<&str>) -> Result<RigSessionConfig, DriverError> {
        let settings = self.load_settings().await?;
        Ok(Self::resolve_rig(&settings, rig_id)?.session())
    }

    /// Tonight's darkness at the rig's site, its filters and sensor, and with a target, the
    /// target's window and an exposure plan that fills it.
    pub async fn night_plan(&self, query: NightQuery, rig_id: Option<&str>) -> Result<NightReport, DriverError> {
        const OP: &str = "plan night";
        let session = self.rig_session(rig_id).await?;
        let status = self.driver_status(rig_id).await?.inner;
        let site = status.site.ok_or_else(|| {
            DriverError::refused(
                OP,
                "The rig's site isn't known yet. Connect the mount or set the location in NINA's profile.",
            )
        })?;
        let catalog_kind = |name: &str| find_catalog_object(name).map(|o| o.kind);
        let target = match (query.ra_deg, query.dec_deg, query.target.as_deref().map(str::trim)) {
            (Some(ra_deg), Some(dec_deg), name) => {
                let name = name.filter(|n| !n.is_empty()).unwrap_or("Target").to_string();
                let target = Target { name, ra_deg, dec_deg };
                target.validate().map_err(|e| DriverError::refused(OP, e))?;
                let kind = query.kind.or_else(|| catalog_kind(&target.name));
                Some((target, kind))
            }
            (None, None, Some(name)) if !name.is_empty() => {
                let target = self.target(name).await.map_err(|e| DriverError::refused(OP, e))?;
                Some((target, query.kind.or_else(|| catalog_kind(name))))
            }
            (None, None, _) => None,
            _ => return Err(DriverError::refused(OP, "Give both raDeg and decDeg, or neither.")),
        };
        let min_altitude_deg = query
            .min_altitude_deg
            .or_else(|| session.wait_for_target.then_some(f64::from(session.min_altitude_deg)))
            .unwrap_or(0.0);
        let filters = label_filters(&status.filters, &session.filter_roles);
        let sensor = infer_sensor(status.camera.sensor, &filters);
        Ok(night_report(NightInputs {
            site,
            from: query.from.unwrap_or_else(chrono::Utc::now),
            target,
            min_altitude_deg,
            sensor,
            filters,
            default_exposure_sec: f64::from(session.exposure_sec),
            query: &query,
        }))
    }

    pub async fn patch_observatory(&self, patch: serde_json::Value) -> Result<ObservatorySettings, String> {
        let current = load_node_config(&self.base_dir).await?;
        let next = merge_observatory_settings(&current.observatory, patch)?;
        let needs_nina_detect = next.rigs.iter().any(|rig| match rig {
            RigConfig::Nina {
                id,
                executable_path,
                ..
            } if !executable_path.is_empty() => {
                let prev = current.observatory.rigs.iter().find_map(|existing| match existing {
                    RigConfig::Nina {
                        id: eid,
                        executable_path: epath,
                        ..
                    } if eid == id => Some(epath.as_str()),
                    _ => None,
                });
                prev != Some(executable_path.as_str())
            }
            _ => false,
        });
        let detected = if needs_nina_detect {
            self.detect().await
        } else {
            Vec::new()
        };
        validate_remote_observatory_patch(&current.observatory, &next, &detected)?;
        let updated = save_node_config(
            &self.base_dir,
            NodeServerConfig {
                version: 1,
                token: current.token,
                observatory: next,
            },
        )
        .await?;
        self.prune_stale_indi_drivers(&updated.observatory).await;
        Ok(updated.observatory)
    }

    pub async fn update_nina_session(
        &self,
        rig_id: Option<&str>,
        patch: serde_json::Value,
    ) -> Result<(String, RigSessionConfig), String> {
        let patch_map = patch
            .as_object()
            .ok_or_else(|| "`session` must be an object.".to_string())?;
        let mut config = load_node_config(&self.base_dir).await?;
        let target_id = Self::resolve_rig(&config.observatory, rig_id)
            .map_err(|e| e.detail().to_string())?
            .id()
            .to_string();
        let target_rig = config
            .observatory
            .rigs
            .iter_mut()
            .find(|r| r.id() == target_id)
            .ok_or_else(|| format!("Unknown rig \"{target_id}\"."))?;
        let RigConfig::Nina { session, .. } = target_rig else {
            return Err("Only NINA rigs have session settings.".into());
        };
        let mut merged = serde_json::to_value(&*session)
            .map_err(|e| e.to_string())?
            .as_object()
            .cloned()
            .unwrap_or_default();
        for (key, value) in patch_map {
            merged.insert(key.clone(), value.clone());
        }
        let next_session: RigSessionConfig =
            serde_json::from_value(serde_json::Value::Object(merged))
                .map_err(|e| e.to_string())?;
        next_session.validate()?;
        *session = next_session.clone();
        save_node_config(&self.base_dir, config).await?;
        Ok((target_id, next_session))
    }

    pub async fn list_rigs(&self) -> Vec<ObservatoryRigSummary> {
        let Ok(settings) = self.load_settings().await else {
            return Vec::new();
        };
        settings.rigs.iter().map(Self::to_summary).collect()
    }

    fn to_summary(rig: &RigConfig) -> ObservatoryRigSummary {
        ObservatoryRigSummary {
            id: rig.id().to_string(),
            name: rig.name().to_string(),
            provider: rig.provider(),
        }
    }

    fn resolve_rig<'a>(
        settings: &'a ObservatorySettings,
        rig_id: Option<&str>,
    ) -> Result<&'a RigConfig, DriverError> {
        if settings.rigs.is_empty() {
            return Err(DriverError::not_configured(
                "connect",
                "No observatory rigs are configured on this node. Add a NINA, ASCOM Alpaca, or INDI rig in Providers.",
            ));
        }
        if let Some(trimmed) = rig_id.map(str::trim).filter(|s| !s.is_empty()) {
            return settings.rigs.iter().find(|r| r.id() == trimmed).ok_or_else(|| {
                let avail = settings
                    .rigs
                    .iter()
                    .map(|r| format!("{} ({})", r.id(), r.name()))
                    .collect::<Vec<_>>()
                    .join(", ");
                DriverError::refused(
                    "connect",
                    format!("Unknown rig \"{trimmed}\". Available: {avail}."),
                )
            });
        }
        if let Some(ref default_id) = settings.default_rig_id {
            if let Some(found) = settings.rigs.iter().find(|r| r.id() == default_id) {
                return Ok(found);
            }
        }
        Ok(&settings.rigs[0])
    }

    async fn make_driver_for_rig(&self, rig: &RigConfig) -> Arc<dyn ObservatoryDriver> {
        match rig {
            RigConfig::Nina { host, port, .. } => {
                Arc::new(NinaDriver::new(format!("http://{host}:{port}")))
            }
            RigConfig::Ascom {
                base_url, devices, ..
            } => Arc::new(AscomDriver::new(base_url.clone(), devices.clone())),
            RigConfig::Indi {
                id,
                host,
                port,
                devices,
                ..
            } => {
                let sig = indi_signature(host, *port, devices.as_ref());
                let mut cache = self.indi_cache.lock().await;
                if let Some(existing) = cache.get(id) {
                    if existing.signature == sig {
                        return existing.driver.clone();
                    }
                    existing.driver.dispose().await;
                    cache.remove(id);
                }
                let created = Arc::new(
                    IndiDriver::new(host.clone(), Some(*port), devices.clone())
                        .with_ekos(crate::drivers::ekos::Ekos::for_rig(id, &self.base_dir)),
                );
                cache.insert(
                    id.clone(),
                    CachedIndiEntry {
                        signature: sig,
                        driver: Arc::clone(&created),
                    },
                );
                created
            }
            RigConfig::Simulator { id, fail_percent, .. } => {
                SimDriver::for_rig(id, f64::from(*fail_percent) / 100.0)
            }
        }
    }

    async fn connect_rig(&self, rig: &RigConfig) -> Result<Arc<dyn ObservatoryDriver>, DriverError> {
        let driver = self.make_driver_for_rig(rig).await;
        driver.ping().await?;
        Ok(driver)
    }

    async fn prune_stale_indi_drivers(&self, settings: &ObservatorySettings) {
        let mut active = HashMap::new();
        for rig in &settings.rigs {
            if let RigConfig::Indi {
                id,
                host,
                port,
                devices,
                ..
            } = rig
            {
                active.insert(id.clone(), indi_signature(host, *port, devices.as_ref()));
            }
        }
        let mut cache = self.indi_cache.lock().await;
        let stale_ids: Vec<String> = cache
            .iter()
            .filter(|(id, entry)| active.get(*id) != Some(&entry.signature))
            .map(|(id, _)| id.clone())
            .collect();
        for id in stale_ids {
            if let Some(entry) = cache.remove(&id) {
                entry.driver.dispose().await;
            }
        }
    }

    async fn get_or_create_runtime(&self, id: &str) -> Arc<RigRuntime> {
        let mut guard = self.runtimes.lock().await;
        if let Some(existing) = guard.get(id) {
            return Arc::clone(existing);
        }
        let base_dir = self.base_dir.clone();
        let rig_id = id.to_string();
        let indi_ref = Arc::new(Mutex::new(()));
        let _ = indi_ref;
        let images = ObservatoryImageQueue::new(Arc::new(move |index| {
            let base_dir = base_dir.clone();
            let rig_id = rig_id.clone();
            Box::pin(async move {
                let cfg = load_node_config(&base_dir)
                    .await
                    .map_err(|e| DriverError::not_configured("read image", e))?;
                let rig = Self::resolve_rig(&cfg.observatory, Some(&rig_id))?.clone();
                let driver: Arc<dyn ObservatoryDriver> = match &rig {
                    RigConfig::Nina { host, port, .. } => {
                        Arc::new(NinaDriver::new(format!("http://{host}:{port}")))
                    }
                    RigConfig::Ascom {
                        base_url, devices, ..
                    } => Arc::new(AscomDriver::new(base_url.clone(), devices.clone())),
                    RigConfig::Indi {
                        host,
                        port,
                        devices,
                        ..
                    } => Arc::new(IndiDriver::new(host.clone(), Some(*port), devices.clone())),
                    RigConfig::Simulator { id, fail_percent, .. } => SimDriver::for_rig(id, f64::from(*fail_percent) / 100.0),
                };
                driver.ping().await?;
                driver.image(index).await
            })
        }));

        let runtime = Arc::new(RigRuntime {
            loaded_sequence: Arc::new(Mutex::new(None)),
            starting: Arc::new(Semaphore::new(1)),
            images,
        });
        guard.insert(id.to_string(), Arc::clone(&runtime));
        runtime
    }

    async fn launch_nina_process(
        executable_path: &str,
        profile_id: Option<&str>,
    ) -> Result<(), DriverError> {
        if executable_path.is_empty() {
            return Err(DriverError::unreachable(
                "start NINA",
                "NINA is not running. Start it, or set its executable location in rig settings.",
            ));
        }
        if !is_safe_local_executable_path(executable_path)
            || !Path::new(executable_path)
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("NINA.exe"))
        {
            return Err(DriverError::refused(
                "start NINA",
                "NINA executablePath must point to a local NINA.exe binary.",
            ));
        }
        if let Some(pid) = profile_id {
            if !is_valid_nina_profile_id(pid) {
                return Err(DriverError::refused(
                    "start NINA",
                    "Invalid NINA profileId.",
                ));
            }
        }
        if !tokio::fs::metadata(executable_path)
            .await
            .is_ok_and(|m| m.is_file())
        {
            return Err(DriverError::not_configured(
                "start NINA",
                format!("NINA was not found at {executable_path}."),
            ));
        }
        let mut cmd = Command::new(executable_path);
        if let Some(pid) = profile_id {
            cmd.args(["--profileid", pid]);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);
        cmd.spawn().map_err(|err| {
            DriverError::unreachable("start NINA", format!("NINA could not be started: {err}"))
        })?;
        Ok(())
    }

    async fn ensure_connected_driver(
        &self,
        rig_id: Option<&str>,
        requested_start: bool,
        profile_id: Option<&str>,
    ) -> Result<(ObservatorySettings, RigConfig, Arc<RigRuntime>, Arc<dyn ObservatoryDriver>), DriverError> {
        let settings = self.load_settings().await?;
        let rig = Self::resolve_rig(&settings, rig_id)?.clone();
        let runtime = self.get_or_create_runtime(rig.id()).await;

        let initial_err = match self.connect_rig(&rig).await {
            Ok(driver) => return Ok((settings, rig, runtime, driver)),
            Err(err @ DriverError::Unreachable { .. }) => err,
            Err(other) => return Err(other),
        };

        let RigConfig::Nina {
            ref host,
            port,
            ref executable_path,
            profile_id: ref rig_profile_id,
            auto_start,
            ..
        } = rig
        else {
            if requested_start {
                return Err(DriverError::refused(
                    "start",
                    format!("{} rigs cannot be launched locally.", rig.provider().to_string().to_ascii_uppercase()),
                ));
            }
            return Err(initial_err);
        };

        let starting = Arc::clone(&runtime.starting);
        let _permit = starting.acquire().await.map_err(|_| {
            DriverError::unreachable("start NINA", "Failed acquiring launch lock.")
        })?;
        if let Ok(driver) = self.connect_rig(&rig).await {
            return Ok((settings, rig, runtime, driver));
        }
        if !is_local_host(host) {
            return Err(DriverError::unreachable(
                "start NINA",
                format!("Remote NINA host {host}:{port} is unreachable."),
            ));
        }
        if !requested_start && !auto_start {
            return Err(DriverError::unreachable(
                "start NINA",
                "NINA is not running. Start it, or enable auto-start on the rig.",
            ));
        }
        let chosen_profile = profile_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                let p = rig_profile_id.trim();
                if p.is_empty() { None } else { Some(p) }
            });
        Self::launch_nina_process(executable_path, chosen_profile).await?;

        let timeout = if requested_start || chosen_profile.is_some() {
            STARTUP_TIMEOUT
        } else {
            RUNNING_TIMEOUT
        };
        let deadline = tokio::time::Instant::now() + timeout;
        while tokio::time::Instant::now() < deadline {
            if let Ok(driver) = self.connect_rig(&rig).await {
                return Ok((settings, rig, runtime, driver));
            }
            tokio::time::sleep(STARTUP_POLL).await;
        }

        Err(DriverError::unreachable(
            "start",
            format!("NINA is running, but its Advanced API is not answering on port {port}."),
        ))
    }

    fn offline_hint(rig: &RigConfig, error: &DriverError) -> String {
        if matches!(error, DriverError::Unreachable { .. })
            && error.operation().starts_with("ping")
        {
            match rig {
                RigConfig::Nina { host, port, .. } => {
                    return format!("NINA is not running at {host}:{port}, or its Advanced API plugin is off.");
                }
                RigConfig::Ascom { base_url, .. } => {
                    return format!("ASCOM Alpaca server at {base_url} is unreachable.");
                }
                RigConfig::Indi { host, port, .. } => {
                    return format!("INDI server at {host}:{port} is unreachable.");
                }
                RigConfig::Simulator { .. } => {}
            }
        }
        error.detail().to_string()
    }

    pub async fn driver_status(&self, rig_id: Option<&str>) -> Result<DriverStatusEnvelope, DriverError> {
        let (settings, rig, runtime, driver) =
            self.ensure_connected_driver(rig_id, false, None).await?;
        let rigs: Vec<ObservatoryRigSummary> = settings.rigs.iter().map(Self::to_summary).collect();
        let (status_res, last_loaded, camera) = tokio::join!(
            driver.status(),
            async { runtime.loaded_sequence.lock().await.clone() },
            self.camera.pier_camera_status(&settings),
        );
        let mut status = status_res?;
        status.filters = self
            .resolve_and_remember_filters(&rig, &status.devices, &status.filters)
            .await;
        let loaded_sequence = resolve_loaded_sequence_name(status.sequence.as_ref(), last_loaded.as_ref());
        let saved_sequences = settings
            .sequences
            .iter()
            .filter(|seq| seq.rig_id.is_none() || seq.rig_id.as_deref() == Some(rig.id()))
            .map(|seq| seq.name.clone())
            .collect();
        Ok(DriverStatusEnvelope {
            inner: status,
            rig_id: rig.id().to_string(),
            rig_name: rig.name().to_string(),
            provider: rig.provider(),
            rigs,
            pier_camera: camera,
            saved_sequences,
            loaded_sequence,
        })
    }

    pub async fn status(&self, rig_id: Option<&str>) -> ObservatoryStatus {
        let Ok(settings) = self.load_settings().await else {
            return ObservatoryStatus {
                rig_id: None,
                rig_name: None,
                provider: None,
                rigs: Some(Vec::new()),
                capabilities: None,
                control: ObservatoryControlState::NotConfigured,
                devices: Vec::new(),
                mount: None,
                camera: None,
                filters: None,
                current_filter: None,
                flat_panel: None,
                focuser: None,
                filter_moving: None,
                rotator: None,
                safe: None,
                sequence: None,
                recent_images: None,
                image_queue: None,
                pier_camera: crate::types::ObservatoryPierCameraState {
                    state: crate::types::PierCameraStateKind::NotConfigured,
                    codec: None,
                    detail: None,
                },
                optics: None,
            };
        };
        let camera = self.camera.pier_camera_status(&settings).await;
        let rigs: Vec<ObservatoryRigSummary> = settings.rigs.iter().map(Self::to_summary).collect();
        if settings.rigs.is_empty() {
            return ObservatoryStatus {
                rig_id: None,
                rig_name: None,
                provider: None,
                rigs: Some(rigs),
                capabilities: None,
                control: ObservatoryControlState::NotConfigured,
                devices: Vec::new(),
                mount: None,
                camera: None,
                filters: None,
                current_filter: None,
                flat_panel: None,
                focuser: None,
                filter_moving: None,
                rotator: None,
                safe: None,
                sequence: None,
                recent_images: None,
                image_queue: None,
                pier_camera: camera,
                optics: None,
            };
        }
        let resolved = match Self::resolve_rig(&settings, rig_id) {
            Ok(r) => r.clone(),
            Err(err) => {
                return ObservatoryStatus {
                    rig_id: None,
                    rig_name: None,
                    provider: None,
                    rigs: Some(rigs),
                    capabilities: None,
                    control: ObservatoryControlState::Offline {
                        detail: err.detail().to_string(),
                    },
                    devices: Vec::new(),
                    mount: None,
                    camera: None,
                    filters: None,
                    current_filter: None,
                    flat_panel: None,
                    focuser: None,
                    filter_moving: None,
                    rotator: None,
                    safe: None,
                    sequence: None,
                    recent_images: None,
                    image_queue: None,
                    pier_camera: camera,
                    optics: None,
                };
            }
        };

        let runtime = self.get_or_create_runtime(resolved.id()).await;
        let driver = match self.connect_rig(&resolved).await {
            Ok(d) => d,
            Err(err) => {
                return ObservatoryStatus {
                    rig_id: Some(resolved.id().to_string()),
                    rig_name: Some(resolved.name().to_string()),
                    provider: Some(resolved.provider()),
                    rigs: Some(rigs),
                    capabilities: None,
                    control: ObservatoryControlState::Offline {
                        detail: Self::offline_hint(&resolved, &err),
                    },
                    devices: Vec::new(),
                    mount: None,
                    camera: None,
                    filters: None,
                    current_filter: None,
                    flat_panel: None,
                    focuser: None,
                    filter_moving: None,
                    rotator: None,
                    safe: None,
                    sequence: None,
                    recent_images: None,
                    image_queue: None,
                    pier_camera: camera,
                    optics: None,
                };
            }
        };

        let mut st = match driver.status().await {
            Ok(s) => s,
            Err(err) => {
                return ObservatoryStatus {
                    rig_id: Some(resolved.id().to_string()),
                    rig_name: Some(resolved.name().to_string()),
                    provider: Some(resolved.provider()),
                    rigs: Some(rigs),
                    capabilities: None,
                    control: ObservatoryControlState::Offline {
                        detail: Self::offline_hint(&resolved, &err),
                    },
                    devices: Vec::new(),
                    mount: None,
                    camera: None,
                    filters: None,
                    current_filter: None,
                    flat_panel: None,
                    focuser: None,
                    filter_moving: None,
                    rotator: None,
                    safe: None,
                    sequence: None,
                    recent_images: None,
                    image_queue: None,
                    pier_camera: camera,
                    optics: None,
                };
            }
        };
        st.filters = self
            .resolve_and_remember_filters(&resolved, &st.devices, &st.filters)
            .await;

        let (recent_images, image_queue) = if driver.capabilities().imaging {
            let (imgs, snap) = runtime.images.annotate(&st.recent_images).await;
            (Some(imgs), if st.recent_images.is_empty() { None } else { Some(snap) })
        } else {
            (Some(Vec::new()), None)
        };
        let last_loaded = runtime.loaded_sequence.lock().await.clone();
        let loaded_name = resolve_loaded_sequence_name(st.sequence.as_ref(), last_loaded.as_ref());

        ObservatoryStatus {
            rig_id: Some(resolved.id().to_string()),
            rig_name: Some(resolved.name().to_string()),
            provider: Some(resolved.provider()),
            rigs: Some(rigs),
            capabilities: Some(st.capabilities),
            control: ObservatoryControlState::Online { driver: st.driver },
            devices: st.devices,
            mount: Some(MountTelemetry {
                altitude_deg: st.mount.altitude_deg,
                azimuth_deg: st.mount.azimuth_deg,
                parked: st.mount.parked,
                tracking: st.mount.tracking,
                slewing: st.mount.slewing,
                at_home: st.mount.at_home,
            }),
            camera: Some(CameraTelemetry {
                temperature_c: st.camera.temperature_c,
                target_temperature_c: st.camera.target_temperature_c,
                cooler_on: st.camera.cooler_on,
                can_set_temperature: st.camera.can_set_temperature,
                cooler_power_pct: st.camera.cooler_power_pct,
                exposing: st.camera.exposing,
            }),
            filters: if st.filters.is_empty() { None } else { Some(st.filters) },
            current_filter: st.current_filter,
            flat_panel: st.flat_panel,
            focuser: st.focuser,
            filter_moving: st.filter_moving,
            rotator: st.rotator,
            safe: st.safe,
            sequence: st.sequence.map(|seq| SequenceStatus {
                running: seq.running,
                running_path: seq.running_path,
                loaded_name,
                steps: seq.steps,
            }),
            recent_images,
            image_queue,
            pier_camera: camera,
            optics: st.optics,
        }
    }

    pub async fn guiding(&self, rig_id: Option<&str>) -> Option<ObservatoryGuiding> {
        let settings = self.load_settings().await.ok()?;
        let rig = Self::resolve_rig(&settings, rig_id).ok()?;
        let driver = self.connect_rig(rig).await.ok()?;
        driver.guiding().await.ok().flatten()
    }

    pub async fn image(&self, index: usize, rig_id: Option<&str>, retry: bool) -> Result<ObservatoryImageResult, DriverError> {
        let settings = self.load_settings().await?;
        let rig = Self::resolve_rig(&settings, rig_id)?;
        let runtime = self.get_or_create_runtime(rig.id()).await;
        Ok(runtime.images.request(index, retry).await)
    }

    pub async fn targets(&self, query: TargetsQueryParams, rig_id: Option<&str>) -> Result<ObservatoryTargets, DriverError> {
        let settings = self.load_settings().await?;
        let rig = Self::resolve_rig(&settings, rig_id)?;
        let driver = match self.connect_rig(rig).await {
            Ok(d) => d,
            Err(err) => {
                return Ok(ObservatoryTargets {
                    evaluated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    dark: None,
                    moon: crate::types::MoonSummary {
                        illumination: 0.0,
                        altitude_deg: 0.0,
                    },
                    fov: None,
                    targets: Vec::new(),
                    total: 0,
                    problem: Some(Self::offline_hint(rig, &err)),
                });
            }
        };
        let status = match driver.status().await {
            Ok(s) => s,
            Err(err) => {
                return Ok(ObservatoryTargets {
                    evaluated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    dark: None,
                    moon: crate::types::MoonSummary {
                        illumination: 0.0,
                        altitude_deg: 0.0,
                    },
                    fov: None,
                    targets: Vec::new(),
                    total: 0,
                    problem: Some(Self::offline_hint(rig, &err)),
                });
            }
        };
        let Some(site) = status.site else {
            return Ok(ObservatoryTargets {
                evaluated_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                dark: None,
                moon: crate::types::MoonSummary {
                    illumination: 0.0,
                    altitude_deg: 0.0,
                },
                fov: None,
                targets: Vec::new(),
                total: 0,
                problem: Some("The rig's site location is unknown. Connect the mount or configure site coordinates.".to_string()),
            });
        };
        let fov = status
            .optics
            .as_ref()
            .map(|o| field_of_view(o.width_px, o.height_px, o.pixel_size_um, o.focal_length_mm));
        Ok(targets_up(TargetsQueryInput {
            site,
            at: chrono::Utc::now(),
            min_altitude_deg: query.min_altitude_deg.unwrap_or(30.0),
            fov,
            kinds: query.kinds,
            query: query.query,
            sort: query.sort,
            limit: query.limit.unwrap_or(24).clamp(1, 100),
        }))
    }

    pub async fn profiles(&self) -> Vec<NinaProfileSummary> {
        list_nina_profiles(self.discover_options.as_ref().and_then(|o| o.env.as_ref())).await
    }

    pub async fn detect(&self) -> Vec<String> {
        detect_nina_executables(self.discover_options.as_ref().and_then(|o| o.env.as_ref())).await
    }

    pub async fn discover(&self) -> Result<ObservatoryDiscoveryReport, String> {
        let settings = self.get_config().await?.observatory;
        let mut opts = self.discover_options.clone().unwrap_or_default();
        opts.existing_rigs = settings.rigs;
        Ok(discover_local_observatories(opts).await)
    }

    pub async fn auto_setup(&self, replace: bool) -> Result<ObservatoryAutoSetupResult, String> {
        let config = self.get_config().await?;
        let mut opts = self.discover_options.clone().unwrap_or_default();
        opts.existing_rigs = if replace {
            Vec::new()
        } else {
            config.observatory.rigs.clone()
        };
        let discovery = discover_local_observatories(opts).await;
        let (observatory, added) = merge_discovered_rigs(&config.observatory, &discovery, replace);
        if !added.is_empty() || replace {
            save_node_config(
                &self.base_dir,
                NodeServerConfig {
                    version: 1,
                    token: config.token,
                    observatory: observatory.clone(),
                },
            )
            .await?;
            self.prune_stale_indi_drivers(&observatory).await;
        }
        Ok(ObservatoryAutoSetupResult {
            observatory,
            added,
            discovery,
        })
    }

    pub async fn target(&self, name: &str) -> Result<Target, String> {
        resolve_target(name).await
    }

    pub async fn read_sequence(&self, rig_id: Option<&str>) -> Result<serde_json::Value, DriverError> {
        let (_, _, _, driver) = self.ensure_connected_driver(rig_id, false, None).await?;
        driver.read_sequence().await
    }

    pub async fn load_sequence_object(
        &self,
        sequence: ObservatorySequence,
        rig_id: Option<&str>,
        save: bool,
    ) -> Result<(ObservatorySequence, SessionOutline), DriverError> {
        sequence
            .validate()
            .map_err(|msg| DriverError::refused("load sequence", msg))?;
        let (_, rig, runtime, driver) = self.ensure_connected_driver(rig_id, false, None).await?;
        let outline = driver.load_sequence(&sequence, &rig.session()).await?;
        *runtime.loaded_sequence.lock().await = Some(LoadedSequenceRecord {
            name: sequence.name.clone(),
            target_name: sequence.target.name.clone(),
        });
        if save {
            let mut config = self
                .get_config()
                .await
                .map_err(|e| DriverError::not_configured("save sequence", e))?;
            config
                .observatory
                .sequences
                .retain(|s| s.name != sequence.name);
            config.observatory.sequences.push(sequence.clone());
            save_node_config(&self.base_dir, config)
                .await
                .map_err(|e| DriverError::not_configured("save sequence", e))?;
        }
        Ok((sequence, outline))
    }

    pub async fn run_sequence_direct(
        &self,
        action: SequenceRunAction,
        rig_id: Option<&str>,
    ) -> Result<(), DriverError> {
        let (_, _, _, driver) = self.ensure_connected_driver(rig_id, false, None).await?;
        if action == SequenceRunAction::Start {
            require_safe_conditions(&driver, "start sequence").await?;
        }
        driver.run_sequence(action).await
    }

    pub async fn sequence_command(
        &self,
        command: ObservatorySequenceCommand,
        rig_id: Option<&str>,
    ) -> Result<(), String> {
        match command {
            ObservatorySequenceCommand::Launch { profile_id } => {
                self.ensure_connected_driver(rig_id, true, profile_id.as_deref())
                    .await
                    .map(|_| ())
                    .map_err(|e| e.detail().to_string())
            }
            ObservatorySequenceCommand::Load { name } => {
                let settings = self.load_settings().await.map_err(|e| e.detail().to_string())?;
                let saved = settings
                    .sequences
                    .iter()
                    .find(|s| s.name == name)
                    .cloned()
                    .ok_or_else(|| format!("No saved sequence is named \"{name}\"."))?;
                let (_, rig, runtime, driver) = self
                    .ensure_connected_driver(rig_id, false, None)
                    .await
                    .map_err(|e| e.detail().to_string())?;
                driver
                    .load_sequence(&saved, &rig.session())
                    .await
                    .map_err(|e| e.detail().to_string())?;
                *runtime.loaded_sequence.lock().await = Some(LoadedSequenceRecord {
                    name: saved.name,
                    target_name: saved.target.name,
                });
                Ok(())
            }
            ObservatorySequenceCommand::Start => {
                self.run_sequence_direct(SequenceRunAction::Start, rig_id)
                    .await
                    .map_err(|e| e.detail().to_string())
            }
            ObservatorySequenceCommand::Stop => {
                self.run_sequence_direct(SequenceRunAction::Stop, rig_id)
                    .await
                    .map_err(|e| e.detail().to_string())
            }
        }
    }

    pub async fn mount_command(
        &self,
        action: MountAction,
        rig_id: Option<&str>,
    ) -> Result<String, DriverError> {
        let (_, _, _, driver) = self.ensure_connected_driver(rig_id, false, None).await?;
        if matches!(
            action,
            MountAction::Home | MountAction::Unpark | MountAction::Slew { .. }
        ) {
            require_safe_conditions(&driver, "move mount").await?;
        }
        driver.mount(action).await
    }

    pub async fn equipment_command(
        &self,
        command: ObservatoryEquipmentCommand,
        rig_id: Option<&str>,
    ) -> Result<Option<String>, String> {
        command.validate()?;
        let settings = self.load_settings().await.map_err(|e| e.detail().to_string())?;
        let rig = Self::resolve_rig(&settings, rig_id).map_err(|e| e.detail().to_string())?;
        if let ObservatoryEquipmentCommand::MountMove { direction } = command {
            let result = match direction {
                Some(direction) => {
                    self.hand_moves
                        .hold(rig.id(), direction, || async {
                            let driver = self.connect_rig(rig).await?;
                            require_safe_conditions(&driver, "move mount").await?;
                            Ok(driver)
                        })
                        .await
                }
                None => self.hand_moves.release(rig.id()).await,
            };
            return result.map(|()| None).map_err(|e| e.detail().to_string());
        }
        let driver = self.connect_rig(rig).await.map_err(|e| e.detail().to_string())?;
        if let Some(action) = equipment_command_requires_safety(&command) {
            require_safe_conditions(&driver, action)
                .await
                .map_err(|e| e.detail().to_string())?;
        }
        let msg = driver
            .equipment(command)
            .await
            .map_err(|e| e.detail().to_string())?;
        let trimmed = msg.trim().to_string();
        Ok(if trimmed.is_empty() { None } else { Some(trimmed) })
    }

    pub async fn camera_server(
        &self,
        action: ObservatoryCameraServerAction,
    ) -> Result<ObservatoryCameraServerStatus, String> {
        let settings = self.get_config().await?.observatory;
        Ok(self.camera.camera_server(action, &settings).await)
    }

    pub async fn watch_camera(&self) -> Result<CameraStreamSubscription, PierCameraError> {
        let settings = self.load_settings().await.map_err(|_| {
            PierCameraError::new(
                crate::camera::rtsp::PierCameraErrorReason::Unreachable,
                "Could not read node settings.",
            )
        })?;
        self.camera.watch_camera(&settings).await
    }

    pub async fn dispose(&self) {
        self.hand_moves.stop_all().await;
        self.camera.dispose().await;
        let mut cache = self.indi_cache.lock().await;
        for (_, entry) in cache.drain() {
            entry.driver.dispose().await;
        }
        let mut runtimes = self.runtimes.lock().await;
        for (_, rt) in runtimes.drain() {
            rt.images.dispose();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::planning::CameraSensor;
    use axum::{routing::get, Json, Router};
    use serde_json::{json, Map, Value};
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn remembers_filters_across_wheel_disconnect_and_updates_when_changed() {
        let wheel_connected = Arc::new(AtomicBool::new(true));
        let filters = Arc::new(std::sync::Mutex::new(vec![
            "L".to_string(),
            "R".to_string(),
            "G".to_string(),
            "B".to_string(),
            "Ha".to_string(),
            "OIII".to_string(),
            "SII".to_string(),
        ]));

        let wc = Arc::clone(&wheel_connected);
        let fl = Arc::clone(&filters);
        let app = Router::new()
            .route("/v2/api/version", get(|| async { Json(json!({ "Success": true, "Response": "3.1.2.0" })) }))
            .route("/v2/api/equipment/info", get(move || {
                let wc = Arc::clone(&wc);
                let fl = Arc::clone(&fl);
                async move {
                    let connected = wc.load(Ordering::Relaxed);
                    let avail: Vec<Value> = if connected {
                        fl.lock()
                            .unwrap()
                            .iter()
                            .enumerate()
                            .map(|(id, name)| json!({ "Name": name, "Id": id }))
                            .collect()
                    } else {
                        Vec::new()
                    };
                    let mut eq = Map::new();
                    for kind in [
                        "Mount",
                        "Camera",
                        "Focuser",
                        "FlatDevice",
                        "Rotator",
                        "Guider",
                        "Dome",
                        "Switch",
                        "WeatherData",
                        "SafetyMonitor",
                    ] {
                        eq.insert(kind.into(), json!({ "Connected": false }));
                    }
                    eq.insert(
                        "Mount".into(),
                        json!({
                            "Connected": true,
                            "Name": "AM5",
                            "RightAscension": 5.5,
                            "Declination": -5.4,
                            "Altitude": 45.0,
                            "Azimuth": 180.0,
                            "SiteLatitude": 33.4,
                            "SiteLongitude": -112.1,
                            "SiteElevation": 350.0,
                            "AtPark": false,
                            "TrackingEnabled": true,
                            "Slewing": false
                        }),
                    );
                    eq.insert(
                        "FilterWheel".into(),
                        json!({
                            "Connected": connected,
                            "Name": if connected { "EFW" } else { "" },
                            "AvailableFilters": avail
                        }),
                    );
                    Json(json!({ "Success": true, "Response": eq }))
                }
            }))
            .route("/v2/api/profile/show", get(|| async {
                Json(json!({
                    "Success": true,
                    "Response": {
                        "FilterWheelSettings": { "Id": "ASCOM.EFW.FilterWheel" },
                        "AstrometrySettings": { "Latitude": 33.4, "Longitude": -112.1, "Elevation": 350.0 }
                    }
                }))
            }))
            .route("/v2/api/sequence/json", get(|| async { Json(json!({ "Success": true, "Response": [] })) }))
            .route("/v2/api/image-history", get(|| async { Json(json!({ "Success": true, "Response": [] })) }));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let service = RigService::new(dir.path().to_path_buf(), None);
        let cfg = NodeServerConfig {
            version: 1,
            token: "test-token".into(),
            observatory: ObservatorySettings {
                rigs: vec![RigConfig::Nina {
                    id: "nina".into(),
                    name: "NINA".into(),
                    host: "127.0.0.1".into(),
                    port,
                    executable_path: String::new(),
                    profile_id: String::new(),
                    auto_start: false,
                    session: RigSessionConfig::default(),
                }],
                ..ObservatorySettings::default()
            },
        };
        save_node_config(dir.path(), cfg).await.unwrap();

        let expected_mono = vec![
            "L".to_string(),
            "R".to_string(),
            "G".to_string(),
            "B".to_string(),
            "Ha".to_string(),
            "OIII".to_string(),
            "SII".to_string(),
        ];
        let st1 = service.status(None).await;
        assert_eq!(st1.filters, Some(expected_mono.clone()));
        assert_eq!(service.rig_session(None).await.unwrap().known_filters, expected_mono);

        // Disconnect the filter wheel: status, driver_status, and night_plan still know its filters.
        wheel_connected.store(false, Ordering::Relaxed);
        let st2 = service.status(None).await;
        assert_eq!(st2.filters, Some(expected_mono.clone()));
        let drv = service.driver_status(None).await.unwrap();
        assert_eq!(drv.inner.filters, expected_mono);

        let report = service
            .night_plan(
                NightQuery {
                    target: Some("M42".into()),
                    from: Some(
                        chrono::DateTime::parse_from_rfc3339("2026-12-10T00:00:00Z")
                            .unwrap()
                            .with_timezone(&chrono::Utc),
                    ),
                    ..NightQuery::default()
                },
                None,
            )
            .await
            .unwrap();
        assert_eq!(report.sensor, Some(CameraSensor::Mono));
        assert_eq!(report.filters.len(), 7);
        let plan = report.plan.expect("night plan should allocate exposures");
        assert_ne!(plan.filter_set.as_deref(), Some("osc"));
        assert!(plan.exposures.iter().all(|e| e.filter.is_some() && e.count >= 1));

        // Reconnect with a changed filter set: remembered filters update immediately.
        let updated_filters = vec!["L-eXtreme".to_string(), "UV/IR Cut".to_string()];
        *filters.lock().unwrap() = updated_filters.clone();
        wheel_connected.store(true, Ordering::Relaxed);
        let st3 = service.status(None).await;
        assert_eq!(st3.filters, Some(updated_filters.clone()));
        assert_eq!(service.rig_session(None).await.unwrap().known_filters, updated_filters);
    }
}
