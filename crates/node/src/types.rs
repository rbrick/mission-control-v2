use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::planning::FilterRole;

pub const NINA_DEFAULT_API_PORT: u16 = 1888;
pub const INDI_DEFAULT_PORT: u16 = 7624;
pub const OBSERVATORY_CAMERA_STREAM_PATH: &str = "/ws/observatory/camera";
pub const OBSERVATORY_CAMERA_TIMESCALE: u32 = 90_000;

fn default_nina_host() -> String {
    "127.0.0.1".to_string()
}

fn default_nina_port() -> u16 {
    NINA_DEFAULT_API_PORT
}

fn default_indi_port() -> u16 {
    INDI_DEFAULT_PORT
}

fn default_true() -> bool {
    true
}

fn default_astrocam_exe() -> String {
    "astrocam-rtsp".to_string()
}

/// astrocam-rtsp's own defaults; the pier camera's gain in the vendor's units.
pub const DEFAULT_CAMERA_GAIN: i64 = 100;
pub const MAX_CAMERA_GAIN: i64 = 1000;
/// The longest exposure auto-exposure may reach at night, in milliseconds.
pub const DEFAULT_CAMERA_MAX_EXPOSURE_MS: u64 = 5_000;
pub const MIN_CAMERA_MAX_EXPOSURE_MS: u64 = 100;
pub const MAX_CAMERA_MAX_EXPOSURE_MS: u64 = 60_000;

fn default_camera_gain() -> i64 {
    DEFAULT_CAMERA_GAIN
}

