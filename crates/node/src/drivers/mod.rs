pub mod ekos;
pub mod ascom;
pub mod indi;
pub mod nina;

use async_trait::async_trait;
use serde::Serialize;

use crate::planning::CameraSensor;
use crate::session::SessionOutline;
use crate::types::{
    DeviceState, FlatPanelStatus, FocuserStatus, ObservatoryCapabilities, RotatorStatus,
    ObservatoryEquipmentCommand, ObservatoryGuiding, ObservatorySequence, Optics, RigSessionConfig,
    Site, Target,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SideOfPier {
    East,
    West,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverMountStatus {
    pub connected: bool,
    pub ra_deg: f64,
    pub dec_deg: f64,
    pub altitude_deg: f64,
    pub azimuth_deg: f64,
    pub side_of_pier: SideOfPier,
    pub parked: bool,
    pub tracking: bool,
    pub slewing: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_home: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverCameraStatus {
    pub connected: bool,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature_c: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_temperature_c: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooler_on: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub can_set_temperature: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cooler_power_pct: Option<f64>,
    /// Mono or color, when the camera says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sensor: Option<CameraSensor>,
    pub exposing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverSequenceActivity {
    pub running: bool,
    pub running_path: Vec<String>,
    pub loaded_targets: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverImageSummary {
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
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverStatus {
    pub driver: String,
    pub capabilities: ObservatoryCapabilities,
    pub devices: Vec<DeviceState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub site: Option<Site>,
    pub mount: DriverMountStatus,
    pub camera: DriverCameraStatus,
    pub filters: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_filter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flat_panel: Option<FlatPanelStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub focuser: Option<FocuserStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter_moving: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rotator: Option<RotatorStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub safe: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sequence: Option<DriverSequenceActivity>,
    pub recent_images: Vec<DriverImageSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub optics: Option<Optics>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum MountAction {
    Home,
    Park,
    Unpark,
    Stop,
    Slew { target: Target, center: bool },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SequenceRunAction {
    Start,
    Stop,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DriverError {
    #[error("{detail}")]
    NotConfigured { operation: String, detail: String },
    #[error("{detail}")]
    Unreachable { operation: String, detail: String },
    #[error("{detail}")]
    Refused { operation: String, detail: String },
}

impl DriverError {
    pub fn not_configured(operation: impl Into<String>, detail: impl Into<String>) -> Self {
        Self::NotConfigured {
            operation: operation.into(),
            detail: detail.into(),
        }
    }

    pub fn unreachable(operation: impl Into<String>, detail: impl Into<String>) -> Self {
        Self::Unreachable {
            operation: operation.into(),
            detail: detail.into(),
        }
    }

    pub fn refused(operation: impl Into<String>, detail: impl Into<String>) -> Self {
        Self::Refused {
            operation: operation.into(),
            detail: detail.into(),
        }
    }

    pub fn reason(&self) -> &'static str {
        match self {
            Self::NotConfigured { .. } => "notConfigured",
            Self::Unreachable { .. } => "unreachable",
            Self::Refused { .. } => "refused",
        }
    }

    pub fn operation(&self) -> &str {
        match self {
            Self::NotConfigured { operation, .. }
            | Self::Unreachable { operation, .. }
            | Self::Refused { operation, .. } => operation,
        }
    }

    pub fn detail(&self) -> &str {
        match self {
            Self::NotConfigured { detail, .. }
            | Self::Unreachable { detail, .. }
            | Self::Refused { detail, .. } => detail,
        }
    }
}

#[async_trait]
pub trait ObservatoryDriver: Send + Sync {
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> ObservatoryCapabilities;
    async fn ping(&self) -> Result<(), DriverError>;
    async fn status(&self) -> Result<DriverStatus, DriverError>;
    async fn mount(&self, action: MountAction) -> Result<String, DriverError>;
    async fn equipment(&self, action: ObservatoryEquipmentCommand) -> Result<String, DriverError>;
    async fn read_sequence(&self) -> Result<serde_json::Value, DriverError>;
    /// Builds the sequence from the rig's session settings and loads it without starting. Returns
    /// the resolved night in plain words.
    async fn load_sequence(
        &self,
        sequence: &ObservatorySequence,
        session: &RigSessionConfig,
    ) -> Result<SessionOutline, DriverError>;
    async fn run_sequence(&self, action: SequenceRunAction) -> Result<(), DriverError>;
    async fn guiding(&self) -> Result<Option<ObservatoryGuiding>, DriverError>;
    async fn image(&self, index: usize) -> Result<Vec<u8>, DriverError>;
    async fn dispose(&self) {}
}
