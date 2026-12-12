use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine;
use serde_json::{Map, Value};
use tokio::sync::{Mutex as AsyncMutex, Notify};

use crate::drivers::{
    DriverCameraStatus, DriverError, DriverImageSummary, DriverMountStatus, DriverSequenceActivity,
    max_axis_rate, DriverStatus, MountAction, ObservatoryDriver, SequenceRunAction, SideOfPier,
};
use crate::planning::CameraSensor;
use crate::session::{outline, resolve_session, Acquire, SessionEquipment, SessionOutline, SessionPlan};
use crate::types::{
    AnnotatedRecentImage, CameraManualCommand, DeviceConnectionAction, DeviceKind, DeviceState,
    DomeManualAction, FilterWheelManualCommand, FlatCoverState, FlatPanelManualCommand,
    FlatPanelStatus, FocuserManualCommand, FocuserStatus, FocuserStepSizes, GuideRms, GuideStep,
    RotatorManualCommand, RotatorStatus,
    GuiderManualCommand, ImageQueueSnapshot, MountManualAction, MoveDirection, ObservatoryCapabilities,
    ObservatoryEquipmentCommand, ObservatoryGuiding, ObservatoryImagePreviewState,
    ObservatoryImageResult, ObservatorySequence, ObservatorySessionStep, Optics, RigSessionConfig,
    SequenceExposure, SequenceStep, SequenceStepState,
    Site,
};

const RECENT_IMAGES: usize = 24;
const PREVIEW_TARGET_WIDTH_PX: f64 = 800.0;
const COOLING_MINUTES: u64 = 6;
const SEQUENCER: &str = "NINA.Sequencer";

pub fn nina_capabilities() -> ObservatoryCapabilities {
    ObservatoryCapabilities {
        manual_control: true,
        sequencing: true,
        guiding: true,
        imaging: true,
        profiles: true,
        launch: true,
    }
}

pub fn preview_scale_for_sensor_width(width_px: Option<f64>) -> f64 {
    match width_px {
        Some(w) if w.is_finite() && w > 0.0 => {
            ((PREVIEW_TARGET_WIDTH_PX / w) * 1000.0).round() / 1000.0
        }
        .clamp(0.1, 0.5),
        _ => 0.15,
    }
}

#[derive(Debug, Clone)]
pub struct FilterSlot {
    pub name: String,
    pub position: usize,
}

fn sexagesimal(value: f64) -> (u64, u64, f64) {
    let total_ms = (value * 3_600_000.0).round().max(0.0) as u64;
    let whole = total_ms / 3_600_000;
    let minutes = (total_ms - whole * 3_600_000) / 60_000;
    let seconds = (total_ms - whole * 3_600_000 - minutes * 60_000) as f64 / 1000.0;
    (whole, minutes, seconds)
}

fn collection_type(item: &str) -> String {
    format!("System.Collections.ObjectModel.ObservableCollection`1[[{SEQUENCER}.{item}, {SEQUENCER}]], System.ObjectModel")
}

/// Matches the "Sequencer Powerups" plugin (assembly `WhenPlugin`) in NINA's plugin list.
fn is_powerups_plugin(name: &str) -> bool {
    name.to_ascii_lowercase().contains("powerups")
}