fn default_camera_max_exposure_ms() -> u64 {
    DEFAULT_CAMERA_MAX_EXPOSURE_MS
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObservatoryProviderKind {
    Nina,
    Ascom,
    Indi,
    Simulator,
}

impl std::fmt::Display for ObservatoryProviderKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Nina => f.write_str("nina"),
            Self::Ascom => f.write_str("ascom"),
            Self::Indi => f.write_str("indi"),
            Self::Simulator => f.write_str("simulator"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryCapabilities {
    pub manual_control: bool,
    pub sequencing: bool,
    pub guiding: bool,
    pub imaging: bool,
    pub profiles: bool,
    pub launch: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryCameraStreamReady {
    #[serde(rename = "type")]
    pub kind: String,
    pub version: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
    pub timescale: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeviceKind {
    Mount,
    Camera,
    FilterWheel,
    Focuser,
    Rotator,
    Guider,
    Dome,
    FlatPanel,
    Switch,
    Weather,
    SafetyMonitor,
}

impl DeviceKind {
    pub const ALL: [DeviceKind; 11] = [
        Self::Mount,
        Self::Camera,
        Self::FilterWheel,
        Self::Focuser,
        Self::Rotator,
        Self::Guider,
        Self::Dome,
        Self::FlatPanel,
        Self::Switch,
        Self::Weather,
        Self::SafetyMonitor,
    ];

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Mount => "mount",
            Self::Camera => "camera",
            Self::FilterWheel => "filterWheel",
            Self::Focuser => "focuser",
            Self::Rotator => "rotator",
            Self::Guider => "guider",
            Self::Dome => "dome",
            Self::FlatPanel => "flatPanel",
            Self::Switch => "switch",
            Self::Weather => "weather",
            Self::SafetyMonitor => "safetyMonitor",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceState {
    pub kind: DeviceKind,
    pub connected: bool,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryPierCameraState {
    pub state: PierCameraStateKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PierCameraStateKind {
    NotConfigured,
    Online,
    Offline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObservatoryImagePreviewState {
    Idle,
    Queued,
    Processing,
    Ready,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum ObservatoryImageResult {
    Ready {
        #[serde(rename = "jpegBase64")]
        jpeg_base64: String,
    },
    Queued {
        #[serde(rename = "queuePosition")]
        queue_position: i64,
        #[serde(rename = "queueLength")]
        queue_length: i64,
    },
    Processing {
        #[serde(rename = "queuePosition")]
        queue_position: i64,
        #[serde(rename = "queueLength")]
        queue_length: i64,
    },
    Failed {
        detail: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryRigSummary {
    pub id: String,
    pub name: String,
    pub provider: ObservatoryProviderKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state")]
pub enum ObservatoryControlState {
    #[serde(rename = "notConfigured")]
    NotConfigured,
    #[serde(rename = "offline")]
    Offline { detail: String },
    #[serde(rename = "online")]
    Online { driver: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MountTelemetry {
    pub altitude_deg: f64,
    pub azimuth_deg: f64,
    pub parked: bool,
    pub tracking: bool,
    pub slewing: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_home: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraTelemetry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature_c: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_temperature_c: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooler_on: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_set_temperature: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooler_power_pct: Option<f64>,
    pub exposing: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FlatCoverState {
    Open,
    Closed,
    Moving,
    Error,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlatPanelStatus {
    pub cover_state: FlatCoverState,
    pub light_on: bool,
    pub brightness: f64,
    pub min_brightness: f64,
    pub max_brightness: f64,
    pub supports_open_close: bool,
    pub supports_on_off: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FocuserStatus {
    pub position: i64,
    pub moving: bool,
    /// Suggested fine and coarse steps, from the rig's settings or the NINA profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_sizes: Option<FocuserStepSizes>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FocuserStepSizes {
    pub fine: i64,
    pub coarse: i64,
}

/// Mechanical angle is what the rotator reports by itself; a sky angle needs a plate solve.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotatorStatus {
    pub mechanical_position_deg: f64,
    pub moving: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequenceStatus {
    pub running: bool,
    pub running_path: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loaded_name: Option<String>,
    /// The loaded sequence as a flat list of steps, in run order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub steps: Vec<SequenceStep>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SequenceStepState {
    Pending,
    Running,
    Done,
    Failed,
    Skipped,
}

/// One step of the loaded sequence, named for people ("Cool camera to -10 °C").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequenceStep {
    pub name: String,
    pub state: SequenceStepState,
    /// The part of the night the step belongs to: "Start", "Targets" or "End" for NINA.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub area: Option<String>,
    /// Frames taken so far, for a capture step.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed: Option<u32>,
    /// Frames the capture step will take.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotatedRecentImage {
    pub index: usize,
    pub image_type: String,
    pub taken_at: String,
    pub target_name: String,
    pub filter: String,
    pub exposure_sec: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hfr: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stars: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_state: Option<ObservatoryImagePreviewState>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageQueueSnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub processing_index: Option<usize>,
    pub queued_indices: Vec<usize>,
    pub ready_count: usize,
    pub failed_count: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Optics {
    pub width_px: f64,
    pub height_px: f64,
    pub pixel_size_um: f64,
    pub focal_length_mm: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Site {
    pub latitude_deg: f64,
    pub longitude_deg: f64,
    pub elevation_m: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryStatus {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rig_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rig_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<ObservatoryProviderKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rigs: Option<Vec<ObservatoryRigSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<ObservatoryCapabilities>,
    pub control: ObservatoryControlState,
    pub devices: Vec<DeviceState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mount: Option<MountTelemetry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera: Option<CameraTelemetry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filters: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_filter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flat_panel: Option<FlatPanelStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focuser: Option<FocuserStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter_moving: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotator: Option<RotatorStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safe: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sequence: Option<SequenceStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recent_images: Option<Vec<AnnotatedRecentImage>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_queue: Option<ImageQueueSnapshot>,
    pub pier_camera: ObservatoryPierCameraState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub optics: Option<Optics>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuideStep {
    pub ra_arcsec: f64,
    pub dec_arcsec: f64,
    pub dither: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuideRms {
    pub ra: f64,
    pub dec: f64,
    pub total: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryGuiding {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    pub pixel_scale: f64,
    pub steps: Vec<GuideStep>,
    pub rms_arcsec: GuideRms,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObservatoryCameraDriverKind {
    Usb,
    Zwo,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryCameraDevice {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver: Option<ObservatoryCameraDriverKind>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObservatoryCameraServerAction {
    Status,
    Start,
    Stop,
    Download,
    Devices,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryCameraServerStatus {
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub devices: Option<Vec<ObservatoryCameraDevice>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum ObservatorySequenceCommand {
    Load {
        name: String,
    },
    Start,
    Stop,
    Launch {
        #[serde(rename = "profileId", skip_serializing_if = "Option::is_none")]
        profile_id: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceConnectionAction {
    Connect,
    Disconnect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MountManualAction {
    Home,
    Park,
    Unpark,
    Stop,
    TrackingOn,
    TrackingOff,
}

/// Which way a hand move pushes the mount: east/west on the RA axis, north/south on Dec.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MoveDirection {
    North,
    South,
    East,
    West,
}

impl MoveDirection {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::North => "north",
            Self::South => "south",
            Self::East => "east",
            Self::West => "west",
        }
    }

    /// True for east/west, which turn the RA (primary) axis.
    pub fn is_ra(self) -> bool {
        matches!(self, Self::East | Self::West)
    }

    /// The sign of the axis rate, matching NINA's own buttons: east and north are positive.
    pub fn sign(self) -> f64 {
        match self {
            Self::North | Self::East => 1.0,
            Self::South | Self::West => -1.0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum CameraManualCommand {
    Capture {
        #[serde(rename = "durationSec")]
        duration_sec: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        gain: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        solve: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        save: Option<bool>,
    },
    Abort,
    Cool {
        #[serde(rename = "temperatureC")]
        temperature_c: f64,
    },
    Warm,
    /// Turns the cooler off now instead of warming gradually.
    CoolerOff,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum FilterWheelManualCommand {
    Select { filter: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum FlatPanelManualCommand {
    OpenCover,
    CloseCover,
    LightOn,
    LightOff,
    SetBrightness { brightness: i64 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum FocuserManualCommand {
    Autofocus,
    CancelAutofocus,
    Stop,
    Move { position: i64 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum GuiderManualCommand {
    Start {
        #[serde(skip_serializing_if = "Option::is_none")]
        calibrate: Option<bool>,
    },
    Stop,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum RotatorManualCommand {
    Move {
        #[serde(rename = "mechanicalDeg")]
        mechanical_deg: f64,
    },
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DomeManualAction {
    Open,
    Close,
    Park,
    Home,
    Stop,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "target", rename_all = "camelCase")]
pub enum ObservatoryEquipmentCommand {
    Device {
        kind: DeviceKind,
        action: DeviceConnectionAction,
    },
    Mount {
        action: MountManualAction,
    },
    /// A hold-to-move heartbeat. The app resends it while the button is held and the node
    /// stops the mount when the heartbeats stop. No direction means "stop now".
    MountMove {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        direction: Option<MoveDirection>,
    },
    Camera {
        #[serde(flatten)]
        command: CameraManualCommand,
    },
    FilterWheel {
        #[serde(flatten)]
        command: FilterWheelManualCommand,
    },
    FlatPanel {
        #[serde(flatten)]
        command: FlatPanelManualCommand,
    },
    Focuser {
        #[serde(flatten)]
        command: FocuserManualCommand,
    },
    Guider {
        #[serde(flatten)]
        command: GuiderManualCommand,
    },
    Rotator {
        #[serde(flatten)]
        command: RotatorManualCommand,
    },
    Dome {
        action: DomeManualAction,
    },
}

impl ObservatoryEquipmentCommand {
    pub fn validate(&self) -> Result<(), String> {
        match self {
            Self::Camera {
                command: CameraManualCommand::Capture { duration_sec, gain, .. },
            } => {
                if !duration_sec.is_finite() || *duration_sec <= 0.0 {
                    return Err("Capture durationSec must be > 0.".to_string());
                }
                if let Some(g) = gain {
                    if *g < 0 {
                        return Err("Camera gain must be >= 0.".to_string());
                    }
                }
            }
            Self::Camera {
                command: CameraManualCommand::Cool { temperature_c },
            } => {
                if !temperature_c.is_finite() || !(-50.0..=30.0).contains(temperature_c) {
                    return Err("Camera temperatureC must be between -50 and 30.".to_string());
                }
            }
            Self::FilterWheel {
                command: FilterWheelManualCommand::Select { filter },
            } => {
                if filter.is_empty() {
                    return Err("Filter name must not be empty.".to_string());
                }
            }
            Self::FlatPanel {
                command: FlatPanelManualCommand::SetBrightness { brightness },
            } => {
                if *brightness < 0 {
                    return Err("Flat panel brightness must be >= 0.".to_string());
                }
            }
            Self::Focuser {
                command: FocuserManualCommand::Move { position },
            } => {
                if *position < 0 {
                    return Err("Focuser position must be >= 0.".to_string());
                }
            }
            Self::Rotator {
                command: RotatorManualCommand::Move { mechanical_deg },
            } => {
                if !mechanical_deg.is_finite() || !(0.0..=360.0).contains(mechanical_deg) {
                    return Err("Rotator mechanicalDeg must be between 0 and 360.".to_string());
                }
            }
            _ => {}
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    pub name: String,
    pub ra_deg: f64,
    pub dec_deg: f64,
}

impl Target {
    pub fn validate(&self) -> Result<(), String> {
        if !self.ra_deg.is_finite() || !(0.0..=360.0).contains(&self.ra_deg) {
            return Err("raDeg must be between 0 and 360.".to_string());
        }
        if !self.dec_deg.is_finite() || !(-90.0..=90.0).contains(&self.dec_deg) {
            return Err("decDeg must be between -90 and 90.".to_string());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum MountPayload {
    Home,
    Park,
    Unpark,
    Stop,
    Slew {
        target: Target,
        #[serde(skip_serializing_if = "Option::is_none")]
        center: Option<bool>,
    },
}

/// One fixed step of a session's startup, teardown or unsafe handling. Which steps run, and in
/// what order, comes from [`crate::session::resolve_session`], never from the sequence itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ObservatorySessionStep {
    ConnectAll,
    DisconnectAll,
    WaitUntilSafe,
    FindHome,
    Park,
    Unpark,
    FlatLightOff,
    OpenCover,
    CloseCover,
    DisconnectFlatPanel,
    ConnectFlatPanel,
    Cool,
    Warm,
    StopGuiding,
    StopTracking,
}

/// Where the mount goes at the start or end of a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MountPosition {
    #[default]
    Home,
    Park,
    None,
}

/// How a rig runs every night, independent of the target. It is stored on the rig so every
/// sequence built for it starts, waits and tears down the same way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RigSessionConfig {
    /// Find home or park once the rig is safe, before cooling. `none` leaves the mount alone.
    pub start_position: MountPosition,
    /// Where the mount goes when imaging ends, and when the safety monitor turns unsafe.
    pub end_position: MountPosition,
    /// Camera setpoint in °C; `None` skips cooling and warming.
    pub cool_to_c: Option<i32>,
    pub warm_at_end: bool,
    /// Disconnect all equipment as the final teardown step.
    pub disconnect_at_end: bool,
    /// Wait for astronomical dusk before imaging and stop at astronomical dawn.
    pub wait_for_dark: bool,
    /// Wait for the target to climb above `min_altitude_deg` and stop when it sinks below.
    pub wait_for_target: bool,
    pub min_altitude_deg: u32,
    /// Guide when NINA has a guider. Turn off for an imaging-only NINA instance that runs next
    /// to a guiding one.
    pub guide: bool,
    /// Dither every N frames while guiding; 0 turns dithering off.
    pub dither_every: u32,
    pub autofocus: bool,
    /// Plate-solve and center (rotating to the framing angle) instead of a plain slew.
    pub center: bool,
    /// Exposure used when a sequence doesn't give one.
    pub exposure_sec: u32,
    /// Roles for filters whose names don't say what they are, keyed by filter name.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub filter_roles: BTreeMap<String, FilterRole>,
    /// Last-known filter names in wheel slot order, updated whenever the wheel reports filters.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub known_filters: Vec<String>,
}

impl Default for RigSessionConfig {
    fn default() -> Self {
        Self {
            start_position: MountPosition::Home,
            end_position: MountPosition::Park,
            cool_to_c: Some(-10),
            warm_at_end: true,
            disconnect_at_end: true,
            wait_for_dark: true,
            wait_for_target: true,
            min_altitude_deg: 30,
            guide: true,
            dither_every: 3,
            autofocus: true,
            center: true,
            exposure_sec: 300,
            filter_roles: BTreeMap::new(),
            known_filters: Vec::new(),
        }
    }
}

impl RigSessionConfig {
    pub fn normalize(&mut self) {
        self.known_filters = self
            .known_filters
            .drain(..)
            .map(|f| f.trim().to_string())
            .filter(|f| !f.is_empty())
            .collect();
    }

    pub fn validate(&self) -> Result<(), String> {
        if let Some(cool) = self.cool_to_c {
            if !(-50..=30).contains(&cool) {
                return Err("session.coolToC must be between -50 and 30.".to_string());
            }
        }
        if self.min_altitude_deg > 90 {
            return Err("session.minAltitudeDeg must be between 0 and 90.".to_string());
        }
        if self.exposure_sec == 0 {
            return Err("session.exposureSec must be at least 1.".to_string());
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequenceTarget {
    pub name: String,
    pub ra_deg: f64,
    pub dec_deg: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position_angle_deg: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SequenceExposure {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter: Option<String>,
    pub exposure_sec: f64,
    pub count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gain: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binning: Option<u32>,
}

/// What to image: target, framing and exposures. Everything else about the night (startup,
/// waits, cooling, guiding, teardown) comes from the rig's [`RigSessionConfig`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatorySequence {
    pub name: String,
    pub target: SequenceTarget,
    pub exposures: Vec<SequenceExposure>,
    /// Overrides the rig's dither interval for this target; 0 turns dithering off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dither_every: Option<u32>,
    /// Overrides the rig's minimum altitude for this target.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_altitude_deg: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rig_id: Option<String>,
}

impl ObservatorySequence {
    pub fn validate(&self) -> Result<(), String> {
        if self.name.trim().is_empty() {
            return Err("Sequence name must not be empty.".to_string());
        }
        if self.target.name.trim().is_empty() {
            return Err("Sequence target name must not be empty.".to_string());
        }
        if !(0.0..=360.0).contains(&self.target.ra_deg) {
            return Err("Sequence target raDeg must be between 0 and 360.".to_string());
        }
        if !(-90.0..=90.0).contains(&self.target.dec_deg) {
            return Err("Sequence target decDeg must be between -90 and 90.".to_string());
        }
        if let Some(pa) = self.target.position_angle_deg {
            if !(0.0..=360.0).contains(&pa) {
                return Err("positionAngleDeg must be between 0 and 360.".to_string());
            }
        }
        if self.exposures.is_empty() {
            return Err("Sequence must have at least one exposure row.".to_string());
        }
        for exp in &self.exposures {
            if let Some(filter) = &exp.filter {
                if filter.trim().is_empty() {
                    return Err("Exposure filter name must not be empty when set.".to_string());
                }
            }
            if !exp.exposure_sec.is_finite() || exp.exposure_sec <= 0.0 {
                return Err("Exposure exposureSec must be > 0.".to_string());
            }
            if exp.count < 1 {
                return Err("Exposure count must be >= 1.".to_string());
            }
            if let Some(binning) = exp.binning {
                if !(1..=4).contains(&binning) {
                    return Err("Exposure binning must be between 1 and 4.".to_string());
                }
            }
        }
        if let Some(alt) = self.min_altitude_deg {
            if !(0.0..=90.0).contains(&alt) {
                return Err("minAltitudeDeg must be between 0 and 90.".to_string());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AscomDeviceMap {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub telescope: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter_wheel: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focuser: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rotator: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dome: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cover_calibrator: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safety_monitor: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub switch: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observing_conditions: Option<u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndiDeviceMap {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mount: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub camera: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter_wheel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focuser: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rotator: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dome: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flat_panel: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weather: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safety_monitor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "provider", rename_all = "lowercase")]
pub enum RigConfig {
    Nina {
        id: String,
        name: String,
        #[serde(default = "default_nina_host")]
        host: String,
        #[serde(default = "default_nina_port")]
        port: u16,
        #[serde(rename = "executablePath", default)]
        executable_path: String,
        #[serde(rename = "profileId", default)]
        profile_id: String,
        #[serde(rename = "autoStart", default = "default_true")]
        auto_start: bool,
        #[serde(default)]
        session: RigSessionConfig,
    },
    Ascom {
        id: String,
        name: String,
        #[serde(rename = "baseUrl")]
        base_url: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        devices: Option<AscomDeviceMap>,
    },
    Indi {
        id: String,
        name: String,
        host: String,
        #[serde(default = "default_indi_port")]
        port: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        devices: Option<IndiDeviceMap>,
        #[serde(skip_serializing_if = "Option::is_none")]
        session: Option<RigSessionConfig>,
    },
    /// A pretend rig that lives inside the node, for trying the app without hardware.
    Simulator {
        id: String,
        name: String,
        /// Share of commands that go wrong on purpose, 0 to 100.
        #[serde(rename = "failPercent", default)]
        fail_percent: u8,
    },
}

pub fn is_valid_host(host: &str) -> bool {
    let trimmed = host.trim();
    if trimmed.is_empty() || trimmed.len() > 253 {
        return false;
    }
    if trimmed.starts_with('[') && trimmed.ends_with(']') {
        return trimmed[1..trimmed.len() - 1]
            .parse::<std::net::Ipv6Addr>()
            .is_ok();
    }
    if trimmed.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    !trimmed.starts_with('-')
        && !trimmed.starts_with('.')
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
}

pub fn is_valid_http_base_url(raw: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(raw.trim()) else {
        return false;
    };
    matches!(parsed.scheme(), "http" | "https")
        && parsed.host_str().is_some_and(|h| !h.is_empty())
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.query().is_none()
        && parsed.fragment().is_none()
}

impl RigConfig {
    pub fn id(&self) -> &str {
        match self {
            Self::Nina { id, .. } | Self::Ascom { id, .. } | Self::Indi { id, .. } | Self::Simulator { id, .. } => id,
        }
    }

    pub fn name(&self) -> &str {
        match self {
            Self::Nina { name, .. } | Self::Ascom { name, .. } | Self::Indi { name, .. } | Self::Simulator { name, .. } => name,
        }
    }

    pub fn provider(&self) -> ObservatoryProviderKind {
        match self {
            Self::Nina { .. } => ObservatoryProviderKind::Nina,
            Self::Ascom { .. } => ObservatoryProviderKind::Ascom,
            Self::Indi { .. } => ObservatoryProviderKind::Indi,
            Self::Simulator { .. } => ObservatoryProviderKind::Simulator,
        }
    }

    /// The session settings sequences on this rig are built from. Only NINA sequences, so the
    /// other providers get the defaults.
    pub fn session(&self) -> RigSessionConfig {
        match self {
            Self::Nina { session, .. } => session.clone(),
            Self::Indi { session, .. } => session.clone().unwrap_or_default(),
            _ => RigSessionConfig::default(),
        }
    }

    pub fn with_id(&self, new_id: String) -> Self {
        let mut cloned = self.clone();
        match &mut cloned {
            Self::Nina { id, .. } | Self::Ascom { id, .. } | Self::Indi { id, .. } | Self::Simulator { id, .. } => *id = new_id,
        }
        cloned
    }

    pub fn normalize_and_validate(&mut self) -> Result<(), String> {
        match self {
            Self::Nina {
                id,
                name,
                host,
                port,
                executable_path,
                profile_id,
                session,
                ..
            } => {
                session.normalize();
                session.validate()?;
                *id = id.trim().to_string();
                *name = name.trim().to_string();
                *host = host.trim().to_string();
                *executable_path = executable_path.trim().to_string();
                *profile_id = profile_id.trim().to_string();
                if id.is_empty() || name.is_empty() || !is_valid_host(host) || *port == 0 {
                    return Err("Invalid NINA rig config.".to_string());
                }
            }
            Self::Ascom { id, name, base_url, .. } => {
                *id = id.trim().to_string();
                *name = name.trim().to_string();
                *base_url = base_url.trim().trim_end_matches('/').to_string();
                if id.is_empty() || name.is_empty() || !is_valid_http_base_url(base_url) {
                    return Err("Invalid ASCOM rig config.".to_string());
                }
            }
            Self::Indi { id, name, host, port, session, .. } => {
                if let Some(session) = session {
                    session.normalize();
                    session.validate()?;
                }
                *id = id.trim().to_string();
                *name = name.trim().to_string();
                *host = host.trim().to_string();
                if id.is_empty() || name.is_empty() || !is_valid_host(host) || *port == 0 {
                    return Err("Invalid INDI rig config.".to_string());
                }
            }
            Self::Simulator { id, name, fail_percent } => {
                *id = id.trim().to_string();
                *name = name.trim().to_string();
                if id.is_empty() || name.is_empty() || *fail_percent > 100 {
                    return Err("Invalid simulator rig config.".to_string());
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CameraServerMode {
    #[serde(rename = "zwo")]
    Zwo,
    #[serde(rename = "test-pattern")]
    TestPattern,
    #[serde(rename = "usb")]
    Usb,
}

impl Default for CameraServerMode {
    fn default() -> Self {
        Self::Zwo
    }
}

impl CameraServerMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Zwo => "zwo",
            Self::TestPattern => "test-pattern",
            Self::Usb => "usb",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraServerConfig {
    #[serde(default = "default_astrocam_exe")]
    pub executable_path: String,
    #[serde(default)]
    pub camera: CameraServerMode,
    #[serde(default)]
    pub sdk_path: String,
    #[serde(default)]
    pub device_id: String,
    #[serde(default = "default_true")]
    pub auto_white_balance: bool,
    #[serde(default = "default_camera_gain")]
    pub gain: i64,
    #[serde(default = "default_camera_max_exposure_ms")]
    pub max_exposure_ms: u64,
    #[serde(default = "default_true")]
    pub auto_exposure: bool,
}

impl Default for CameraServerConfig {
    fn default() -> Self {
        Self {
            executable_path: default_astrocam_exe(),
            camera: CameraServerMode::Zwo,
            sdk_path: String::new(),
            device_id: String::new(),
            auto_white_balance: true,
            gain: DEFAULT_CAMERA_GAIN,
            max_exposure_ms: DEFAULT_CAMERA_MAX_EXPOSURE_MS,
            auto_exposure: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatorySettings {
    #[serde(default)]
    pub rigs: Vec<RigConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_rig_id: Option<String>,
    #[serde(default)]
    pub pier_camera_rtsp_url: String,
    #[serde(default)]
    pub camera_server: CameraServerConfig,
    #[serde(default)]
    pub sequences: Vec<ObservatorySequence>,
    /// Install new releases of this node on its own (never while a rig is imaging).
    #[serde(default = "default_true")]
    pub auto_update: bool,
}

impl Default for ObservatorySettings {
    fn default() -> Self {
        Self {
            rigs: Vec::new(),
            default_rig_id: None,
            pier_camera_rtsp_url: String::new(),
            camera_server: CameraServerConfig::default(),
            sequences: Vec::new(),
            auto_update: true,
        }
    }
}

impl ObservatorySettings {
    pub fn normalize_and_validate(&mut self) -> Result<(), String> {
        for rig in &mut self.rigs {
            rig.normalize_and_validate()?;
        }
        if let Some(default_id) = self.default_rig_id.as_mut() {
            let trimmed = default_id.trim().to_string();
            if trimmed.is_empty() {
                return Err("defaultRigId must not be empty.".to_string());
            }
            *default_id = trimmed;
        }
        self.pier_camera_rtsp_url = self.pier_camera_rtsp_url.trim().to_string();
        self.camera_server.executable_path = self.camera_server.executable_path.trim().to_string();
        self.camera_server.sdk_path = self.camera_server.sdk_path.trim().to_string();
        self.camera_server.device_id = self.camera_server.device_id.trim().to_string();
        self.camera_server.gain = self.camera_server.gain.clamp(0, MAX_CAMERA_GAIN);
        self.camera_server.max_exposure_ms = self
            .camera_server
            .max_exposure_ms
            .clamp(MIN_CAMERA_MAX_EXPOSURE_MS, MAX_CAMERA_MAX_EXPOSURE_MS);
        for seq in &self.sequences {
            seq.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiscoveredRigStatus {
    Online,
    Installed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NinaProfileSummary {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryDiscoveredRig {
    pub rig: RigConfig,
    pub status: DiscoveredRigStatus,
    pub detail: String,
    pub already_configured: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryNinaDetection {
    pub executables: Vec<String>,
    pub profiles: Vec<NinaProfileSummary>,
    pub plugin_installed: bool,
    pub running_ports: Vec<u16>,
    pub configured_ports: Vec<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryDiscoveryReport {
    pub rigs: Vec<ObservatoryDiscoveredRig>,
    pub nina: ObservatoryNinaDetection,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryAutoSetupResult {
    pub observatory: ObservatorySettings,
    pub added: Vec<RigConfig>,
    pub discovery: ObservatoryDiscoveryReport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ObservatoryTargetKind {
    Galaxy,
    OpenCluster,
    GlobularCluster,
    ClusterNebula,
    Planetary,
    Emission,
    Reflection,
    Nebula,
    Dark,
    Snr,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObservatoryTargetSort {
    Best,
    Altitude,
    Size,
    Time,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryTargetCandidate {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub kind: ObservatoryTargetKind,
    pub ra_deg: f64,
    pub dec_deg: f64,
    pub major_arcmin: f64,
    pub minor_arcmin: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub magnitude: Option<f64>,
    pub aliases: Vec<String>,
    pub altitude_deg: f64,
    pub azimuth_deg: f64,
    pub minutes_up: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fill: Option<f64>,
    pub moon_separation_deg: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DarkWindowIso {
    pub start: String,
    pub end: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoonSummary {
    pub illumination: f64,
    pub altitude_deg: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FovSummary {
    pub width_deg: f64,
    pub height_deg: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservatoryTargets {
    pub evaluated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dark: Option<DarkWindowIso>,
    pub moon: MoonSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fov: Option<FovSummary>,
    pub targets: Vec<ObservatoryTargetCandidate>,
    pub total: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentProviderKind {
    Claude,
    Codex,
    Opencode,
    Gemini,
    Antigravity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProviderStatus {
    pub id: AgentProviderKind,
    pub name: String,
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub authenticated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_method: Option<String>,
    pub login_command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentLoginSessionState {
    Pending,
    Succeeded,
    Failed,
    Canceled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLoginSession {
    pub id: String,
    pub provider: AgentProviderKind,
    pub state: AgentLoginSessionState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_url: Option<String>,
    pub output: String,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPromptRequest {
    pub provider: AgentProviderKind,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rig_id: Option<String>,
    /// The provider's own conversation id from an earlier reply, to continue that conversation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Earlier turns, for providers whose CLI cannot resume a conversation by id.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<AgentChatTurn>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentChatRole {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentChatTurn {
    pub role: AgentChatRole,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPromptResponse {
    pub provider: AgentProviderKind,
    pub reply: String,
    pub duration_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// One line of a streamed agent turn (NDJSON).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AgentStreamEvent {
    /// Reply text as it is written; text before a tool call may be superseded by `done`.
    Text { text: String },
    Tool { name: String },
    Done {
        reply: String,
        #[serde(rename = "sessionId", default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(rename = "durationMs")]
        duration_ms: u64,
    },
    Error { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeHealthResponse {
    pub ok: bool,
    pub version: String,
    pub rigs: Vec<ObservatoryRigSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub web_served: Option<bool>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_update_is_on_unless_turned_off() {
        let old: ObservatorySettings = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(old.auto_update);
        assert!(ObservatorySettings::default().auto_update);
        let off: ObservatorySettings =
            serde_json::from_value(serde_json::json!({ "autoUpdate": false })).unwrap();
        assert!(!off.auto_update);
    }

    #[test]
    fn camera_exposure_defaults_and_limits() {
        let old: ObservatorySettings =
            serde_json::from_value(serde_json::json!({ "cameraServer": { "camera": "zwo" } })).unwrap();
        assert_eq!(old.camera_server.gain, DEFAULT_CAMERA_GAIN);
        assert_eq!(old.camera_server.max_exposure_ms, DEFAULT_CAMERA_MAX_EXPOSURE_MS);

        let mut wild: ObservatorySettings = serde_json::from_value(serde_json::json!({
            "cameraServer": { "gain": 5000, "maxExposureMs": 1 }
        }))
        .unwrap();
        wild.normalize_and_validate().unwrap();
        assert_eq!(wild.camera_server.gain, MAX_CAMERA_GAIN);
        assert_eq!(wild.camera_server.max_exposure_ms, MIN_CAMERA_MAX_EXPOSURE_MS);
    }

    #[test]
    fn round_trips_equipment_commands_and_rigs() {
        let samples = vec![
            serde_json::json!({"target": "mount", "action": "home"}),
            serde_json::json!({"target": "camera", "action": "capture", "durationSec": 5.0, "gain": 100, "save": true}),
            serde_json::json!({"target": "camera", "action": "cool", "temperatureC": -10.0}),
            serde_json::json!({"target": "filterWheel", "action": "select", "filter": "Ha"}),
            serde_json::json!({"target": "focuser", "action": "move", "position": 1200}),
            serde_json::json!({"target": "flatPanel", "action": "setBrightness", "brightness": 50}),
            serde_json::json!({"target": "guider", "action": "start", "calibrate": true}),
            serde_json::json!({"target": "dome", "action": "open"}),
            serde_json::json!({"target": "device", "kind": "safetyMonitor", "action": "connect"}),
        ];

        for raw in samples {
            let cmd: ObservatoryEquipmentCommand =
                serde_json::from_value(raw.clone()).expect("decode equipment command");
            cmd.validate().expect("valid equipment command");
            let reserialized = serde_json::to_value(&cmd).expect("encode equipment command");
            assert_eq!(reserialized, raw);
        }

        let nina: RigConfig = serde_json::from_value(serde_json::json!({
            "id": "nina-1",
            "name": "RedCat",
            "provider": "nina"
        }))
        .expect("decode nina defaults");
        assert!(matches!(
            nina,
            RigConfig::Nina {
                port: 1888,
                auto_start: true,
                ..
            }
        ));
    }
}