/// Parses NINA filter entries from either a JSON array or a `{ "$values": [...] }` collection.
fn parse_filter_slots(value: Option<&Value>) -> Vec<FilterSlot> {
    let Some(arr) = value.and_then(|v| {
        v.as_array()
            .or_else(|| v.get("$values").and_then(Value::as_array))
    }) else {
        return Vec::new();
    };
    arr.iter()
        .enumerate()
        .filter_map(|(idx, item)| {
            let name = item
                .get("Name")
                .or_else(|| item.get("_name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let position = item
                .get("Position")
                .or_else(|| item.get("_position"))
                .or_else(|| item.get("Id"))
                .and_then(Value::as_u64)
                .map(|p| p as usize)
                .unwrap_or(idx);
            Some(FilterSlot {
                name: name.to_string(),
                position,
            })
        })
        .collect()
}

fn profile_filter_slots(profile: Option<&Value>) -> Vec<FilterSlot> {
    parse_filter_slots(
        profile
            .and_then(|p| p.get("FilterWheelSettings"))
            .and_then(|s| s.get("FilterWheelFilters")),
    )
}

fn resolve_nina_filter_slots(
    filter_wheel: &Value,
    profile: Option<&Value>,
    known_filters: &[String],
) -> Vec<FilterSlot> {
    let live = parse_filter_slots(filter_wheel.get("AvailableFilters"));
    if !live.is_empty() {
        return live;
    }
    let from_profile = profile_filter_slots(profile);
    if !from_profile.is_empty() {
        return from_profile;
    }
    if profile_device(profile, "FilterWheelSettings", DeviceKind::FilterWheel) == Some(false) {
        return Vec::new();
    }
    known_filters
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .enumerate()
        .map(|(position, name)| FilterSlot {
            name: name.to_string(),
            position,
        })
        .collect()
}

/// Whether the active profile has a device chosen under `settings`; `None` when it doesn't say.
fn profile_device(profile: Option<&Value>, settings: &str, kind: DeviceKind) -> Option<bool> {
    let key = if kind == DeviceKind::Guider { "GuiderName" } else { "Id" };
    profile
        .and_then(|profile| profile.get(settings))
        .and_then(|settings| settings.get(key))
        .and_then(Value::as_str)
        .map(|id| {
            let id = id.trim();
            !id.is_empty() && !id.eq_ignore_ascii_case("No_Device") && !id.eq_ignore_ascii_case("No_Guider")
        })
}

/// NINA's `SensorType`: `Monochrome` (0) or a Bayer/color pattern. Sent as a name or a number
/// depending on the API version.
/// Fine and coarse focuser steps: half and five times the autofocus step, as NINA's own focuser buttons use.
fn focuser_step_sizes(profile: Option<&Value>) -> Option<FocuserStepSizes> {
    let step = profile?
        .get("FocuserSettings")?
        .get("AutoFocusStepSize")?
        .as_f64()
        .filter(|n| n.is_finite() && *n >= 1.0)?;
    Some(FocuserStepSizes {
        fine: ((step / 2.0).round() as i64).max(1),
        coarse: (step * 5.0).round() as i64,
    })
}

fn camera_sensor(camera: &Value) -> Option<CameraSensor> {
    match camera.get("SensorType")? {
        Value::String(s) if s.eq_ignore_ascii_case("Monochrome") => Some(CameraSensor::Mono),
        Value::String(s) if !s.trim().is_empty() => Some(CameraSensor::Color),
        Value::Number(n) => Some(if n.as_u64() == Some(0) { CameraSensor::Mono } else { CameraSensor::Color }),
        _ => None,
    }
}

/// Reads which devices the active NINA profile has from its settings. Optional devices count only
/// when the profile names one; the mount counts unless the profile says there is none.
pub fn session_equipment(profile: &Value, camera: &Value) -> SessionEquipment {
    let has = |kind: DeviceKind| {
        let settings = NINA_EQUIPMENT
            .iter()
            .find(|(k, _, _)| *k == kind)
            .map(|(_, _, s)| *s)
            .unwrap_or_default();
        profile_device(Some(profile), settings, kind)
    };
    let camera_connected = camera.get("Connected").and_then(Value::as_bool) == Some(true);
    SessionEquipment {
        mount: has(DeviceKind::Mount) != Some(false),
        camera_cooler: !(camera_connected
            && camera.get("CanSetTemperature").and_then(Value::as_bool) == Some(false)),
        flat_panel: has(DeviceKind::FlatPanel) == Some(true),
        safety_monitor: has(DeviceKind::SafetyMonitor) == Some(true),
        guider: has(DeviceKind::Guider) == Some(true),
        focuser: has(DeviceKind::Focuser) == Some(true),
    }
}

struct NinaSeqBuilder<'a> {
    next_id: u64,
    sequence: &'a ObservatorySequence,
    plan: &'a SessionPlan,
    filters: &'a [FilterSlot],
    /// Whether Sequencer Powerups is installed; `None` when NINA couldn't say.
    powerups: Option<bool>,
}

impl<'a> NinaSeqBuilder<'a> {
    fn id(&mut self) -> String {
        self.next_id += 1;
        self.next_id.to_string()
    }

    fn ref_obj(target: &str) -> Value {
        serde_json::json!({ "$ref": target })
    }

    fn sequential_strategy() -> Value {
        serde_json::json!({
            "$type": format!("{SEQUENCER}.Container.ExecutionStrategy.SequentialStrategy, {SEQUENCER}")
        })
    }

    fn coordinates(&mut self) -> Value {
        let (ra_h, ra_m, ra_s) = sexagesimal(self.sequence.target.ra_deg.rem_euclid(360.0) / 15.0);
        let (dec_d, dec_m, dec_s) = sexagesimal(self.sequence.target.dec_deg.abs());
        let neg = self.sequence.target.dec_deg < 0.0;
        // NINA's InputCoordinates deserializes properties in JSON key order. Because serde_json
        // emits object keys alphabetically, DecDegrees/DecMinutes/DecSeconds are applied while
        // NegativeDec is still false, and InputCoordinates.OnDeserialized negates Coordinates.Dec
        // afterward when NegativeDec is true. Passing signed DecDegrees before NegativeDec made
        // NINA add minutes/seconds in the wrong direction (-dec_d + dec_m/60 + dec_s/3600).
        serde_json::json!({
            "$id": self.id(),
            "$type": "NINA.Astrometry.InputCoordinates, NINA.Astrometry",
            "DecDegrees": dec_d,
            "DecMinutes": dec_m,
            "DecSeconds": dec_s,
            "NegativeDec": neg,
            "RAHours": ra_h,
            "RAMinutes": ra_m,
            "RASeconds": ra_s,
        })
    }

    fn item(&mut self, item_type: &str, parent: &str, fields: Map<String, Value>) -> Value {
        let mut map = Map::new();
        map.insert("$id".into(), Value::String(self.id()));
        map.insert(
            "$type".into(),
            Value::String(format!("{SEQUENCER}.SequenceItem.{item_type}, {SEQUENCER}")),
        );
        for (k, v) in fields {
            map.insert(k, v);
        }
        map.insert("Parent".into(), Self::ref_obj(parent));
        map.insert("ErrorBehavior".into(), serde_json::json!(0));
        map.insert("Attempts".into(), serde_json::json!(1));
        Value::Object(map)
    }

    fn container<F>(&mut self, container_type: &str, name: Option<&str>, parent: Option<&str>, build: F) -> Value
    where
        F: FnOnce(&mut Self, &str) -> (Vec<Value>, Vec<Value>, Vec<Value>, Map<String, Value>),
    {
        let self_id = self.id();
        let (items, conditions, triggers, extra_fields) = build(self, &self_id);
        let mut map = Map::new();
        map.insert("$id".into(), Value::String(self_id));
        map.insert(
            "$type".into(),
            Value::String(format!("{SEQUENCER}.{container_type}, {SEQUENCER}")),
        );
        for (k, v) in extra_fields {
            map.insert(k, v);
        }
        map.insert("Strategy".into(), Self::sequential_strategy());
        map.insert(
            "Name".into(),
            match name {
                Some(n) => Value::String(n.to_string()),
                None => Value::Null,
            },
        );
        map.insert(
            "Conditions".into(),
            serde_json::json!({
                "$id": self.id(),
                "$type": collection_type("Conditions.ISequenceCondition"),
                "$values": conditions,
            }),
        );
        map.insert("IsExpanded".into(), Value::Bool(true));
        map.insert(
            "Items".into(),
            serde_json::json!({
                "$id": self.id(),
                "$type": collection_type("SequenceItem.ISequenceItem"),
                "$values": items,
            }),
        );
        map.insert(
            "Triggers".into(),
            serde_json::json!({
                "$id": self.id(),
                "$type": collection_type("Trigger.ISequenceTrigger"),
                "$values": triggers,
            }),
        );
        map.insert(
            "Parent".into(),
            match parent {
                Some(p) => Self::ref_obj(p),
                None => Value::Null,
            },
        );
        map.insert("ErrorBehavior".into(), serde_json::json!(0));
        map.insert("Attempts".into(), serde_json::json!(1));
        Value::Object(map)
    }

    fn filter_info(&mut self, name: &str) -> Value {
        let pos = self
            .filters
            .iter()
            .find(|c| c.name == name)
            .map(|c| c.position)
            .unwrap_or(0);
        serde_json::json!({
            "$id": self.id(),
            "$type": "NINA.Core.Model.Equipment.FilterInfo, NINA.Core",
            "_name": name,
            "_position": pos,
        })
    }

    fn trigger(
        &mut self,
        trigger_type: &str,
        parent: &str,
        runs: Option<&str>,
        fields: Map<String, Value>,
    ) -> Value {
        let trigger_id = self.id();
        let runner = self.container("Container.SequentialContainer", None, None, |b, runner_id| {
            let items = match runs {
                Some(r) => vec![b.item(r, runner_id, Map::new())],
                None => Vec::new(),
            };
            (items, Vec::new(), Vec::new(), Map::new())
        });
        let mut map = Map::new();
        map.insert("$id".into(), Value::String(trigger_id));
        map.insert(
            "$type".into(),
            Value::String(format!("{SEQUENCER}.Trigger.{trigger_type}, {SEQUENCER}")),
        );
        for (k, v) in fields {
            map.insert(k, v);
        }
        map.insert("TriggerRunner".into(), runner);
        map.insert("Parent".into(), Self::ref_obj(parent));
        Value::Object(map)
    }

    fn wait_for_time(&mut self, provider: &str, parent: &str) -> Value {
        let mut fields = Map::new();
        fields.insert("Hours".into(), serde_json::json!(0));
        fields.insert("Minutes".into(), serde_json::json!(0));
        fields.insert("MinutesOffset".into(), serde_json::json!(0));
        fields.insert("Seconds".into(), serde_json::json!(0));
        fields.insert(
            "SelectedProvider".into(),
            serde_json::json!({
                "$id": self.id(),
                "$type": format!("{SEQUENCER}.Utility.DateTimeProvider.{provider}, {SEQUENCER}"),
            }),
        );
        self.item("Utility.WaitForTime", parent, fields)
    }

    fn condition(&mut self, cond_type: &str, parent: &str, fields: Map<String, Value>) -> Value {
        let mut map = Map::new();
        map.insert("$id".into(), Value::String(self.id()));
        map.insert(
            "$type".into(),
            Value::String(format!("{SEQUENCER}.Conditions.{cond_type}, {SEQUENCER}")),
        );
        for (k, v) in fields {
            map.insert(k, v);
        }
        map.insert("Parent".into(), Self::ref_obj(parent));
        Value::Object(map)
    }

    fn window_conditions(&mut self, parent: &str) -> Vec<Value> {
        let mut conds = Vec::new();
        if self.plan.wait_for_dark {
            let mut fields = Map::new();
            fields.insert("Hours".into(), serde_json::json!(0));
            fields.insert("Minutes".into(), serde_json::json!(0));
            fields.insert("MinutesOffset".into(), serde_json::json!(0));
            fields.insert("Seconds".into(), serde_json::json!(0));
            fields.insert(
                "SelectedProvider".into(),
                serde_json::json!({
                    "$id": self.id(),
                    "$type": format!("{SEQUENCER}.Utility.DateTimeProvider.DawnProvider, {SEQUENCER}"),
                }),
            );
            conds.push(self.condition("TimeCondition", parent, fields));
        }
        if let Some(min_alt) = self.plan.min_altitude_deg {
            let mut fields = Map::new();
            fields.insert("HasDsoParent".into(), Value::Bool(true));
            fields.insert(
                "Data".into(),
                serde_json::json!({
                    "$id": self.id(),
                    "$type": format!("{SEQUENCER}.SequenceItem.Utility.WaitLoopData, {SEQUENCER}"),
                    "Coordinates": self.coordinates(),
                    "Offset": min_alt,
                    "Comparator": 1,
                }),
            );
            conds.push(self.condition("AltitudeCondition", parent, fields));
        }
        conds
    }

    fn exposure(&mut self, row: &SequenceExposure, parent: &str) -> Value {
        self.container("SequenceItem.Imaging.SmartExposure", None, Some(parent), |b, self_id| {
            let mut items = Vec::new();
            // NINA's SmartExposure indexes Items[0] as SwitchFilter and Items[1] as TakeExposure.
            let mut f = Map::new();
            f.insert(
                "Filter".into(),
                match row.filter {
                    Some(ref filter) => b.filter_info(filter),
                    None => Value::Null,
                },
            );
            items.push(b.item("FilterWheel.SwitchFilter", self_id, f));
            let bin = row.binning.unwrap_or(1);
            let mut exp_fields = Map::new();
            exp_fields.insert("ExposureTime".into(), serde_json::json!(row.exposure_sec));
            exp_fields.insert(
                "Gain".into(),
                serde_json::json!(row.gain.map(|g| g as i64).unwrap_or(-1)),
            );
            exp_fields.insert("Offset".into(), serde_json::json!(-1));
            exp_fields.insert(
                "Binning".into(),
                serde_json::json!({
                    "$id": b.id(),
                    "$type": "NINA.Core.Model.Equipment.BinningMode, NINA.Core",
                    "X": bin,
                    "Y": bin,
                }),
            );
            exp_fields.insert("ImageType".into(), Value::String("LIGHT".into()));
            exp_fields.insert("ExposureCount".into(), serde_json::json!(0));
            items.push(b.item("Imaging.TakeExposure", self_id, exp_fields));

            let conditions = vec![serde_json::json!({
                "$id": b.id(),
                "$type": format!("{SEQUENCER}.Conditions.LoopCondition, {SEQUENCER}"),
                "CompletedIterations": 0,
                "Iterations": row.count,
                "Parent": Self::ref_obj(self_id),
            })];

            let triggers = match b.plan.dither_every {
                Some(dither) => {
                    let mut tf = Map::new();
                    tf.insert("AfterExposures".into(), serde_json::json!(dither));
                    vec![b.trigger("Guider.DitherAfterExposures", self_id, Some("Guider.Dither"), tf)]
                }
                None => Vec::new(),
            };
            (items, conditions, triggers, Map::new())
        })
    }

    fn step_item(&mut self, step: ObservatorySessionStep, parent: &str) -> Value {
        use ObservatorySessionStep::*;
        let (item_type, fields) = match step {
            ConnectAll => ("Connect.ConnectAllEquipment", Map::new()),
            DisconnectAll => ("Connect.DisconnectAllEquipment", Map::new()),
            WaitUntilSafe => ("SafetyMonitor.WaitUntilSafe", Map::new()),
            FindHome => ("Telescope.FindHome", Map::new()),
            Park => ("Telescope.ParkScope", Map::new()),
            Unpark => ("Telescope.UnparkScope", Map::new()),
            FlatLightOff => {
                let mut f = Map::new();
                f.insert("OnOff".into(), Value::Bool(false));
                ("FlatDevice.ToggleLight", f)
            }
            OpenCover => ("FlatDevice.OpenCover", Map::new()),
            CloseCover => ("FlatDevice.CloseCover", Map::new()),
            DisconnectFlatPanel => {
                let mut f = Map::new();
                f.insert("SelectedDevice".into(), Value::String("Flat Panel".into()));
                ("Connect.DisconnectEquipment", f)
            }
            ConnectFlatPanel => {
                let mut f = Map::new();
                f.insert("SelectedDevice".into(), Value::String("Flat Panel".into()));
                ("Connect.ConnectEquipment", f)
            }
            Cool => {
                let mut f = Map::new();
                f.insert("Temperature".into(), serde_json::json!(self.plan.cool_to_c.unwrap_or(0)));
                f.insert("Duration".into(), serde_json::json!(COOLING_MINUTES));
                ("Camera.CoolCamera", f)
            }
            Warm => {
                let mut f = Map::new();
                f.insert("Duration".into(), serde_json::json!(COOLING_MINUTES));
                ("Camera.WarmCamera", f)
            }
            StopGuiding => ("Guider.StopGuiding", Map::new()),
            StopTracking => {
                let mut f = Map::new();
                f.insert("TrackingMode".into(), serde_json::json!(5));
                ("Telescope.SetTracking", f)
            }
        };
        self.item(item_type, parent, fields)
    }

    fn step_container(&mut self, name: &str, parent: &str, steps: &[ObservatorySessionStep]) -> Value {
        self.container("Container.SequentialContainer", Some(name), Some(parent), |b, steps_id| {
            let items = steps.iter().map(|s| b.step_item(*s, steps_id)).collect();
            (items, Vec::new(), Vec::new(), Map::new())
        })
    }

    /// Unpark, slew or center on the target, then focus and guide as the plan says.
    fn acquire_target(&mut self, parent: &str) -> Vec<Value> {
        let mut items = Vec::new();
        if self.plan.unpark {
            items.push(self.step_item(ObservatorySessionStep::Unpark, parent));
        }
        let mut slew_fields = Map::new();
        slew_fields.insert("Inherited".into(), Value::Bool(true));
        slew_fields.insert("Coordinates".into(), self.coordinates());
        let acquire = self.plan.acquire;
        match acquire {
            Acquire::Slew => items.push(self.item("Telescope.SlewScopeToRaDec", parent, slew_fields)),
            Acquire::CenterAndRotate(pa) => {
                slew_fields.insert("PositionAngle".into(), serde_json::json!(pa));
                items.push(self.item("Platesolving.CenterAndRotate", parent, slew_fields));
            }
            Acquire::Center => items.push(self.item("Platesolving.Center", parent, slew_fields)),
        }
        if self.plan.autofocus {
            items.push(self.item("Autofocus.RunAutofocus", parent, Map::new()));
        }
        if self.plan.guide {
            let mut gf = Map::new();
            gf.insert("ForceCalibration".into(), Value::Bool(false));
            items.push(self.item("Guider.StartGuiding", parent, gf));
        }
        items
    }

    fn powerups_container<F>(&mut self, name: &str, parent: &str, build: F) -> Value
    where
        F: FnOnce(&mut Self, &str) -> (Vec<Value>, Vec<Value>, Vec<Value>, Map<String, Value>),
    {
        let mut container = self.container("Container.SequentialContainer", Some(name), Some(parent), build);
        if let Some(obj) = container.as_object_mut() {
            obj.insert(
                "$type".into(),
                Value::String("WhenPlugin.When.IfContainer, WhenPlugin".into()),
            );
        }
        container
    }

    /// Powerups' "Once Safe": waits until safe, then unparks and reacquires the target.
    /// Its LoopCondition + SafetyMonitorCondition pair is what the plugin itself saves.
    fn once_safe(&mut self, parent: &str) -> Value {
        let item_id = self.id();
        let instructions = self.powerups_container("Once Safe", parent, |b, self_id| {
            let items = b.acquire_target(self_id);
            let mut loop_fields = Map::new();
            loop_fields.insert("CompletedIterations".into(), serde_json::json!(0));
            loop_fields.insert("Iterations".into(), serde_json::json!(1));
            let conditions = vec![
                b.condition("LoopCondition", self_id, loop_fields),
                b.condition("SafetyMonitorCondition", self_id, Map::new()),
            ];
            (items, conditions, Vec::new(), Map::new())
        });
        serde_json::json!({
            "$id": item_id,
            "$type": "WhenPlugin.When.OnceSafe, WhenPlugin",
            "Condition": null,
            "Instructions": instructions,
            "Parent": Self::ref_obj(parent),
            "ErrorBehavior": 0,
            "Attempts": 1,
        })
    }

    /// With Powerups installed every sequence gets a When Becomes Unsafe trigger, so a roof
    /// closure pauses imaging instead of ending it. NINA can't load the trigger without it.
    fn when_unsafe(&mut self, parent: &str) -> Value {
        let trigger_id = self.id();
        let steps = self.plan.on_unsafe.clone();
        let instructions = self.powerups_container("When Becomes Unsafe", parent, |b, self_id| {
            let mut items: Vec<Value> = steps.iter().map(|s| b.step_item(*s, self_id)).collect();
            items.push(b.once_safe(self_id));
            (items, Vec::new(), Vec::new(), Map::new())
        });
        let instructions_id = instructions["$id"].as_str().unwrap_or("").to_string();
        serde_json::json!({
            "$id": trigger_id,
            "$type": "WhenPlugin.When.WhenUnsafe, WhenPlugin",
            "Instructions": instructions,
            "Interrupt": true,
            "Parent": Self::ref_obj(parent),
            "TriggerRunner": Self::ref_obj(&instructions_id),
        })
    }

    fn build(mut self) -> Value {
        let seq_name = self.sequence.name.clone();
        self.container(
            "Container.SequenceRootContainer",
            Some(&seq_name),
            None,
            |b, root_id| {
                let start_container =
                    b.container("Container.StartAreaContainer", Some("Start"), Some(root_id), |b, start_id| {
                        let steps = b.plan.startup.clone();
                        let inner = b.step_container("Beginning Sequence", start_id, &steps);
                        (vec![inner], Vec::new(), Vec::new(), Map::new())
                    });

                let targets_container = b.container(
                    "Container.TargetAreaContainer",
                    Some("Targets"),
                    Some(root_id),
                    |b, targets_id| {
                        let mut target_items = Vec::new();
                        if b.plan.wait_for_dark {
                            target_items.push(b.wait_for_time("DuskProvider", targets_id));
                        }
                        if let Some(min_alt) = b.plan.min_altitude_deg {
                            let mut f = Map::new();
                            f.insert("AboveOrBelow".into(), Value::String(">".into()));
                            f.insert("HasDsoParent".into(), Value::Bool(false));
                            f.insert(
                                "Data".into(),
                                serde_json::json!({
                                    "$id": b.id(),
                                    "$type": format!("{SEQUENCER}.SequenceItem.Utility.WaitLoopData, {SEQUENCER}"),
                                    "Coordinates": b.coordinates(),
                                    "Offset": min_alt,
                                    "Comparator": 3,
                                }),
                            );
                            target_items.push(b.item("Utility.WaitForAltitude", targets_id, f));
                        }
                        let target_name = b.sequence.target.name.clone();
                        let dso = b.container(
                            "Container.DeepSkyObjectContainer",
                            Some(&target_name),
                            Some(targets_id),
                            |b, dso_id| {
                                let mut fields = Map::new();
                                fields.insert(
                                    "Target".into(),
                                    serde_json::json!({
                                        "$id": b.id(),
                                        "$type": "NINA.Astrometry.InputTarget, NINA.Astrometry",
                                        "Expanded": true,
                                        "TargetName": b.sequence.target.name,
                                        "PositionAngle": b.sequence.target.position_angle_deg.unwrap_or(0.0),
                                        "InputCoordinates": b.coordinates(),
                                    }),
                                );
                                fields.insert("ExposureInfoListExpanded".into(), Value::Bool(false));
                                fields.insert(
                                    "ExposureInfoList".into(),
                                    serde_json::json!({
                                        "$id": b.id(),
                                        "$type": "NINA.Core.Utility.AsyncObservableCollection`1[[NINA.Sequencer.Utility.ExposureInfo, NINA.Sequencer]], NINA.Core",
                                        "$values": [],
                                    }),
                                );

                                let mut dso_items = b.acquire_target(dso_id);

                                let imaging = b.container(
                                    "Container.SequentialContainer",
                                    Some("Target Imaging Instructions"),
                                    Some(dso_id),
                                    |b, imaging_id| {
                                        let conditions = b.window_conditions(imaging_id);
                                        let mut triggers = Vec::new();
                                        if b.powerups == Some(true) {
                                            triggers.push(b.when_unsafe(imaging_id));
                                        }
                                        if b.plan.meridian_flip {
                                            triggers.push(b.trigger(
                                                "MeridianFlip.MeridianFlipTrigger",
                                                imaging_id,
                                                None,
                                                Map::new(),
                                            ));
                                        }
                                        if b.plan.autofocus {
                                            let mut hfr = Map::new();
                                            hfr.insert("Amount".into(), serde_json::json!(5));
                                            hfr.insert("SampleSize".into(), serde_json::json!(10));
                                            triggers.push(b.trigger(
                                                "Autofocus.AutofocusAfterHFRIncreaseTrigger",
                                                imaging_id,
                                                Some("Autofocus.RunAutofocus"),
                                                hfr,
                                            ));
                                            triggers.push(b.trigger(
                                                "Autofocus.AutofocusAfterFilterChange",
                                                imaging_id,
                                                Some("Autofocus.RunAutofocus"),
                                                Map::new(),
                                            ));
                                        }
                                        let exposures = b.sequence.exposures.clone();
                                        let items = exposures
                                            .iter()
                                            .map(|row| b.exposure(row, imaging_id))
                                            .collect();
                                        (items, conditions, triggers, Map::new())
                                    },
                                );
                                dso_items.push(imaging);
                                (dso_items, Vec::new(), Vec::new(), fields)
                            },
                        );
                        target_items.push(dso);
                        (target_items, Vec::new(), Vec::new(), Map::new())
                    },
                );

                let end_container =
                    b.container("Container.EndAreaContainer", Some("End"), Some(root_id), |b, end_id| {
                        let steps = b.plan.teardown.clone();
                        let inner = b.step_container("Ending Sequence", end_id, &steps);
                        (vec![inner], Vec::new(), Vec::new(), Map::new())
                    });

                (
                    vec![start_container, targets_container, end_container],
                    Vec::new(),
                    Vec::new(),
                    Map::new(),
                )
            },
        )
    }
}

/// `powerups` is whether Sequencer Powerups is installed; `None` (NINA couldn't say) leaves its
/// unsafe trigger out, since NINA can't load a sequence that uses a missing plugin.
pub fn to_nina_sequence_json(
    sequence: &ObservatorySequence,
    plan: &SessionPlan,
    filters: &[FilterSlot],
    powerups: Option<bool>,
) -> String {
    let builder = NinaSeqBuilder {
        next_id: 0,
        sequence,
        plan,
        filters,
        powerups,
    };
    serde_json::to_string_pretty(&builder.build()).expect("serialize NINA sequence JSON")
}

fn find_targets_area<'a>(areas: &'a [Value]) -> Option<&'a Value> {
    if let Some(found) = areas.iter().find(|node| {
        plain_name(node).eq_ignore_ascii_case("targets")
            && node
                .as_object()
                .and_then(|o| o.get("Items"))
                .is_some_and(|i| i.is_array())
    }) {
        return Some(found);
    }
    if areas.len() >= 3
        && areas[0].get("Items").is_some_and(|v| v.is_array())
        && areas[1].get("Items").is_some_and(|v| v.is_array())
        && areas[2].get("Items").is_some_and(|v| v.is_array())
    {
        return Some(&areas[1]);
    }
    None
}

pub fn sequence_activity(response: &Value) -> Option<DriverSequenceActivity> {
    let areas = response.as_array()?;
    let mut running_path = Vec::new();
    let mut level: &[Value] = areas;

    loop {
        let running = level.iter().find(|node| {
            node.get("Status")
                .and_then(|v| v.as_str())
                .is_some_and(|s| s.eq_ignore_ascii_case("RUNNING"))
        });
        let Some(node) = running else {
            break;
        };
        if let Some(name) = node.get("Name").and_then(|v| v.as_str()) {
            if !name.is_empty() {
                running_path.push(name.to_string());
            }
        }
        let Some(items) = node.get("Items").and_then(|v| v.as_array()) else {
            break;
        };
        level = items;
    }

    let mut seen_targets = HashSet::new();
    let mut loaded_targets = Vec::new();
    if let Some(target_items) = find_targets_area(areas)
        .and_then(|a| a.get("Items"))
        .and_then(|i| i.as_array())
    {
        for child in target_items {
            if !child.get("Items").is_some_and(|i| i.is_array()) {
                continue;
            }
            if let Some(name) = child.get("Name").and_then(|v| v.as_str()).map(str::trim) {
                if !name.is_empty() && seen_targets.insert(name.to_string()) {
                    loaded_targets.push(name.to_string());
                }
            }
        }
    }

    Some(DriverSequenceActivity {
        running: !running_path.is_empty(),
        running_path,
        loaded_targets,
        steps: sequence_steps(areas),
    })
}

/// The Advanced API suffixes container, condition and trigger names with their kind.
fn plain_name(node: &Value) -> String {
    let name = node.get("Name").and_then(|v| v.as_str()).unwrap_or("").trim();
    ["_Container", "_Condition", "_Trigger"]
        .iter()
        .find_map(|suffix| name.strip_suffix(suffix))
        .unwrap_or(name)
        .trim()
        .to_string()
}

fn step_state(node: &Value) -> Option<SequenceStepState> {
    let status = node.get("Status").and_then(|v| v.as_str()).unwrap_or("CREATED");
    Some(match status.to_ascii_uppercase().as_str() {
        "DISABLED" => return None,
        "RUNNING" => SequenceStepState::Running,
        "FINISHED" => SequenceStepState::Done,
        "FAILED" => SequenceStepState::Failed,
        "SKIPPED" => SequenceStepState::Skipped,
        _ => SequenceStepState::Pending,
    })
}

fn num_field(node: &Value, key: &str) -> Option<f64> {
    node.get(key).and_then(|v| v.as_f64()).filter(|n| n.is_finite())
}

fn fmt_num(n: f64) -> String {
    if (n - n.round()).abs() < 1e-9 {
        format!("{}", n.round() as i64)
    } else {
        format!("{n}")
    }
}

/// A filter as the Advanced API serializes it: an object with a name, or a bare string.
fn filter_name(node: &Value) -> Option<String> {
    let filter = node.get("Filter")?;
    filter
        .as_str()
        .or_else(|| filter.get("Name").and_then(|v| v.as_str()))
        .or_else(|| filter.get("_name").and_then(|v| v.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn items(node: &Value) -> Option<&Vec<Value>> {
    node.get("Items").and_then(|v| v.as_array())
}

/// "Connect All Equipment" -> "Connect all equipment"; acronyms like "RA" stay as they are.
fn sentence_case(name: &str) -> String {
    name.split(' ')
        .enumerate()
        .map(|(i, word)| {
            let acronym = word.len() > 1 && word.chars().all(|c| !c.is_lowercase());
            if i == 0 || acronym {
                word.to_string()
            } else {
                word.to_lowercase()
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn instruction_label(name: &str, node: &Value, target: Option<&str>) -> String {
    let on = |verb: &str| match target {
        Some(t) => format!("{verb} {t}"),
        None => verb.to_string(),
    };
    match name.to_ascii_lowercase().as_str() {
        "cool camera" => match num_field(node, "Temperature") {
            Some(t) => format!("Cool camera to {} °C", fmt_num(t).replace('-', "−")),
            None => "Cool camera".into(),
        },
        "slew to ra/dec" | "slew to alt/az" => on("Slew to"),
        "center" => on("Slew and center"),
        "center and rotate" => on("Slew, center and rotate"),
        "run autofocus" => "Autofocus".into(),
        "park scope" => "Park mount".into(),
        "unpark scope" => "Unpark mount".into(),
        "wait for altitude" => match target {
            Some(t) => format!("Wait for {t} to rise"),
            None => "Wait for altitude".into(),
        },
        "wait for time" => match (num_field(node, "Hours"), num_field(node, "Minutes")) {
            (Some(h), Some(m)) => format!("Wait until {:02}:{:02}", h as i64, m as i64),
            _ => "Wait for time".into(),
        },
        "switch filter" => match filter_name(node) {
            Some(f) => format!("Switch to {f}"),
            None => "Switch filter".into(),
        },
        "take exposure" => match num_field(node, "ExposureTime") {
            Some(t) => format!("Capture {}s", fmt_num(t)),
            None => "Capture".into(),
        },
        _ => sentence_case(name),
    }
}

/// A container that loops one exposure (Smart Exposure, Take Many Exposures) is shown as a
/// single capture step with a frame count, rather than its switch-filter/take-exposure parts.
fn capture_step(node: &Value, children: &[Value], area: Option<&str>) -> Option<SequenceStep> {
    let exposure = children.iter().find(|c| num_field(c, "ExposureTime").is_some() && items(c).is_none())?;
    let only_parts = children.iter().all(|c| {
        items(c).is_none() && matches!(plain_name(c).to_ascii_lowercase().as_str(), "take exposure" | "switch filter")
    });
    if !only_parts {
        return None;
    }
    let filter = children.iter().find_map(filter_name);
    let exposure_sec = num_field(exposure, "ExposureTime");
    let name = match (filter, exposure_sec) {
        (Some(f), Some(t)) => format!("Capture {f} {}s", fmt_num(t)),
        (None, Some(t)) => format!("Capture {}s", fmt_num(t)),
        (Some(f), None) => format!("Capture {f}"),
        (None, None) => "Capture".into(),
    };
    let loop_cond = node
        .get("Conditions")
        .and_then(|v| v.as_array())
        .and_then(|conds| conds.iter().find(|c| num_field(c, "Iterations").is_some()));
    let total = loop_cond.and_then(|c| num_field(c, "Iterations")).map(|n| n.max(0.0) as u32);
    let completed = loop_cond
        .and_then(|c| num_field(c, "CompletedIterations"))
        .or_else(|| num_field(exposure, "ExposureCount"))
        .map(|n| n.max(0.0) as u32);
    Some(SequenceStep {
        name,
        state: step_state(node)?,
        area: area.map(str::to_string),
        completed: completed.or(total.map(|_| 0)),
        total,
    })
}

fn collect_steps(nodes: &[Value], area: Option<&str>, target: Option<&str>, out: &mut Vec<SequenceStep>) {
    for node in nodes {
        let Some(state) = step_state(node) else { continue };
        let name = plain_name(node);
        match items(node) {
            Some(children) => {
                if let Some(step) = capture_step(node, children, area) {
                    out.push(step);
                    continue;
                }
                // A deep-sky object container names the target its slews and waits refer to.
                let is_target = node.get("Target").is_some() || node.get("ExposureInfoList").is_some();
                let target = if is_target && !name.is_empty() { Some(name.as_str()) } else { target };
                collect_steps(children, area, target, out);
            }
            None => out.push(SequenceStep {
                name: instruction_label(&name, node, target),
                state,
                area: area.map(str::to_string),
                completed: None,
                total: None,
            }),
        }
    }
}

/// Flattens the loaded sequence into the steps a person would read off it, in run order.
pub fn sequence_steps(areas: &[Value]) -> Vec<SequenceStep> {
    let mut out = Vec::new();
    let targets_area = find_targets_area(areas);
    for area in areas {
        let name = plain_name(area);
        let label = if name.is_empty() { None } else { Some(name.as_str()) };
        let Some(children) = items(area) else {
            collect_steps(std::slice::from_ref(area), None, None, &mut out);
            continue;
        };
        if !targets_area.is_some_and(|t| std::ptr::eq(t, area)) {
            collect_steps(children, label, None, &mut out);
            continue;
        }
        // Each container directly in the target area is a target. With only one, the waits
        // around it ("Wait for altitude") are about it too.
        let targets: Vec<&Value> = children.iter().filter(|c| items(c).is_some()).collect();
        let only = match targets.as_slice() {
            [one] => Some(plain_name(one)).filter(|n| !n.is_empty()),
            _ => None,
        };
        for child in children {
            let own = items(child).is_some().then(|| plain_name(child)).filter(|n| !n.is_empty());
            let target = own.as_deref().or(only.as_deref());
            collect_steps(std::slice::from_ref(child), label, target, &mut out);
        }
    }
    out
}

pub fn image_summary(index: usize, response: &Value) -> Option<DriverImageSummary> {
    let entry = match response.as_array() {
        Some(arr) => arr.last()?,
        None => response,
    }
    .as_object()?;
    let exposure_sec = entry
        .get("ExposureTime")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())?;
    let opt_str = |key: &str| {
        entry
            .get(key)
            .and_then(|v| v.as_str())
            .map(str::to_string)
    };
    let opt_num = |key: &str| {
        entry
            .get(key)
            .and_then(|v| v.as_f64())
            .filter(|n| n.is_finite())
    };
    Some(DriverImageSummary {
        index,
        image_type: opt_str("ImageType").unwrap_or_else(|| "LIGHT".to_string()),
        taken_at: opt_str("Date").unwrap_or_default(),
        target_name: opt_str("TargetName").unwrap_or_default(),
        filter: opt_str("Filter").unwrap_or_default(),
        exposure_sec,
        hfr: opt_num("HFR"),
        stars: opt_num("Stars"),
    })
}

pub fn guiding_history(response: &Value) -> Option<ObservatoryGuiding> {
    let graph = response.as_object()?;
    let raw_steps = graph.get("GuideSteps")?.as_array()?;
    let pixel_scale = graph
        .get("PixelScale")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n > 0.0)?;

    let mut points = Vec::new();
    for raw in raw_steps {
        let Some(step) = raw.as_object() else {
            continue;
        };
        let Some(ra) = step
            .get("RADistanceRaw")
            .and_then(|v| v.as_f64())
            .filter(|n| n.is_finite())
        else {
            continue;
        };
        let Some(dec) = step
            .get("DECDistanceRaw")
            .and_then(|v| v.as_f64())
            .filter(|n| n.is_finite())
        else {
            continue;
        };
        let dither = step
            .get("Dither")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty() && !s.eq_ignore_ascii_case("NAN"));
        points.push(GuideStep {
            ra_arcsec: ra * pixel_scale,
            dec_arcsec: dec * pixel_scale,
            dither,
        });
    }

    let rms = |vals: Vec<f64>| -> f64 {
        if vals.is_empty() {
            0.0
        } else {
            (vals.iter().map(|v| v * v).sum::<f64>() / vals.len() as f64).sqrt()
        }
    };
    let ra_rms = rms(points.iter().map(|p| p.ra_arcsec).collect());
    let dec_rms = rms(points.iter().map(|p| p.dec_arcsec).collect());
    Some(ObservatoryGuiding {
        state: None,
        pixel_scale,
        steps: points,
        rms_arcsec: GuideRms {
            ra: ra_rms,
            dec: dec_rms,
            total: ra_rms.hypot(dec_rms),
        },
    })
}

pub type FetchImageFn = Arc<
    dyn Fn(usize) -> Pin<Box<dyn Future<Output = Result<Vec<u8>, DriverError>> + Send>> + Send + Sync,
>;

#[derive(Debug, Clone, PartialEq, Eq)]
struct QueueEntry {
    index: usize,
    key: String,
}

struct ImageQueueState {
    known_frames: HashMap<usize, DriverImageSummary>,
    cache: HashMap<String, Vec<u8>>,
    cache_order: VecDeque<String>,
    failed: HashMap<String, String>,
    priority_queue: VecDeque<QueueEntry>,
    background_queue: VecDeque<QueueEntry>,
    processing: Option<QueueEntry>,
    worker_running: bool,
}

impl ImageQueueState {
    fn touch_cached(&mut self, key: &str) -> Option<&Vec<u8>> {
        if self.cache.contains_key(key) {
            self.cache_order.retain(|k| k != key);
            self.cache_order.push_back(key.to_string());
        }
        self.cache.get(key)
    }

    fn set_cached(&mut self, key: String, bytes: Vec<u8>, max_cached: usize) {
        self.cache_order.retain(|k| k != &key);
        self.cache_order.push_back(key.clone());
        self.cache.insert(key, bytes);
        while self.cache.len() > max_cached {
            if let Some(oldest) = self.cache_order.pop_front() {
                self.cache.remove(&oldest);
            } else {
                break;
            }
        }
    }

    fn remove_from_queues(&mut self, key: &str) {
        self.priority_queue.retain(|e| e.key != key);
        self.background_queue.retain(|e| e.key != key);
    }

    fn is_queued_or_processing(&self, key: &str) -> bool {
        self.processing.as_ref().is_some_and(|p| p.key == key)
            || self.priority_queue.iter().any(|e| e.key == key)
            || self.background_queue.iter().any(|e| e.key == key)
    }

    fn pop_next(&mut self) -> Option<QueueEntry> {
        self.priority_queue
            .pop_front()
            .or_else(|| self.background_queue.pop_front())
    }

    fn is_current_slot(&self, entry: &QueueEntry) -> bool {
        match self.known_frames.get(&entry.index) {
            None => true,
            Some(known) => frame_key(known.index, &known.taken_at) == entry.key,
        }
    }
}

fn frame_key(index: usize, taken_at: &str) -> String {
    format!("{index}:{taken_at}")
}

pub struct ObservatoryImageQueue {
    state: Arc<AsyncMutex<ImageQueueState>>,
    fetch_image: FetchImageFn,
    max_cached: usize,
    auto_queue_latest: usize,
    inter_frame_delay_ms: u64,
    shutdown: Arc<Notify>,
}

impl ObservatoryImageQueue {
    pub fn new(fetch_image: FetchImageFn) -> Arc<Self> {
        Self::with_options(fetch_image, 32, 8, 200)
    }

    pub fn with_options(
        fetch_image: FetchImageFn,
        max_cached: usize,
        auto_queue_latest: usize,
        inter_frame_delay_ms: u64,
    ) -> Arc<Self> {
        Arc::new(Self {
            state: Arc::new(AsyncMutex::new(ImageQueueState {
                known_frames: HashMap::new(),
                cache: HashMap::new(),
                cache_order: VecDeque::new(),
                failed: HashMap::new(),
                priority_queue: VecDeque::new(),
                background_queue: VecDeque::new(),
                processing: None,
                worker_running: false,
            })),
            fetch_image,
            max_cached,
            auto_queue_latest,
            inter_frame_delay_ms,
            shutdown: Arc::new(Notify::new()),
        })
    }

    async fn kick_worker(self: &Arc<Self>) {
        {
            let mut guard = self.state.lock().await;
            if guard.worker_running {
                return;
            }
            let Some(first) = guard.pop_next() else {
                return;
            };
            guard.worker_running = true;
            guard.processing = Some(first);
        }

        let this = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                let current = {
                    let guard = this.state.lock().await;
                    guard.processing.clone()
                };
                let Some(entry) = current else {
                    let mut guard = this.state.lock().await;
                    guard.worker_running = false;
                    break;
                };

                let fetch_fut = (this.fetch_image)(entry.index);
                let result = tokio::select! {
                    _ = this.shutdown.notified() => break,
                    res = fetch_fut => res,
                };

                let delay_after = {
                    let mut guard = this.state.lock().await;
                    if guard.is_current_slot(&entry) {
                        match result {
                            Ok(bytes) => {
                                guard.failed.remove(&entry.key);
                                guard.set_cached(entry.key.clone(), bytes, this.max_cached);
                            }
                            Err(err) => {
                                guard.failed.insert(entry.key.clone(), err.detail().to_string());
                            }
                        }
                    }
                    if guard.processing.as_ref().is_some_and(|p| p.key == entry.key) {
                        guard.processing = None;
                    }
                    if let Some(urgent) = guard.priority_queue.pop_front() {
                        guard.processing = Some(urgent);
                        false
                    } else {
                        !guard.background_queue.is_empty() && this.inter_frame_delay_ms > 0
                    }
                };

                if delay_after {
                    tokio::select! {
                        _ = this.shutdown.notified() => break,
                        _ = tokio::time::sleep(Duration::from_millis(this.inter_frame_delay_ms)) => {}
                    }
                }

                let mut guard = this.state.lock().await;
                if guard.processing.is_none() {
                    if let Some(next_entry) = guard.pop_next() {
                        guard.processing = Some(next_entry);
                    } else {
                        guard.worker_running = false;
                        break;
                    }
                }
            }
        });
    }

    pub async fn annotate(
        self: &Arc<Self>,
        images: &[DriverImageSummary],
    ) -> (Vec<AnnotatedRecentImage>, ImageQueueSnapshot) {
        {
            let mut guard = self.state.lock().await;
            for image in images {
                if let Some(prev) = guard.known_frames.get(&image.index).cloned() {
                    if prev.taken_at != image.taken_at {
                        let old_key = frame_key(prev.index, &prev.taken_at);
                        guard.cache.remove(&old_key);
                        guard.cache_order.retain(|k| k != &old_key);
                        guard.failed.remove(&old_key);
                        guard.remove_from_queues(&old_key);
                    }
                } else if !image.taken_at.is_empty() {
                    let placeholder_key = frame_key(image.index, "");
                    guard.cache.remove(&placeholder_key);
                    guard.cache_order.retain(|k| k != &placeholder_key);
                    guard.failed.remove(&placeholder_key);
                    guard.remove_from_queues(&placeholder_key);
                }
                guard.known_frames.insert(image.index, image.clone());
            }

            if self.auto_queue_latest > 0 {
                let start = images.len().saturating_sub(self.auto_queue_latest);
                let to_warm: Vec<QueueEntry> = images[start..]
                    .iter()
                    .rev()
                    .map(|img| QueueEntry {
                        index: img.index,
                        key: frame_key(img.index, &img.taken_at),
                    })
                    .filter(|entry| {
                        !guard.cache.contains_key(&entry.key)
                            && !guard.failed.contains_key(&entry.key)
                            && !guard.is_queued_or_processing(&entry.key)
                    })
                    .collect();
                for entry in to_warm.into_iter().rev() {
                    guard.background_queue.push_front(entry);
                }
            }
        }

        self.kick_worker().await;

        let guard = self.state.lock().await;
        let mut ready_count = 0usize;
        let mut failed_count = 0usize;
        let recent = images
            .iter()
            .map(|img| {
                let key = frame_key(img.index, &img.taken_at);
                let preview_state = if guard.cache.contains_key(&key) {
                    ready_count += 1;
                    ObservatoryImagePreviewState::Ready
                } else if guard.failed.contains_key(&key) {
                    failed_count += 1;
                    ObservatoryImagePreviewState::Failed
                } else if guard.processing.as_ref().is_some_and(|p| p.key == key) {
                    ObservatoryImagePreviewState::Processing
                } else if guard.priority_queue.iter().any(|e| e.key == key)
                    || guard.background_queue.iter().any(|e| e.key == key)
                {
                    ObservatoryImagePreviewState::Queued
                } else {
                    ObservatoryImagePreviewState::Idle
                };
                AnnotatedRecentImage {
                    index: img.index,
                    image_type: img.image_type.clone(),
                    taken_at: img.taken_at.clone(),
                    target_name: img.target_name.clone(),
                    filter: img.filter.clone(),
                    exposure_sec: img.exposure_sec,
                    hfr: img.hfr,
                    stars: img.stars,
                    preview_state: Some(preview_state),
                }
            })
            .collect();

        let queued_indices = guard
            .priority_queue
            .iter()
            .chain(guard.background_queue.iter())
            .map(|e| e.index)
            .collect();

        let snapshot = ImageQueueSnapshot {
            processing_index: guard.processing.as_ref().map(|p| p.index),
            queued_indices,
            ready_count,
            failed_count,
        };
        (recent, snapshot)
    }

    pub async fn request(self: &Arc<Self>, index: usize, retry: bool) -> ObservatoryImageResult {
        let should_kick = {
            let mut guard = self.state.lock().await;
            let taken_at = guard
                .known_frames
                .get(&index)
                .map(|f| f.taken_at.clone())
                .unwrap_or_default();
            let key = frame_key(index, &taken_at);

            if retry {
                guard.cache.remove(&key);
                guard.cache_order.retain(|cached| cached != &key);
                guard.failed.remove(&key);
            } else if let Some(bytes) = guard.touch_cached(&key) {
                return ObservatoryImageResult::Ready {
                    jpeg_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
                };
            } else if let Some(detail) = guard.failed.get(&key) {
                return ObservatoryImageResult::Failed {
                    detail: detail.clone(),
                };
            }
            if guard.processing.as_ref().is_some_and(|p| p.key == key) {
                let len = 1 + guard.priority_queue.len() + guard.background_queue.len();
                return ObservatoryImageResult::Processing {
                    queue_position: 0,
                    queue_length: len as i64,
                };
            }
            guard.remove_from_queues(&key);
            guard.priority_queue.push_front(QueueEntry { index, key: key.clone() });
            true
        };

        if should_kick {
            self.kick_worker().await;
        }

        let guard = self.state.lock().await;
        let taken_at = guard
            .known_frames
            .get(&index)
            .map(|f| f.taken_at.clone())
            .unwrap_or_default();
        let key = frame_key(index, &taken_at);
        if let Some(bytes) = guard.cache.get(&key) {
            return ObservatoryImageResult::Ready {
                jpeg_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
            };
        }
        let active_count = usize::from(guard.processing.is_some());
        let queue_length = (active_count + guard.priority_queue.len() + guard.background_queue.len()) as i64;
        if guard.processing.as_ref().is_some_and(|p| p.key == key) {
            return ObservatoryImageResult::Processing {
                queue_position: 0,
                queue_length,
            };
        }
        let pos = guard
            .priority_queue
            .iter()
            .position(|e| e.key == key)
            .unwrap_or(0);
        ObservatoryImageResult::Queued {
            queue_position: (active_count + pos).max(1) as i64,
            queue_length,
        }
    }

    pub fn dispose(&self) {
        self.shutdown.notify_waiters();
    }
}

const NINA_EQUIPMENT: [(DeviceKind, &str, &str); 11] = [
    (DeviceKind::Mount, "Mount", "TelescopeSettings"),
    (DeviceKind::Camera, "Camera", "CameraSettings"),
    (DeviceKind::FilterWheel, "FilterWheel", "FilterWheelSettings"),
    (DeviceKind::Focuser, "Focuser", "FocuserSettings"),
    (DeviceKind::FlatPanel, "FlatDevice", "FlatDeviceSettings"),
    (DeviceKind::Rotator, "Rotator", "RotatorSettings"),
    (DeviceKind::Guider, "Guider", "GuiderSettings"),
    (DeviceKind::Dome, "Dome", "DomeSettings"),
    (DeviceKind::Switch, "Switch", "SwitchSettings"),
    (DeviceKind::Weather, "WeatherData", "WeatherDataSettings"),
    (DeviceKind::SafetyMonitor, "SafetyMonitor", "SafetyMonitorSettings"),
];

type AxisSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Hand-move speed when NINA doesn't tell us the mount's axis rates. The Advanced API sends
/// them as .NET tuples, which its JSON writer turns into empty objects, so in practice this
/// is what NINA rigs use until the plugin changes.
const NINA_FALLBACK_MOVE_RATE_DEG_S: f64 = 1.0;

/// Reads the plugin's one-line reply to a mount socket message.
fn mount_socket_reply(operation: &str, text: &str) -> Result<(), DriverError> {
    let body: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    if body.get("Success").and_then(Value::as_bool) == Some(false) {
        let detail = body
            .get("Error")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("NINA refused the move");
        return Err(DriverError::refused(operation, detail));
    }
    Ok(())
}

async fn next_socket_text(socket: &mut AxisSocket) -> Option<String> {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::Message;
    while let Some(message) = socket.next().await {
        match message {
            Ok(Message::Text(text)) => return Some(text.to_string()),
            Ok(Message::Close(_)) | Err(_) => return None,
            Ok(_) => continue,
        }
    }
    None
}

pub struct NinaDriver {
    base_url: String,
    root: String,
    http: reqwest::Client,
    sensor_width_px: Arc<Mutex<Option<f64>>>,
    /// The plugin's `/v2/mount` socket, held open for the length of a hand move.
    axis_socket: AsyncMutex<Option<AxisSocket>>,
}

impl NinaDriver {
    async fn equipment_status(&self) -> Result<[Value; NINA_EQUIPMENT.len()], DriverError> {
        if let Ok(Ok(info)) = tokio::time::timeout(
            Duration::from_secs(1),
            self.call("read equipment", "/equipment/info"),
        )
        .await
        {
            if NINA_EQUIPMENT.iter().all(|&(_, key, _)| info.get(key).is_some_and(Value::is_object)) {
                return Ok(NINA_EQUIPMENT.map(|(_, key, _)| info[key].clone()));
            }
        }

        // Older versions of the plugin only expose per-device reads.
        let results = futures_util::future::join_all(NINA_EQUIPMENT.map(|(kind, _, _)| async move {
            let path = format!("/equipment/{}/info", device_slug(kind));
            match kind {
                DeviceKind::Mount | DeviceKind::Camera | DeviceKind::FilterWheel | DeviceKind::SafetyMonitor => {
                    self.call("status", &path).await
                }
                _ => self.read_optional(&path, Value::Null).await,
            }
        }))
        .await;
        let mut equipment = std::array::from_fn(|_| Value::Null);
        for (slot, result) in equipment.iter_mut().zip(results) {
            *slot = result?;
        }
        Ok(equipment)
    }

    pub fn new(base_url: impl Into<String>) -> Self {
        let raw = base_url.into();
        let trimmed = raw.trim_end_matches('/').to_string();
        let root = format!("{trimmed}/v2/api");
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("nina http client");
        Self {
            base_url: trimmed,
            root,
            http,
            sensor_width_px: Arc::new(Mutex::new(None)),
            axis_socket: AsyncMutex::new(None),
        }
    }

    fn mount_socket_url(&self) -> String {
        let socket_base = if let Some(rest) = self.base_url.strip_prefix("https://") {
            format!("wss://{rest}")
        } else if let Some(rest) = self.base_url.strip_prefix("http://") {
            format!("ws://{rest}")
        } else {
            format!("ws://{}", self.base_url)
        };
        format!("{socket_base}/v2/mount")
    }

    /// The mount's fastest manual rate on the axis this direction turns, like NINA's own
    /// buttons use.
    async fn manual_move_rate(&self, direction: MoveDirection) -> f64 {
        let key = if direction.is_ra() {
            "PrimaryAxisRates"
        } else {
            "SecondaryAxisRates"
        };
        self.call("read mount", "/equipment/mount/info")
            .await
            .ok()
            .and_then(|info| info.get(key).and_then(max_axis_rate))
            .unwrap_or(NINA_FALLBACK_MOVE_RATE_DEG_S)
    }

    async fn call_params(&self, operation: &str, path: &str, params: &[(&str, String)]) -> Result<Value, DriverError> {
        let mut req = self
            .http
            .get(format!("{}{}", self.root, path))
            .timeout(Duration::from_secs(30));
        if !params.is_empty() {
            req = req.query(params);
        }
        let resp = req.send().await.map_err(|err| {
            DriverError::unreachable(operation, format!("NINA did not answer at {} ({err})", self.base_url))
        })?;
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.map_err(|_| {
            DriverError::unreachable(
                operation,
                format!("NINA answered HTTP {status} without an Advanced API body. Is the Advanced API plugin installed and on v2?"),
            )
        })?;
        let success = body.get("Success").and_then(|v| v.as_bool()).unwrap_or(false);
        if !success {
            let err_msg = body
                .get("Error")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("NINA refused the request");
            return Err(DriverError::refused(operation, err_msg));
        }
        Ok(body.get("Response").cloned().unwrap_or(Value::Null))
    }

    async fn call(&self, operation: &str, path: &str) -> Result<Value, DriverError> {
        self.call_params(operation, path, &[]).await
    }

    async fn read_optional(&self, path: &str, fallback: Value) -> Result<Value, DriverError> {
        match self.call("status", path).await {
            Ok(v) => Ok(v),
            Err(err @ DriverError::Unreachable { .. }) if err.detail().starts_with("NINA did not answer") => {
                Err(err)
            }
            Err(_) => Ok(fallback),
        }
    }

    async fn post_json(&self, operation: &str, path: &str, body: String) -> Result<Value, DriverError> {
        let resp = self
            .http
            .post(format!("{}{}", self.root, path))
            .timeout(Duration::from_secs(30))
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await
            .map_err(|err| {
                DriverError::unreachable(operation, format!("NINA did not answer at {} ({err})", self.base_url))
            })?;
        let status = resp.status().as_u16();
        let envelope: Value = resp.json().await.map_err(|_| {
            DriverError::unreachable(
                operation,
                format!("NINA answered HTTP {status} without an Advanced API body."),
            )
        })?;
        let success = envelope.get("Success").and_then(|v| v.as_bool()).unwrap_or(false);
        if !success {
            let err_msg = envelope
                .get("Error")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("NINA refused the request");
            return Err(DriverError::refused(operation, err_msg));
        }
        Ok(envelope.get("Response").cloned().unwrap_or(Value::Null))
    }

    fn optional_reading(val: Option<&Value>) -> Option<f64> {
        let v = val?;
        if let Some(n) = v.as_f64() {
            return if n.is_finite() { Some(n) } else { None };
        }
        if let Some(s) = v.as_str() {
            if let Ok(n) = s.trim().parse::<f64>() {
                return if n.is_finite() { Some(n) } else { None };
            }
        }
        None
    }

    fn reading(val: Option<&Value>) -> f64 {
        Self::optional_reading(val).unwrap_or(0.0)
    }

    fn connected_name(val: &Value) -> (bool, String) {
        let connected = val.get("Connected").and_then(|v| v.as_bool()).unwrap_or(false);
        let name = val
            .get("Name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        (connected, name)
    }

    fn value_to_string(val: Value) -> String {
        match val {
            Value::String(s) => s,
            Value::Bool(b) => b.to_string(),
            Value::Number(n) => n.to_string(),
            Value::Null => String::new(),
            other => other.to_string(),
        }
    }
}

fn device_slug(kind: DeviceKind) -> &'static str {
    match kind {
        DeviceKind::Mount => "mount",
        DeviceKind::Camera => "camera",
        DeviceKind::FilterWheel => "filterwheel",
        DeviceKind::Focuser => "focuser",
        DeviceKind::Rotator => "rotator",
        DeviceKind::Guider => "guider",
        DeviceKind::Dome => "dome",
        DeviceKind::FlatPanel => "flatdevice",
        DeviceKind::Switch => "switch",
        DeviceKind::Weather => "weather",
        DeviceKind::SafetyMonitor => "safetymonitor",
    }
}

#[async_trait]
impl ObservatoryDriver for NinaDriver {
    fn name(&self) -> &'static str {
        "NINA"
    }

    fn capabilities(&self) -> ObservatoryCapabilities {
        nina_capabilities()
    }

    async fn ping(&self) -> Result<(), DriverError> {
        let v = self.call("ping", "/version").await?;
        if v.is_string() {
            Ok(())
        } else {
            Err(DriverError::unreachable(
                "ping",
                format!("Unexpected response shape from /version at {}", self.base_url),
            ))
        }
    }

    async fn status(&self) -> Result<DriverStatus, DriverError> {
        let img_params = [("all", "true".to_string())];
        let prof_params = [("active", "true".to_string())];
        let (equipment, seq_res, imgs_res, profile_res) = tokio::join!(
            self.equipment_status(),
            self.call("read sequence", "/sequence/json"),
            self.call_params("read images", "/image-history", &img_params),
            self.call_params("read profile", "/profile/show", &prof_params),
        );

        let equipment = equipment?;
        let [mount, camera, filter_wheel, focuser, flat_panel, rotator, .., safety] = &equipment;

        let sequence = seq_res.ok().and_then(|v| sequence_activity(&v));
        let recent_images = imgs_res
            .ok()
            .and_then(|v| {
                v.as_array().map(|arr| {
                    let all: Vec<DriverImageSummary> = arr
                        .iter()
                        .enumerate()
                        .filter_map(|(i, item)| image_summary(i, item))
                        .collect();
                    let start = all.len().saturating_sub(RECENT_IMAGES);
                    all[start..].to_vec()
                })
            })
            .unwrap_or_default();

        let profile = profile_res.ok();
        let (profile_focal_mm, profile_site) = match profile.as_ref() {
            Some(prof) => {
                let fl = prof
                    .get("TelescopeSettings")
                    .and_then(|s| s.get("FocalLength"))
                    .and_then(|v| v.as_f64())
                    .filter(|n| n.is_finite() && *n > 0.0);
                let astro = prof.get("AstrometrySettings");
                let lat = astro.and_then(|a| a.get("Latitude")).and_then(|v| v.as_f64());
                let lon = astro.and_then(|a| a.get("Longitude")).and_then(|v| v.as_f64());
                let elev = astro.and_then(|a| a.get("Elevation")).and_then(|v| v.as_f64()).unwrap_or(0.0);
                let site = match (lat, lon) {
                    (Some(la), Some(lo)) if la.is_finite() && lo.is_finite() && (la != 0.0 || lo != 0.0) => {
                        Some(Site {
                            latitude_deg: la,
                            longitude_deg: lo,
                            elevation_m: if elev.is_finite() { elev } else { 0.0 },
                        })
                    }
                    _ => None,
                };
                (fl, site)
            }
            None => (None, None),
        };

        let devices: Vec<_> = NINA_EQUIPMENT.iter().zip(&equipment).map(|(&(kind, _, settings), info)| {
            let (connected, name) = Self::connected_name(info);
            let configured = profile_device(profile.as_ref(), settings, kind);
            DeviceState { kind, connected, name, configured }
        }).collect();
        let mount_conn = devices[0].connected;
        let cam_conn = devices[1].connected;
        let cam_name = devices[1].name.clone();
        let fw_conn = devices[2].connected;
        let foc_conn = devices[3].connected;
        let flat_conn = devices[4].connected;
        let rot_conn = devices[5].connected;
        let safe_conn = devices.last().is_some_and(|device| device.connected);

        let cam_x = camera.get("XSize").and_then(|v| v.as_f64()).filter(|n| n.is_finite() && *n > 0.0);
        let cam_y = camera.get("YSize").and_then(|v| v.as_f64()).filter(|n| n.is_finite() && *n > 0.0);
        let cam_px = camera.get("PixelSize").and_then(|v| v.as_f64()).filter(|n| n.is_finite() && *n > 0.0);
        if cam_conn {
            if let Some(x) = cam_x {
                *self.sensor_width_px.lock().unwrap() = Some(x);
            }
        }

        let mount_site = if mount_conn
            && !mount.get("SiteLatitude").is_none_or(Value::is_null)
            && !mount.get("SiteLongitude").is_none_or(Value::is_null)
        {
            Some(Site {
                latitude_deg: Self::reading(mount.get("SiteLatitude")),
                longitude_deg: Self::reading(mount.get("SiteLongitude")),
                elevation_m: Self::reading(mount.get("SiteElevation")),
            })
        } else {
            profile_site
        };

        let side_of_pier = match mount.get("SideOfPier").and_then(|v| v.as_str()) {
            Some("pierEast") => SideOfPier::East,
            Some("pierWest") => SideOfPier::West,
            _ => SideOfPier::Unknown,
        };

        let filters: Vec<String> = resolve_nina_filter_slots(filter_wheel, profile.as_ref(), &[])
            .into_iter()
            .map(|s| s.name)
            .collect();

        let current_filter = if fw_conn {
            filter_wheel
                .get("SelectedFilter")
                .and_then(|sf| sf.get("Name"))
                .and_then(|n| n.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        } else {
            None
        };

        let flat_status = if flat_conn {
            let cover_state = match flat_panel.get("CoverState").and_then(|v| v.as_str()) {
                Some("NeitherOpenNorClosed" | "Moving") => FlatCoverState::Moving,
                Some("Error") => FlatCoverState::Error,
                Some("Open") => FlatCoverState::Open,
                Some("Closed") => FlatCoverState::Closed,
                _ => FlatCoverState::Unknown,
            };
            Some(FlatPanelStatus {
                cover_state,
                light_on: flat_panel.get("LightOn").and_then(|v| v.as_bool()) == Some(true),
                brightness: Self::reading(flat_panel.get("Brightness")),
                min_brightness: Self::reading(flat_panel.get("MinBrightness")),
                max_brightness: Self::reading(flat_panel.get("MaxBrightness")),
                supports_open_close: flat_panel.get("SupportsOpenClose").and_then(|v| v.as_bool()) != Some(false),
                supports_on_off: flat_panel.get("SupportsOnOff").and_then(|v| v.as_bool()) != Some(false),
            })
        } else {
            None
        };

        let focuser_steps = focuser_step_sizes(profile.as_ref());
        let rotator_status = if rot_conn {
            Self::optional_reading(rotator.get("MechanicalPosition"))
                .or_else(|| Self::optional_reading(rotator.get("Position")))
                .map(|deg| RotatorStatus {
                    mechanical_position_deg: deg,
                    moving: rotator.get("IsMoving").and_then(|v| v.as_bool()) == Some(true),
                })
        } else {
            None
        };

        let focuser_status = if foc_conn {
            Self::optional_reading(focuser.get("Position")).map(|pos| FocuserStatus {
                position: pos.round() as i64,
                moving: focuser.get("IsMoving").and_then(|v| v.as_bool()) == Some(true),
                step_sizes: focuser_steps,
            })
        } else {
            None
        };

        let optics = match (cam_conn, cam_x, cam_y, cam_px, profile_focal_mm) {
            (true, Some(w), Some(h), Some(px), Some(fl)) => Some(Optics {
                width_px: w,
                height_px: h,
                pixel_size_um: px,
                focal_length_mm: fl,
            }),
            _ => None,
        };

        Ok(DriverStatus {
            driver: "NINA".to_string(),
            capabilities: nina_capabilities(),
            devices,
            site: mount_site,
            mount: DriverMountStatus {
                connected: mount_conn,
                ra_deg: Self::reading(mount.get("RightAscension")) * 15.0,
                dec_deg: Self::reading(mount.get("Declination")),
                altitude_deg: Self::reading(mount.get("Altitude")),
                azimuth_deg: Self::reading(mount.get("Azimuth")),
                side_of_pier,
                parked: mount.get("AtPark").and_then(|v| v.as_bool()) == Some(true),
                tracking: mount.get("TrackingEnabled").and_then(|v| v.as_bool()) == Some(true),
                slewing: mount.get("Slewing").and_then(|v| v.as_bool()) == Some(true),
                at_home: mount.get("AtHome").and_then(|v| v.as_bool()),
            },
            camera: DriverCameraStatus {
                connected: cam_conn,
                name: cam_name,
                temperature_c: camera.get("Temperature").and_then(|v| v.as_f64()).filter(|n| n.is_finite()),
                target_temperature_c: Self::optional_reading(camera.get("TargetTemp")),
                cooler_on: camera.get("CoolerOn").and_then(|v| v.as_bool()),
                can_set_temperature: camera.get("CanSetTemperature").and_then(|v| v.as_bool()),
                cooler_power_pct: Self::optional_reading(camera.get("CoolerPower")),
                sensor: cam_conn.then(|| camera_sensor(camera)).flatten(),
                exposing: camera.get("IsExposing").and_then(|v| v.as_bool()).unwrap_or(false),
            },
            filters,
            current_filter,
            flat_panel: flat_status,
            focuser: focuser_status,
            filter_moving: fw_conn.then(|| filter_wheel.get("IsMoving").and_then(|v| v.as_bool()) == Some(true)),
            rotator: rotator_status,
            safe: if safe_conn {
                safety.get("IsSafe").and_then(|v| v.as_bool())
            } else {
                None
            },
            sequence,
            recent_images,
            optics,
        })
    }

    async fn mount(&self, action: MountAction) -> Result<String, DriverError> {
        let resp = match action {
            MountAction::Home => self.call("home mount", "/equipment/mount/home").await?,
            MountAction::Park => self.call("park", "/equipment/mount/park").await?,
            MountAction::Unpark => self.call("unpark", "/equipment/mount/unpark").await?,
            MountAction::Stop => self.call("stop slew", "/equipment/mount/slew/stop").await?,
            MountAction::Slew { target, center } => {
                self.call_params(
                    "slew",
                    "/equipment/mount/slew",
                    &[
                        ("ra", target.ra_deg.to_string()),
                        ("dec", target.dec_deg.to_string()),
                        ("center", center.to_string()),
                        ("waitForResult", "false".to_string()),
                    ],
                )
                .await?
            }
        };
        Ok(Self::value_to_string(resp))
    }

    async fn move_axis(&self, direction: MoveDirection, moving: bool) -> Result<(), DriverError> {
        use futures_util::SinkExt;
        use tokio_tungstenite::tungstenite::Message;

        let operation = if moving { "move mount" } else { "stop mount move" };
        let rate = if moving {
            self.manual_move_rate(direction).await
        } else {
            0.0
        };
        let message = serde_json::json!({ "direction": direction.as_str(), "rate": rate }).to_string();
        let mut socket = self.axis_socket.lock().await;
        let mut last_error = String::new();
        // One retry: a socket left over from an earlier move may have gone stale.
        for _ in 0..2 {
            if socket.is_none() {
                let url = self.mount_socket_url();
                let opened = tokio::time::timeout(
                    Duration::from_secs(5),
                    tokio_tungstenite::connect_async(url.as_str()),
                )
                .await;
                match opened {
                    Ok(Ok((ws, _))) => *socket = Some(ws),
                    Ok(Err(err)) => {
                        return Err(DriverError::unreachable(
                            operation,
                            format!("Could not open NINA's mount socket at {url} ({err}). Is the Advanced API plugin up to date?"),
                        ))
                    }
                    Err(_) => {
                        return Err(DriverError::unreachable(
                            operation,
                            format!("NINA's mount socket at {url} did not answer."),
                        ))
                    }
                }
            }
            let Some(ws) = socket.as_mut() else { continue };
            if let Err(err) = ws.send(Message::Text(message.clone().into())).await {
                *socket = None;
                last_error = err.to_string();
                continue;
            }
            let result = match tokio::time::timeout(Duration::from_secs(3), next_socket_text(ws)).await {
                Ok(Some(text)) => mount_socket_reply(operation, &text),
                Ok(None) => {
                    *socket = None;
                    last_error = "the socket closed".to_string();
                    continue;
                }
                Err(_) => {
                    // A late reply would be read as the answer to the next message.
                    *socket = None;
                    return Err(DriverError::unreachable(
                        operation,
                        "NINA's mount socket did not answer.",
                    ));
                }
            };
            if !moving {
                if let Some(mut ws) = socket.take() {
                    let _ = ws.close(None).await;
                }
            }
            return result;
        }
        Err(DriverError::unreachable(
            operation,
            format!("Lost NINA's mount socket ({last_error})."),
        ))
    }

    async fn equipment(&self, command: ObservatoryEquipmentCommand) -> Result<String, DriverError> {
        let resp = match command {
            ObservatoryEquipmentCommand::Device { kind, action } => {
                let act = match action {
                    DeviceConnectionAction::Connect => "connect",
                    DeviceConnectionAction::Disconnect => "disconnect",
                };
                self.call(
                    &format!("{act} {}", kind.as_str()),
                    &format!("/equipment/{}/{act}", device_slug(kind)),
                )
                .await?
            }
            ObservatoryEquipmentCommand::MountMove { .. } => {
                return Err(DriverError::refused(
                    "move mount",
                    "Hand moves go through the node's move relay, not the driver.",
                ))
            }
            ObservatoryEquipmentCommand::Mount { action } => match action {
                MountManualAction::TrackingOn => {
                    self.call_params("enable tracking", "/equipment/mount/tracking", &[("mode", "0".into())])
                        .await?
                }
                MountManualAction::TrackingOff => {
                    self.call_params("disable tracking", "/equipment/mount/tracking", &[("mode", "4".into())])
                        .await?
                }
                MountManualAction::Home => return self.mount(MountAction::Home).await,
                MountManualAction::Park => return self.mount(MountAction::Park).await,
                MountManualAction::Unpark => return self.mount(MountAction::Unpark).await,
                MountManualAction::Stop => return self.mount(MountAction::Stop).await,
            },
            ObservatoryEquipmentCommand::Camera { command } => match command {
                CameraManualCommand::Capture {
                    duration_sec,
                    gain,
                    solve,
                    save,
                } => {
                    let mut params = vec![
                        ("duration", duration_sec.to_string()),
                        ("waitForResult", "false".to_string()),
                        ("omitImage", "true".to_string()),
                        ("save", save.unwrap_or(true).to_string()),
                        ("solve", solve.unwrap_or(false).to_string()),
                    ];
                    if let Some(g) = gain {
                        params.push(("gain", g.to_string()));
                    }
                    self.call_params("capture image", "/equipment/camera/capture", &params)
                        .await?
                }
                CameraManualCommand::Abort => {
                    self.call("abort exposure", "/equipment/camera/abort-exposure")
                        .await?
                }
                CameraManualCommand::Cool { temperature_c } => {
                    self.call_params(
                        "cool camera",
                        "/equipment/camera/cool",
                        &[
                            ("temperature", temperature_c.to_string()),
                            ("cancel", "false".to_string()),
                            ("minutes", "-1".to_string()),
                        ],
                    )
                    .await?
                }
                CameraManualCommand::Warm => {
                    self.call_params(
                        "warm camera",
                        "/equipment/camera/warm",
                        &[("cancel", "false".to_string()), ("minutes", "-1".to_string())],
                    )
                    .await?
                }
                // The Advanced API has no cooler switch; a zero-minute warm turns it off straight away.
                CameraManualCommand::CoolerOff => {
                    self.call_params(
                        "turn cooler off",
                        "/equipment/camera/warm",
                        &[("cancel", "false".to_string()), ("minutes", "0".to_string())],
                    )
                    .await?
                }
            },
            ObservatoryEquipmentCommand::Rotator { command } => match command {
                RotatorManualCommand::Move { mechanical_deg } => {
                    self.call_params(
                        "rotate",
                        "/equipment/rotator/move-mechanical",
                        &[("position", mechanical_deg.to_string())],
                    )
                    .await?
                }
                RotatorManualCommand::Stop => self.call("stop rotator", "/equipment/rotator/stop-move").await?,
            },
            ObservatoryEquipmentCommand::FilterWheel {
                command: FilterWheelManualCommand::Select { filter },
            } => {
                let wheel = self.call("read filters", "/equipment/filterwheel/info").await?;
                let avail = wheel
                    .get("AvailableFilters")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                let mut filters = Vec::new();
                for (idx, item) in avail.into_iter().enumerate() {
                    if let Some(name) = item.get("Name").and_then(|n| n.as_str()) {
                        let id = item.get("Id").and_then(|i| i.as_i64()).unwrap_or(idx as i64);
                        filters.push((name.to_string(), id));
                    }
                }
                let Some((_, slot_id)) = filters.iter().find(|(n, _)| n == &filter) else {
                    let list = filters
                        .iter()
                        .map(|(n, _)| n.as_str())
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(DriverError::refused(
                        "change filter",
                        format!(
                            "NINA's filter wheel has no {filter}. Its filters: {}.",
                            if list.is_empty() { "none" } else { &list }
                        ),
                    ));
                };
                self.call_params(
                    "change filter",
                    "/equipment/filterwheel/change-filter",
                    &[("filterId", slot_id.to_string())],
                )
                .await?
            }
            ObservatoryEquipmentCommand::FlatPanel { command } => match command {
                FlatPanelManualCommand::OpenCover => {
                    self.call_params("open flat panel cover", "/equipment/flatdevice/set-cover", &[("closed", "false".into())])
                        .await?
                }
                FlatPanelManualCommand::CloseCover => {
                    self.call_params("close flat panel cover", "/equipment/flatdevice/set-cover", &[("closed", "true".into())])
                        .await?
                }
                FlatPanelManualCommand::LightOn => {
                    self.call_params("turn flat panel light on", "/equipment/flatdevice/set-light", &[("on", "true".into())])
                        .await?
                }
                FlatPanelManualCommand::LightOff => {
                    self.call_params("turn flat panel light off", "/equipment/flatdevice/set-light", &[("on", "false".into())])
                        .await?
                }
                FlatPanelManualCommand::SetBrightness { brightness } => {
                    self.call_params(
                        "set flat panel brightness",
                        "/equipment/flatdevice/set-brightness",
                        &[("brightness", brightness.to_string())],
                    )
                    .await?
                }
            },
            ObservatoryEquipmentCommand::Focuser { command } => match command {
                FocuserManualCommand::Autofocus => {
                    self.call_params("autofocus", "/equipment/focuser/auto-focus", &[("cancel", "false".into())])
                        .await?
                }
                FocuserManualCommand::CancelAutofocus => {
                    self.call_params("cancel autofocus", "/equipment/focuser/auto-focus", &[("cancel", "true".into())])
                        .await?
                }
                FocuserManualCommand::Stop => {
                    self.call("stop focuser", "/equipment/focuser/stop-move").await?
                }
                FocuserManualCommand::Move { position } => {
                    self.call_params(
                        "move focuser",
                        "/equipment/focuser/move",
                        &[("position", position.to_string())],
                    )
                    .await?
                }
            },
            ObservatoryEquipmentCommand::Guider { command } => match command {
                GuiderManualCommand::Start { calibrate } => {
                    self.call_params(
                        "start guiding",
                        "/equipment/guider/start",
                        &[("calibrate", calibrate.unwrap_or(false).to_string())],
                    )
                    .await?
                }
                GuiderManualCommand::Stop => {
                    self.call("stop guiding", "/equipment/guider/stop").await?
                }
            },
            ObservatoryEquipmentCommand::Dome { action } => {
                let slug = match action {
                    DomeManualAction::Open => "open",
                    DomeManualAction::Close => "close",
                    DomeManualAction::Park => "park",
                    DomeManualAction::Home => "home",
                    DomeManualAction::Stop => "stop",
                };
                self.call(&format!("{slug} dome"), &format!("/equipment/dome/{slug}"))
                    .await?
            }
        };
        Ok(Self::value_to_string(resp))
    }

    async fn read_sequence(&self) -> Result<Value, DriverError> {
        self.call("read sequence", "/sequence/state").await
    }

    async fn load_sequence(
        &self,
        sequence: &ObservatorySequence,
        session: &RigSessionConfig,
    ) -> Result<SessionOutline, DriverError> {
        let profile_params = [("active", "true".to_string())];
        let (profile, camera, wheel) = tokio::join!(
            self.call_params("read profile", "/profile/show", &profile_params),
            self.read_optional("/equipment/camera/info", Value::Null),
            self.read_optional("/equipment/filterwheel/info", Value::Null),
        );
        let profile = profile?;
        let equipment = session_equipment(&profile, &camera.unwrap_or(Value::Null));
        let filters = resolve_nina_filter_slots(
            &wheel.unwrap_or(Value::Null),
            Some(&profile),
            &session.known_filters,
        );

        let missing: Vec<&str> = sequence
            .exposures
            .iter()
            .filter_map(|row| row.filter.as_deref())
            .filter(|f| !filters.iter().any(|candidate| candidate.name == *f))
            .collect();
        if !missing.is_empty() {
            let avail_names = filters
                .iter()
                .map(|f| f.name.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            return Err(DriverError::refused(
                "load sequence",
                format!(
                    "NINA's filter wheel has no {}. Its filters: {}.",
                    missing.join(", "),
                    if avail_names.is_empty() {
                        "none"
                    } else {
                        &avail_names
                    }
                ),
            ));
        }

        let powerups = self.call("read plugins", "/application/plugins").await.ok().and_then(|v| {
            v.as_array()
                .map(|names| names.iter().filter_map(Value::as_str).any(is_powerups_plugin))
        });
        let plan = resolve_session(session, sequence, equipment);
        let body = to_nina_sequence_json(sequence, &plan, &filters, powerups);
        let _ = self.post_json("load sequence", "/sequence/load", body).await?;
        let mut summary = outline(&plan, sequence);
        if powerups != Some(true) {
            summary.on_unsafe.clear();
        }
        Ok(summary)
    }

    async fn run_sequence(&self, action: SequenceRunAction) -> Result<(), DriverError> {
        let slug = match action {
            SequenceRunAction::Start => "start",
            SequenceRunAction::Stop => "stop",
        };
        let _ = self
            .call(&format!("{slug} sequence"), &format!("/sequence/{slug}"))
            .await?;
        Ok(())
    }

    async fn guiding(&self) -> Result<Option<ObservatoryGuiding>, DriverError> {
        let info = self.call("read guider", "/equipment/guider/info").await?;
        if info.get("Connected").and_then(|v| v.as_bool()) != Some(true) {
            return Ok(None);
        }
        let graph = self.call("read guide graph", "/equipment/guider/graph").await?;
        let mut history = match guiding_history(&graph) {
            Some(h) => h,
            None => return Ok(None),
        };
        history.state = info
            .get("State")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        Ok(Some(history))
    }

    async fn image(&self, index: usize) -> Result<Vec<u8>, DriverError> {
        let width = *self.sensor_width_px.lock().unwrap();
        let scale = preview_scale_for_sensor_width(width);
        let resp = self
            .http
            .get(format!("{}/image/{index}", self.root))
            .query(&[
                ("stream", "true"),
                ("resize", "true"),
                ("scale", &scale.to_string()),
                ("quality", "68"),
                ("autoPrepare", "true"),
            ])
            .timeout(Duration::from_secs(60))
            .send()
            .await
            .map_err(|err| {
                DriverError::unreachable(
                    "read image",
                    format!("NINA did not answer at {} ({err})", self.base_url),
                )
            })?;
        let status = resp.status().as_u16();
        if status != 200 {
            return Err(DriverError::refused(
                "read image",
                format!("NINA has no image {index} (HTTP {status})."),
            ));
        }
        let bytes = resp.bytes().await.map_err(|_| {
            DriverError::unreachable("read image", "NINA's image download was cut off.")
        })?;
        if !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
            return Err(DriverError::refused(
                "read image",
                format!("NINA did not return a JPEG preview for image {index}."),
            ));
        }
        Ok(bytes.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::SequenceTarget;
    use axum::{routing::{get, post}, Json, Router};
    use tokio::net::TcpListener;

    fn m42_plan() -> ObservatorySequence {
        ObservatorySequence {
            name: "M42 Plan".into(),
            target: SequenceTarget {
                name: "M42".into(),
                ra_deg: 83.82,
                dec_deg: -5.39,
                position_angle_deg: Some(15.0),
            },
            exposures: vec![SequenceExposure {
                filter: Some("Ha".into()),
                exposure_sec: 120.0,
                count: 10,
                gain: Some(100),
                binning: Some(1),
            }],
            dither_every: Some(2),
            min_altitude_deg: Some(25.0),
            rig_id: None,
        }
    }

    const FULL_RIG: SessionEquipment = SessionEquipment {
        mount: true,
        camera_cooler: true,
        flat_panel: true,
        safety_monitor: true,
        guider: true,
        focuser: true,
    };

    fn default_plan() -> SessionPlan {
        resolve_session(&RigSessionConfig::default(), &m42_plan(), FULL_RIG)
    }

    fn build(plan: &SessionPlan, powerups: Option<bool>) -> Value {
        serde_json::from_str(&to_nina_sequence_json(&m42_plan(), plan, &ha_filter(), powerups)).unwrap()
    }

    fn ha_filter() -> [FilterSlot; 1] {
        [FilterSlot { name: "Ha".into(), position: 1 }]
    }

    fn find_all<'v>(node: &'v Value, type_suffix: &str, out: &mut Vec<&'v Value>) {
        match node {
            Value::Object(map) => {
                if map.get("$type").and_then(Value::as_str).is_some_and(|t| t.starts_with(type_suffix)) {
                    out.push(node);
                }
                map.values().for_each(|v| find_all(v, type_suffix, out));
            }
            Value::Array(items) => items.iter().for_each(|v| find_all(v, type_suffix, out)),
            _ => {}
        }
    }

    fn item_types(container: &Value) -> Vec<String> {
        container["Items"]["$values"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["$type"].as_str().unwrap().split(',').next().unwrap().to_string())
            .collect()
    }

    #[test]
    fn session_areas_follow_the_resolved_plan() {
        let parsed = build(&default_plan(), Some(true));
        let areas = &parsed["Items"]["$values"];
        let start = &areas[0]["Items"]["$values"][0];
        assert_eq!(
            item_types(start),
            [
                "NINA.Sequencer.SequenceItem.Connect.ConnectAllEquipment",
                "NINA.Sequencer.SequenceItem.SafetyMonitor.WaitUntilSafe",
                "NINA.Sequencer.SequenceItem.Telescope.FindHome",
                "NINA.Sequencer.SequenceItem.FlatDevice.ToggleLight",
                "NINA.Sequencer.SequenceItem.FlatDevice.OpenCover",
                "NINA.Sequencer.SequenceItem.Connect.DisconnectEquipment",
                "NINA.Sequencer.SequenceItem.Camera.CoolCamera",
            ]
        );
        assert_eq!(start["Items"]["$values"][3]["OnOff"], false);
        assert_eq!(start["Items"]["$values"][5]["SelectedDevice"], "Flat Panel");
        assert_eq!(start["Items"]["$values"][6]["Temperature"], -10);

        let targets = &areas[1];
        let target_items = item_types(targets);
        assert_eq!(
            &target_items[..2],
            [
                "NINA.Sequencer.SequenceItem.Utility.WaitForTime",
                "NINA.Sequencer.SequenceItem.Utility.WaitForAltitude",
            ],
            "wait for darkness, then for the target to rise"
        );
        let dso = &targets["Items"]["$values"][2];
        assert_eq!(
            &item_types(dso)[..4],
            [
                "NINA.Sequencer.SequenceItem.Telescope.UnparkScope",
                "NINA.Sequencer.SequenceItem.Platesolving.CenterAndRotate",
                "NINA.Sequencer.SequenceItem.Autofocus.RunAutofocus",
                "NINA.Sequencer.SequenceItem.Guider.StartGuiding",
            ]
        );

        let end = &areas[2]["Items"]["$values"][0];
        assert_eq!(
            item_types(end),
            [
                "NINA.Sequencer.SequenceItem.Guider.StopGuiding",
                "NINA.Sequencer.SequenceItem.Connect.ConnectEquipment",
                "NINA.Sequencer.SequenceItem.FlatDevice.CloseCover",
                "NINA.Sequencer.SequenceItem.Connect.DisconnectEquipment",
                "NINA.Sequencer.SequenceItem.Telescope.ParkScope",
                "NINA.Sequencer.SequenceItem.Camera.WarmCamera",
                "NINA.Sequencer.SequenceItem.Connect.DisconnectAllEquipment",
            ]
        );
        assert_eq!(end["Items"]["$values"][1]["SelectedDevice"], "Flat Panel");
        assert_eq!(end["Items"]["$values"][3]["SelectedDevice"], "Flat Panel");

        assert_eq!(
            to_nina_sequence_json(&m42_plan(), &default_plan(), &ha_filter(), Some(true)),
            to_nina_sequence_json(&m42_plan(), &default_plan(), &ha_filter(), Some(true)),
            "the same inputs build byte-identical sequences"
        );
    }

    #[test]
    fn disconnect_at_end_false_omits_disconnect_all_equipment() {
        let config = RigSessionConfig {
            disconnect_at_end: false,
            ..RigSessionConfig::default()
        };
        let plan = resolve_session(&config, &m42_plan(), FULL_RIG);
        let parsed = build(&plan, Some(true));
        let areas = &parsed["Items"]["$values"];
        let start = &areas[0]["Items"]["$values"][0];
        assert_eq!(
            item_types(start),
            [
                "NINA.Sequencer.SequenceItem.Connect.ConnectAllEquipment",
                "NINA.Sequencer.SequenceItem.SafetyMonitor.WaitUntilSafe",
                "NINA.Sequencer.SequenceItem.Telescope.FindHome",
                "NINA.Sequencer.SequenceItem.FlatDevice.ToggleLight",
                "NINA.Sequencer.SequenceItem.FlatDevice.OpenCover",
                "NINA.Sequencer.SequenceItem.Connect.DisconnectEquipment",
                "NINA.Sequencer.SequenceItem.Camera.CoolCamera",
            ]
        );
        assert_eq!(start["Items"]["$values"][5]["SelectedDevice"], "Flat Panel");

        let end = &areas[2]["Items"]["$values"][0];
        assert_eq!(
            item_types(end),
            [
                "NINA.Sequencer.SequenceItem.Guider.StopGuiding",
                "NINA.Sequencer.SequenceItem.Connect.ConnectEquipment",
                "NINA.Sequencer.SequenceItem.FlatDevice.CloseCover",
                "NINA.Sequencer.SequenceItem.Connect.DisconnectEquipment",
                "NINA.Sequencer.SequenceItem.Telescope.ParkScope",
                "NINA.Sequencer.SequenceItem.Camera.WarmCamera",
            ]
        );
        assert_eq!(end["Items"]["$values"][1]["SelectedDevice"], "Flat Panel");
        assert_eq!(end["Items"]["$values"][3]["SelectedDevice"], "Flat Panel");
    }

    #[test]
    fn imaging_only_instance_has_no_guiding_or_dither() {
        let config = RigSessionConfig {
            guide: false,
            ..RigSessionConfig::default()
        };
        let plan = resolve_session(&config, &m42_plan(), FULL_RIG);
        let raw = to_nina_sequence_json(&m42_plan(), &plan, &ha_filter(), Some(false));
        assert!(!raw.contains("Guider."), "no guider instructions at all");
    }

    #[test]
    fn powerups_sequences_always_resume_after_a_roof_closure() {
        let parsed = build(&default_plan(), Some(true));
        let mut triggers = Vec::new();
        find_all(&parsed, "WhenPlugin.When.WhenUnsafe", &mut triggers);
        assert_eq!(triggers.len(), 1, "one When Becomes Unsafe trigger");
        let wbu = &triggers[0]["Instructions"];
        assert_eq!(wbu["$type"], "WhenPlugin.When.IfContainer, WhenPlugin");
        assert_eq!(
            item_types(wbu),
            [
                "NINA.Sequencer.SequenceItem.Guider.StopGuiding",
                "NINA.Sequencer.SequenceItem.Telescope.ParkScope",
                "WhenPlugin.When.OnceSafe",
            ]
        );
        let once_safe = &wbu["Items"]["$values"][2];
        assert_eq!(once_safe["Parent"]["$ref"], wbu["$id"]);
        let resume = &once_safe["Instructions"];
        assert_eq!(resume["Name"], "Once Safe");
        assert_eq!(
            item_types(resume),
            [
                "NINA.Sequencer.SequenceItem.Telescope.UnparkScope",
                "NINA.Sequencer.SequenceItem.Platesolving.CenterAndRotate",
                "NINA.Sequencer.SequenceItem.Autofocus.RunAutofocus",
                "NINA.Sequencer.SequenceItem.Guider.StartGuiding",
            ]
        );
        let conditions: Vec<&str> = resume["Conditions"]["$values"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["$type"].as_str().unwrap())
            .collect();
        assert_eq!(
            conditions,
            [
                "NINA.Sequencer.Conditions.LoopCondition, NINA.Sequencer",
                "NINA.Sequencer.Conditions.SafetyMonitorCondition, NINA.Sequencer",
            ]
        );

        let plan = default_plan();
        let without = to_nina_sequence_json(&m42_plan(), &plan, &ha_filter(), Some(false));
        assert!(!without.contains("WhenPlugin"), "NINA can't load Powerups items without the plugin");
        let unknown = to_nina_sequence_json(&m42_plan(), &plan, &ha_filter(), None);
        assert!(!unknown.contains("WhenPlugin"), "left out when NINA can't say");
    }

    #[test]
    fn negative_declination_deserializes_accurately_in_nina_key_order() {
        // Mirrors NINA.Astrometry.InputCoordinates property setters + OnDeserialized in JSON key order.
        fn simulate_nina_dec(coords: &serde_json::Map<String, Value>) -> f64 {
            let mut dec = 0.0_f64;
            let mut neg = false;
            let cur_min = |d: f64| -> f64 {
                let mut m = (d.abs() * 60.0) % 60.0;
                let s = ((d.abs() * 3600.0) % 60.0).round() as i64;
                if s > 59 {
                    m += 1.0;
                }
                m.floor()
            };
            let cur_sec = |d: f64| -> f64 {
                let s = ((d.abs() * 3600.0) % 60.0 * 1e5).round() / 1e5;
                if s >= 60.0 { 0.0 } else { s }
            };
            for (k, v) in coords {
                match k.as_str() {
                    "NegativeDec" => neg = v.as_bool().unwrap(),
                    "DecDegrees" => {
                        let deg = v.as_f64().unwrap();
                        let (m, s) = (cur_min(dec), cur_sec(dec));
                        dec = if neg { deg - m / 60.0 - s / 3600.0 } else { deg + m / 60.0 + s / 3600.0 };
                    }
                    "DecMinutes" => {
                        let m = v.as_f64().unwrap();
                        dec = if neg { dec + cur_min(dec) / 60.0 - m / 60.0 } else { dec - cur_min(dec) / 60.0 + m / 60.0 };
                    }
                    "DecSeconds" => {
                        let s = v.as_f64().unwrap();
                        dec = if neg { dec + cur_sec(dec) / 3600.0 - s / 3600.0 } else { dec - cur_sec(dec) / 3600.0 + s / 3600.0 };
                    }
                    _ => {}
                }
            }
            if neg && dec > 0.0 {
                dec = -dec;
            }
            dec
        }

        fn find_coords<'a>(val: &'a Value) -> Option<&'a serde_json::Map<String, Value>> {
            match val {
                Value::Object(map) => {
                    if map
                        .get("$type")
                        .and_then(Value::as_str)
                        .is_some_and(|t| t.contains("InputCoordinates"))
                    {
                        return Some(map);
                    }
                    map.values().find_map(find_coords)
                }
                Value::Array(items) => items.iter().find_map(find_coords),
                _ => None,
            }
        }

        for expected in [-2.45_f64, -5.39, -0.5, -24.1234, 0.0, 41.2689] {
            let mut seq = m42_plan();
            seq.target.dec_deg = expected;
            let raw = to_nina_sequence_json(&seq, &default_plan(), &ha_filter(), None);
            let parsed: Value = serde_json::from_str(&raw).expect("valid JSON");
            let coords = find_coords(&parsed).expect("InputCoordinates object");
            let got = simulate_nina_dec(coords);
            assert!(
                (got - expected).abs() < 1e-3,
                "expected {expected}°, NINA would deserialize {got}° from {coords:?}"
            );
        }
    }

    #[test]
    fn flattens_sequence_into_steps() {
        let tree = serde_json::json!([
            { "Name": "Start_Container", "Status": "FINISHED", "Conditions": [], "Triggers": [], "Items": [
                { "Name": "Beginning Sequence_Container", "Status": "FINISHED", "Items": [
                    { "Name": "Connect All Equipment", "Status": "FINISHED" },
                    { "Name": "Cool Camera", "Status": "FINISHED", "Temperature": -10.0 },
                    { "Name": "Open Flat Panel Cover", "Status": "DISABLED" }
                ] }
            ] },
            { "Name": "Targets_Container", "Status": "RUNNING", "Items": [
                { "Name": "Wait for Altitude", "Status": "FINISHED" },
                { "Name": "NGC 7000_Container", "Status": "RUNNING", "Items": [
                    { "Name": "Center", "Status": "FINISHED" },
                    { "Name": "Run Autofocus", "Status": "FINISHED" },
                    { "Name": "Target Imaging Instructions_Container", "Status": "RUNNING", "Items": [
                        { "Name": "Smart Exposure_Container", "Status": "RUNNING",
                          "Conditions": [{ "Name": "Loop For Iterations_Condition", "Iterations": 36, "CompletedIterations": 18 }],
                          "Items": [
                            { "Name": "Switch Filter", "Status": "FINISHED", "Filter": { "Name": "Ha" } },
                            { "Name": "Take Exposure", "Status": "RUNNING", "ExposureTime": 300.0, "ExposureCount": 18 }
                        ] },
                        { "Name": "Smart Exposure_Container", "Status": "CREATED",
                          "Conditions": [{ "Name": "Loop For Iterations_Condition", "Iterations": 20, "CompletedIterations": 0 }],
                          "Items": [
                            { "Name": "Switch Filter", "Status": "CREATED", "Filter": { "Name": "OIII" } },
                            { "Name": "Take Exposure", "Status": "CREATED", "ExposureTime": 300.0 }
                        ] }
                    ] }
                ] }
            ] },
            { "Name": "End_Container", "Status": "CREATED", "Items": [
                { "Name": "Park Scope", "Status": "CREATED" }
            ] }
        ]);
        let steps = sequence_steps(tree.as_array().unwrap());
        let summary: Vec<(&str, SequenceStepState, Option<&str>, Option<u32>, Option<u32>)> = steps
            .iter()
            .map(|s| (s.name.as_str(), s.state, s.area.as_deref(), s.completed, s.total))
            .collect();
        use SequenceStepState::*;
        assert_eq!(
            summary,
            vec![
                ("Connect all equipment", Done, Some("Start"), None, None),
                ("Cool camera to −10 °C", Done, Some("Start"), None, None),
                ("Wait for NGC 7000 to rise", Done, Some("Targets"), None, None),
                ("Slew and center NGC 7000", Done, Some("Targets"), None, None),
                ("Autofocus", Done, Some("Targets"), None, None),
                ("Capture Ha 300s", Running, Some("Targets"), Some(18), Some(36)),
                ("Capture OIII 300s", Pending, Some("Targets"), Some(0), Some(20)),
                ("Park mount", Pending, Some("End"), None, None),
            ]
        );
        assert!(find_targets_area(tree.as_array().unwrap()).is_some_and(|a| plain_name(a) == "Targets"));
    }

    #[test]
    fn builds_nina_sequence_and_parses_activity_and_guiding() {
        let raw = to_nina_sequence_json(&m42_plan(), &default_plan(), &ha_filter(), None);
        let parsed: Value = serde_json::from_str(&raw).expect("valid JSON");
        assert_eq!(parsed["Name"], "M42 Plan");
        assert!(raw.contains("Platesolving.CenterAndRotate"));
        assert!(raw.contains("Guider.DitherAfterExposures"));
        assert!(raw.contains("\"NegativeDec\": true"));

        let act = sequence_activity(&serde_json::json!([
            { "Name": "Start", "Status": "FINISHED", "Items": [] },
            {
                "Name": "Targets",
                "Status": "RUNNING",
                "Items": [
                    { "Name": "M42", "Status": "RUNNING", "Items": [{ "Name": "Take Exposure", "Status": "RUNNING" }] }
                ]
            },
            { "Name": "End", "Status": "CREATED", "Items": [] }
        ]))
        .expect("activity");
        assert!(act.running);
        assert_eq!(act.running_path, vec!["Targets", "M42", "Take Exposure"]);
        assert_eq!(act.loaded_targets, vec!["M42"]);

        let guide = guiding_history(&serde_json::json!({
            "PixelScale": 2.0,
            "GuideSteps": [
                { "RADistanceRaw": 0.5, "DECDistanceRaw": -0.5, "Dither": "" },
                { "RADistanceRaw": 0.5, "DECDistanceRaw": 0.5, "Dither": "NaN" }
            ]
        }))
        .expect("guiding");
        assert_eq!(guide.steps.len(), 2);
        assert!((guide.rms_arcsec.ra - 1.0).abs() < 1e-6);
    }

    #[tokio::test]
    async fn image_queue_caches_and_prioritizes_frames() {
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let fetch_reads = Arc::clone(&reads);
        let queue = ObservatoryImageQueue::with_options(
            Arc::new(move |idx| {
                fetch_reads.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Box::pin(async move { Ok(format!("jpeg-{idx}").into_bytes()) })
            }),
            8,
            0,
            0,
        );
        let images = vec![DriverImageSummary {
            index: 0,
            image_type: "LIGHT".into(),
            taken_at: "2026-12-08T01:00:00Z".into(),
            target_name: "M42".into(),
            filter: "Ha".into(),
            exposure_sec: 120.0,
            hfr: Some(2.1),
            stars: Some(40.0),
        }];
        let _ = queue.annotate(&images).await;
        let first = queue.request(0, false).await;
        assert!(matches!(
            first,
            ObservatoryImageResult::Processing { .. }
                | ObservatoryImageResult::Queued { .. }
                | ObservatoryImageResult::Ready { .. }
        ));
        tokio::time::sleep(Duration::from_millis(40)).await;
        let ready = queue.request(0, false).await;
        match ready {
            ObservatoryImageResult::Ready { jpeg_base64 } => {
                let decoded = base64::engine::general_purpose::STANDARD
                    .decode(jpeg_base64)
                    .unwrap();
                assert_eq!(decoded, b"jpeg-0");
            }
            other => panic!("expected Ready, got {other:?}"),
        }
        assert_eq!(reads.load(std::sync::atomic::Ordering::Relaxed), 1);
        let _ = queue.request(0, true).await;
        tokio::time::timeout(Duration::from_secs(1), async {
            while reads.load(std::sync::atomic::Ordering::Relaxed) < 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("retry should fetch the frame again");
        queue.dispose();
    }

    #[tokio::test]
    async fn nina_reads_all_equipment_from_the_aggregate_endpoint() {
        let app = Router::new().route("/v2/api/equipment/info", get(|| async {
            let equipment: Map<String, Value> = NINA_EQUIPMENT.iter().map(|&(_, key, _)| {
                (key.into(), serde_json::json!({ "Connected": key == "Mount" }))
            }).collect();
            Json(serde_json::json!({ "Success": true, "Response": equipment }))
        }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let driver = NinaDriver::new(format!("http://127.0.0.1:{port}"));
        let equipment = driver.equipment_status().await.expect("aggregate equipment status");
        assert_eq!(equipment[0]["Connected"], true);
        assert_eq!(equipment[1]["Connected"], false);
    }

    #[tokio::test]
    async fn nina_status_reports_transitions_rotator_and_focuser_steps() {
        let app = Router::new()
            .route("/v2/api/equipment/info", get(|| async {
                let mut equipment: Map<String, Value> = NINA_EQUIPMENT.iter().map(|&(_, key, _)| {
                    (key.into(), serde_json::json!({ "Connected": false }))
                }).collect();
                equipment.insert("Mount".into(), serde_json::json!({ "Connected": true, "AtHome": true }));
                equipment.insert("Camera".into(), serde_json::json!({ "Connected": true, "CoolerPower": 38.5 }));
                equipment.insert("FilterWheel".into(), serde_json::json!({ "Connected": true, "IsMoving": true }));
                equipment.insert("Focuser".into(), serde_json::json!({ "Connected": true, "Position": 12840, "IsMoving": false }));
                equipment.insert("FlatDevice".into(), serde_json::json!({ "Connected": true, "CoverState": "NeitherOpenNorClosed" }));
                equipment.insert("Rotator".into(), serde_json::json!({ "Connected": true, "Position": 10.0, "MechanicalPosition": 142.5, "IsMoving": true }));
                Json(serde_json::json!({ "Success": true, "Response": equipment }))
            }))
            .route("/v2/api/profile/show", get(|| async {
                Json(serde_json::json!({ "Success": true, "Response": { "FocuserSettings": { "AutoFocusStepSize": 100 } } }))
            }));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let status = NinaDriver::new(format!("http://127.0.0.1:{port}")).status().await.expect("status");
        assert_eq!(status.mount.at_home, Some(true));
        assert_eq!(status.camera.cooler_power_pct, Some(38.5));
        assert_eq!(status.filter_moving, Some(true));
        assert_eq!(status.flat_panel.map(|p| p.cover_state), Some(FlatCoverState::Moving));
        assert_eq!(status.rotator, Some(RotatorStatus { mechanical_position_deg: 142.5, moving: true }));
        assert_eq!(
            status.focuser.and_then(|f| f.step_sizes),
            Some(FocuserStepSizes { fine: 50, coarse: 500 }),
        );
    }

    #[tokio::test]
    async fn nina_driver_reads_status_and_loads_sequence() {
        let loaded = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let app = Router::new()
            .route("/v2/api/version", get(|| async { Json(serde_json::json!({"Success": true, "Response": "3.1.2.0"})) }))
            .route("/v2/api/equipment/mount/info", get(|| async {
                Json(serde_json::json!({"Success": true, "Response": {"Connected": true, "Name": "AM5", "RightAscension": 5.5, "Declination": -5.4, "Altitude": 50.0, "Azimuth": 180.0, "AtPark": false, "TrackingEnabled": true, "Slewing": false}}))
            }))
            .route("/v2/api/equipment/camera/info", get(|| async {
                Json(serde_json::json!({"Success": true, "Response": {"Connected": true, "Name": "ASI2600", "XSize": 6248, "YSize": 4176, "PixelSize": 3.76, "Temperature": -10.0, "IsExposing": false, "SensorType": "Monochrome"}}))
            }))
            .route("/v2/api/equipment/filterwheel/info", get(|| async {
                Json(serde_json::json!({"Success": true, "Response": {"Connected": true, "Name": "EFW", "SelectedFilter": {"Name": "L", "Id": 0}, "AvailableFilters": [{"Name": "L", "Id": 0}, {"Name": "Ha", "Id": 1}]}}))
            }))
            .route("/v2/api/equipment/safetymonitor/info", get(|| async {
                Json(serde_json::json!({"Success": true, "Response": {"Connected": true, "Name": "Safety", "IsSafe": true}}))
            }))
            .route("/v2/api/profile/show", get(|| async {
                Json(serde_json::json!({"Success": true, "Response": {"TelescopeSettings": {"FocalLength": 400.0}, "FocuserSettings": {"Id": "test-focuser"}, "FlatDeviceSettings": {"Id": "No_Device"}, "AstrometrySettings": {"Latitude": 33.4, "Longitude": -112.1, "Elevation": 300.0}}}))
            }))
            .route("/v2/api/image-history", get(|| async { Json(serde_json::json!({"Success": true, "Response": []})) }))
            .route("/v2/api/sequence/json", get(|| async { Json(serde_json::json!({"Success": true, "Response": []})) }))
            .route("/v2/api/application/plugins", get(|| async {
                Json(serde_json::json!({"Success": true, "Response": ["Advanced API", "Sequencer Powerups"]}))
            }))
            .route("/v2/api/sequence/load", post({
                let loaded = loaded.clone();
                move |body: String| async move {
                    *loaded.lock().unwrap() = body;
                    Json(serde_json::json!({"Success": true, "Response": true}))
                }
            }))
            .route("/v2/api/equipment/{*rest}", get(|| async { Json(serde_json::json!({"Success": true, "Response": {"Connected": false}})) }));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let driver = NinaDriver::new(format!("http://127.0.0.1:{port}"));
        driver.ping().await.expect("ping");
        let st = driver.status().await.expect("status");
        assert_eq!(st.driver, "NINA");
        assert!((st.mount.ra_deg - 82.5).abs() < 1e-6);
        assert_eq!(st.filters, vec!["L", "Ha"]);
        assert_eq!(st.camera.sensor, Some(CameraSensor::Mono));
        let focuser = st.devices.iter().find(|d| d.kind == DeviceKind::Focuser).unwrap();
        assert!(!focuser.connected && focuser.name.is_empty());
        assert_eq!(focuser.configured, Some(true));
        let flat_panel = st.devices.iter().find(|d| d.kind == DeviceKind::FlatPanel).unwrap();
        assert_eq!(flat_panel.configured, Some(false));
        assert_eq!(st.optics.unwrap().focal_length_mm, 400.0);

        let outline = driver
            .load_sequence(&m42_plan(), &RigSessionConfig::default())
            .await
            .expect("load sequence");
        let body = loaded.lock().unwrap().clone();
        assert!(body.contains("WhenPlugin.When.WhenUnsafe"), "Powerups reported, so the unsafe trigger is added");
        assert!(body.contains("WhenPlugin.When.OnceSafe"));
        // The profile has a focuser but no flat panel, safety monitor or guider.
        assert!(!body.contains("FlatDevice."), "no flat panel steps");
        assert!(!body.contains("Connect.DisconnectEquipment"), "no flat panel disconnect without flat panel");
        assert!(!body.contains("Connect.ConnectEquipment"), "no flat panel connect without flat panel");
        assert!(body.contains("Connect.DisconnectAllEquipment"), "disconnect all enabled by default");
        assert!(!body.contains("SafetyMonitor.WaitUntilSafe"));
        assert!(!body.contains("Guider.StartGuiding"));
        assert!(body.contains("Autofocus.RunAutofocus"));
        assert_eq!(
            outline.startup,
            ["Connect all equipment", "Find home", "Cool the camera to -10 °C"]
        );
        assert_eq!(
            outline.teardown,
            ["Park the mount", "Warm the camera", "Disconnect all equipment"]
        );
    }

    #[test]
    fn smart_exposure_keeps_switch_filter_slot_when_filter_is_none() {
        let mut seq = m42_plan();
        seq.exposures = vec![SequenceExposure {
            filter: None,
            exposure_sec: 120.0,
            count: 5,
            gain: None,
            binning: None,
        }];
        let raw = to_nina_sequence_json(&seq, &default_plan(), &[], None);
        let parsed: Value = serde_json::from_str(&raw).expect("valid JSON");
        let mut smart_exposures = Vec::new();
        find_all(&parsed, "NINA.Sequencer.SequenceItem.Imaging.SmartExposure", &mut smart_exposures);
        assert_eq!(smart_exposures.len(), 1);
        let items = smart_exposures[0]["Items"]["$values"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert!(items[0]["$type"]
            .as_str()
            .unwrap()
            .starts_with("NINA.Sequencer.SequenceItem.FilterWheel.SwitchFilter"));
        assert_eq!(items[0]["Filter"], Value::Null);
        assert!(items[1]["$type"]
            .as_str()
            .unwrap()
            .starts_with("NINA.Sequencer.SequenceItem.Imaging.TakeExposure"));
        assert_eq!(items[1]["ExposureTime"], 120.0);
        assert_eq!(items[1]["ImageType"], "LIGHT");
        assert_eq!(items[1]["Binning"]["X"], 1);
    }

    #[tokio::test]
    async fn nina_reads_profile_filters_and_loads_sequence_when_wheel_disconnected() {
        let loaded = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let app = Router::new()
            .route("/v2/api/equipment/info", get(|| async {
                let mut equipment: Map<String, Value> = NINA_EQUIPMENT
                    .iter()
                    .map(|&(_, key, _)| (key.into(), serde_json::json!({ "Connected": false })))
                    .collect();
                equipment.insert(
                    "FilterWheel".into(),
                    serde_json::json!({ "Connected": false, "AvailableFilters": [] }),
                );
                Json(serde_json::json!({ "Success": true, "Response": equipment }))
            }))
            .route("/v2/api/profile/show", get(|| async {
                Json(serde_json::json!({
                    "Success": true,
                    "Response": {
                        "FilterWheelSettings": {
                            "Id": "ASCOM.EFW.FilterWheel",
                            "FilterWheelFilters": {
                                "$values": [
                                    { "Name": "L", "Position": 0 },
                                    { "_name": "Ha", "_position": 3 }
                                ]
                            }
                        }
                    }
                }))
            }))
            .route("/v2/api/equipment/filterwheel/info", get(|| async {
                Json(serde_json::json!({ "Success": true, "Response": { "Connected": false, "AvailableFilters": [] } }))
            }))
            .route("/v2/api/equipment/camera/info", get(|| async {
                Json(serde_json::json!({ "Success": true, "Response": { "Connected": false } }))
            }))
            .route("/v2/api/application/plugins", get(|| async {
                Json(serde_json::json!({ "Success": true, "Response": [] }))
            }))
            .route("/v2/api/sequence/load", post({
                let loaded = loaded.clone();
                move |body: String| async move {
                    *loaded.lock().unwrap() = body;
                    Json(serde_json::json!({ "Success": true, "Response": true }))
                }
            }));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let driver = NinaDriver::new(format!("http://127.0.0.1:{port}"));
        let st = driver.status().await.expect("status");
        assert_eq!(st.filters, vec!["L", "Ha"]);
        assert_eq!(st.current_filter, None);

        driver
            .load_sequence(&m42_plan(), &RigSessionConfig::default())
            .await
            .expect("load sequence using profile filters");
        let parsed: Value = serde_json::from_str(&loaded.lock().unwrap()).unwrap();
        let mut switches = Vec::new();
        find_all(&parsed, "NINA.Sequencer.SequenceItem.FilterWheel.SwitchFilter", &mut switches);
        assert_eq!(switches.len(), 1);
        assert_eq!(switches[0]["Filter"]["_name"], "Ha");
        assert_eq!(switches[0]["Filter"]["_position"], 3);
    }

    #[tokio::test]
    async fn nina_load_sequence_falls_back_to_known_filters_when_disconnected() {
        let profile_id = std::sync::Arc::new(std::sync::Mutex::new("ASCOM.EFW.FilterWheel".to_string()));
        let loaded = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let app = Router::new()
            .route("/v2/api/profile/show", get({
                let profile_id = profile_id.clone();
                move || {
                    let id = profile_id.lock().unwrap().clone();
                    async move {
                        Json(serde_json::json!({
                            "Success": true,
                            "Response": { "FilterWheelSettings": { "Id": id } }
                        }))
                    }
                }
            }))
            .route("/v2/api/equipment/filterwheel/info", get(|| async {
                Json(serde_json::json!({ "Success": true, "Response": { "Connected": false, "AvailableFilters": [] } }))
            }))
            .route("/v2/api/equipment/camera/info", get(|| async {
                Json(serde_json::json!({ "Success": true, "Response": { "Connected": false } }))
            }))
            .route("/v2/api/application/plugins", get(|| async {
                Json(serde_json::json!({ "Success": true, "Response": [] }))
            }))
            .route("/v2/api/sequence/load", post({
                let loaded = loaded.clone();
                move |body: String| async move {
                    *loaded.lock().unwrap() = body;
                    Json(serde_json::json!({ "Success": true, "Response": true }))
                }
            }));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let driver = NinaDriver::new(format!("http://127.0.0.1:{port}"));
        let session = RigSessionConfig {
            known_filters: vec!["L".into(), "Ha".into()],
            ..RigSessionConfig::default()
        };
        driver
            .load_sequence(&m42_plan(), &session)
            .await
            .expect("load sequence using remembered filters");
        let parsed: Value = serde_json::from_str(&loaded.lock().unwrap()).unwrap();
        let mut switches = Vec::new();
        find_all(&parsed, "NINA.Sequencer.SequenceItem.FilterWheel.SwitchFilter", &mut switches);
        assert_eq!(switches[0]["Filter"]["_name"], "Ha");
        assert_eq!(switches[0]["Filter"]["_position"], 1);

        *profile_id.lock().unwrap() = "No_Device".to_string();
        let err = driver
            .load_sequence(&m42_plan(), &session)
            .await
            .expect_err("explicit No_Device filter wheel must not use remembered filters");
        assert!(matches!(err, DriverError::Refused { .. }));
    }
}
