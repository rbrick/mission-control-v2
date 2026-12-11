use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::Value;
use tokio::sync::RwLock;

use crate::drivers::{
    DriverCameraStatus, DriverError, DriverMountStatus, DriverStatus, MountAction,
    max_axis_rate, ObservatoryDriver, SequenceRunAction, SideOfPier,
};
use crate::session::SessionOutline;
use crate::types::{
    AscomDeviceMap, CameraManualCommand, DeviceConnectionAction, DeviceKind, DeviceState,
    DomeManualAction, FilterWheelManualCommand, FlatCoverState, FlatPanelManualCommand,
    FlatPanelStatus, FocuserManualCommand, FocuserStatus, MountManualAction, MoveDirection,
    ObservatoryCapabilities, ObservatoryEquipmentCommand, ObservatoryGuiding, ObservatorySequence, RigSessionConfig,
    Optics, Site,
};

pub fn ascom_capabilities() -> ObservatoryCapabilities {
    ObservatoryCapabilities {
        manual_control: true,
        sequencing: false,
        guiding: false,
        imaging: false,
        profiles: false,
        launch: false,
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct AlpacaEnvelope {
    value: Option<Value>,
    error_number: Option<i64>,
    error_message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ConfiguredDevice {
    device_name: Option<String>,
    device_type: String,
    device_number: u32,
}

#[derive(Debug, Clone)]
struct ResolvedDevice {
    route_type: &'static str,
    device_number: u32,
    name: String,
}

struct AlpacaMapping {
    alpaca_type: &'static str,
    route_type: &'static str,
    override_fn: fn(&AscomDeviceMap) -> Option<u32>,
}

fn mapping_for(kind: DeviceKind) -> AlpacaMapping {
    match kind {
        DeviceKind::Mount => AlpacaMapping {
            alpaca_type: "telescope",
            route_type: "telescope",
            override_fn: |d| d.telescope,
        },
        DeviceKind::Camera => AlpacaMapping {
            alpaca_type: "camera",
            route_type: "camera",
            override_fn: |d| d.camera,
        },
        DeviceKind::FilterWheel => AlpacaMapping {
            alpaca_type: "filterwheel",
            route_type: "filterwheel",
            override_fn: |d| d.filter_wheel,
        },
        DeviceKind::Focuser => AlpacaMapping {
            alpaca_type: "focuser",
            route_type: "focuser",
            override_fn: |d| d.focuser,
        },
        DeviceKind::Rotator => AlpacaMapping {
            alpaca_type: "rotator",
            route_type: "rotator",
            override_fn: |d| d.rotator,
        },
        DeviceKind::Guider => AlpacaMapping {
            alpaca_type: "guider",
            route_type: "guider",
            override_fn: |_| None,
        },
        DeviceKind::Dome => AlpacaMapping {
            alpaca_type: "dome",
            route_type: "dome",
            override_fn: |d| d.dome,
        },
        DeviceKind::FlatPanel => AlpacaMapping {
            alpaca_type: "covercalibrator",
            route_type: "covercalibrator",
            override_fn: |d| d.cover_calibrator,
        },
        DeviceKind::Switch => AlpacaMapping {
            alpaca_type: "switch",
            route_type: "switch",
            override_fn: |d| d.switch,
        },
        DeviceKind::Weather => AlpacaMapping {
            alpaca_type: "observingconditions",
            route_type: "observingconditions",
            override_fn: |d| d.observing_conditions,
        },
        DeviceKind::SafetyMonitor => AlpacaMapping {
            alpaca_type: "safetymonitor",
            route_type: "safetymonitor",
            override_fn: |d| d.safety_monitor,
        },
    }
}

pub struct AscomDriver {
    base_url: String,
    devices_override: AscomDeviceMap,
    client_id: u32,
    tx_counter: AtomicU64,
    http: reqwest::Client,
    cached_devices: RwLock<Option<HashMap<DeviceKind, ResolvedDevice>>>,
}

impl AscomDriver {
    pub fn new(base_url: impl Into<String>, devices: Option<AscomDeviceMap>) -> Self {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("ascom http client");
        Self {
            base_url: base_url.into().trim_end_matches('/').to_string(),
            devices_override: devices.unwrap_or_default(),
            client_id: 4201,
            tx_counter: AtomicU64::new(0),
            http,
            cached_devices: RwLock::new(None),
        }
    }

    fn next_params(&self, extra: &[(&str, String)]) -> Vec<(String, String)> {
        let tx = self.tx_counter.fetch_add(1, Ordering::Relaxed) + 1;
        let mut out = vec![
            ("ClientID".into(), self.client_id.to_string()),
            ("ClientTransactionID".into(), tx.to_string()),
        ];
        for (k, v) in extra {
            out.push(((*k).to_string(), v.clone()));
        }
        out
    }

    async fn decode_response(
        &self,
        operation: &str,
        resp: reqwest::Response,
    ) -> Result<Value, DriverError> {
        let status = resp.status().as_u16();
        if status >= 500 {
            return Err(DriverError::unreachable(
                operation,
                format!("ASCOM Alpaca answered HTTP {status} on {operation}."),
            ));
        }
        let envelope: AlpacaEnvelope = resp.json().await.map_err(|_| {
            DriverError::unreachable(
                operation,
                format!("ASCOM Alpaca returned non-JSON response (HTTP {status})."),
            )
        })?;
        let err_num = envelope.error_number.unwrap_or(0);
        if err_num != 0 {
            let detail = envelope
                .error_message
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("ASCOM Alpaca error {err_num} during {operation}"));
            return Err(DriverError::refused(operation, detail));
        }
        Ok(envelope.value.unwrap_or(Value::Null))
    }

    async fn get(&self, operation: &str, path: &str) -> Result<Value, DriverError> {
        let params = self.next_params(&[]);
        let resp = self
            .http
            .get(format!("{}{}", self.base_url, path))
            .query(&params)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|err| {
                DriverError::unreachable(
                    operation,
                    format!("ASCOM Alpaca did not answer at {} ({err})", self.base_url),
                )
            })?;
        self.decode_response(operation, resp).await
    }

    async fn put(
        &self,
        operation: &str,
        path: &str,
        extra: &[(&str, String)],
    ) -> Result<Value, DriverError> {
        let params = self.next_params(extra);
        let resp = self
            .http
            .put(format!("{}{}", self.base_url, path))
            .form(&params)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|err| {
                DriverError::unreachable(
                    operation,
                    format!("ASCOM Alpaca did not answer at {} ({err})", self.base_url),
                )
            })?;
        self.decode_response(operation, resp).await
    }

    async fn get_optional(&self, path: String) -> Result<Option<Value>, DriverError> {
        match self.get(&format!("read {path}"), &path).await {
            Ok(v) => Ok(Some(v)),
            Err(err @ DriverError::Unreachable { .. })
                if err.detail().starts_with("ASCOM Alpaca did not answer") =>
            {
                Err(err)
            }
            Err(_) => Ok(None),
        }
    }

    async fn discover_devices(&self, force: bool) -> HashMap<DeviceKind, ResolvedDevice> {
        if !force {
            if let Some(cached) = self.cached_devices.read().await.as_ref() {
                return cached.clone();
            }
        }
        let raw_list: Vec<ConfiguredDevice> = self
            .get("discover ASCOM devices", "/management/v1/configureddevices")
            .await
            .ok()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();

        let mut resolved = HashMap::new();
        for kind in DeviceKind::ALL {
            let mapping = mapping_for(kind);
            let override_num = (mapping.override_fn)(&self.devices_override);
            let matches: Vec<&ConfiguredDevice> = raw_list
                .iter()
                .filter(|d| d.device_type.eq_ignore_ascii_case(mapping.alpaca_type))
                .collect();
            let chosen = match override_num {
                Some(num) => matches
                    .iter()
                    .find(|d| d.device_number == num)
                    .map(|d| {
                        (
                            d.device_number,
                            d.device_name
                                .clone()
                                .unwrap_or_else(|| format!("{} #{num}", mapping.alpaca_type)),
                        )
                    })
                    .unwrap_or_else(|| (num, format!("{} #{num}", mapping.alpaca_type))),
                None => match matches.first() {
                    Some(d) => (
                        d.device_number,
                        d.device_name
                            .clone()
                            .unwrap_or_else(|| format!("{} #{}", mapping.alpaca_type, d.device_number)),
                    ),
                    None => continue,
                },
            };
            resolved.insert(
                kind,
                ResolvedDevice {
                    route_type: mapping.route_type,
                    device_number: chosen.0,
                    name: chosen.1,
                },
            );
        }
        *self.cached_devices.write().await = Some(resolved.clone());
        resolved
    }

    async fn require_device(&self, kind: DeviceKind, operation: &str) -> Result<ResolvedDevice, DriverError> {
        let map = self.discover_devices(false).await;
        map.get(&kind).cloned().ok_or_else(|| {
            DriverError::not_configured(
                operation,
                format!("No ASCOM Alpaca {} device is configured.", kind.as_str()),
            )
        })
    }

    fn device_path(entry: &ResolvedDevice, prop: &str) -> String {
        format!("/api/v1/{}/{}/{prop}", entry.route_type, entry.device_number)
    }

    fn finite_num(val: Option<&Value>) -> Option<f64> {
        val.and_then(|v| v.as_f64()).filter(|n| n.is_finite())
    }
}

#[async_trait]
impl ObservatoryDriver for AscomDriver {
    fn name(&self) -> &'static str {
        "ASCOM Alpaca"
    }

    fn capabilities(&self) -> ObservatoryCapabilities {
        ascom_capabilities()
    }

    async fn ping(&self) -> Result<(), DriverError> {
        let v = self.get("ping ASCOM Alpaca", "/management/apiversions").await?;
        let has_v1 = v
            .as_array()
            .is_some_and(|arr| arr.iter().any(|x| x.as_i64() == Some(1)));
        if has_v1 {
            Ok(())
        } else {
            Err(DriverError::unreachable(
                "ping",
                format!(
                    "ASCOM Alpaca server at {} does not report API v1.",
                    self.base_url
                ),
            ))
        }
    }

    async fn status(&self) -> Result<DriverStatus, DriverError> {
        self.ping().await?;
        let devices_map = self.discover_devices(true).await;

        let device_states: Vec<DeviceState> = futures_util::future::join_all(DeviceKind::ALL.into_iter().map(
            |kind| {
                let entry = devices_map.get(&kind).cloned();
                async move {
                    let Some(entry) = entry else {
                        return Ok::<DeviceState, DriverError>(DeviceState {
                            kind,
                            connected: false,
                            name: String::new(),
                            configured: None,
                        });
                    };
                    let conn = self.get_optional(Self::device_path(&entry, "connected")).await?;
                    Ok(DeviceState {
                        kind,
                        connected: conn.as_ref().and_then(|v| v.as_bool()) == Some(true),
                        name: entry.name,
                        configured: None,
                    })
                }
            },
        ))
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()?;

        let is_connected = |kind: DeviceKind| {
            device_states
                .iter()
                .any(|s| s.kind == kind && s.connected)
        };

        let mount_entry = devices_map.get(&DeviceKind::Mount);
        let mount_conn = mount_entry.is_some() && is_connected(DeviceKind::Mount);
        let cam_entry = devices_map.get(&DeviceKind::Camera);
        let cam_conn = cam_entry.is_some() && is_connected(DeviceKind::Camera);
        let fw_entry = devices_map.get(&DeviceKind::FilterWheel);
        let fw_conn = fw_entry.is_some() && is_connected(DeviceKind::FilterWheel);
        let foc_entry = devices_map.get(&DeviceKind::Focuser);
        let foc_conn = foc_entry.is_some() && is_connected(DeviceKind::Focuser);
        let flat_entry = devices_map.get(&DeviceKind::FlatPanel);
        let flat_conn = flat_entry.is_some() && is_connected(DeviceKind::FlatPanel);
        let safe_entry = devices_map.get(&DeviceKind::SafetyMonitor);
        let safe_conn = safe_entry.is_some() && is_connected(DeviceKind::SafetyMonitor);

        let (mount_props, cam_props, fw_props, foc_props, flat_props, safe_val) = tokio::join!(
            async {
                if !mount_conn {
                    return Ok(None);
                }
                let e = mount_entry.unwrap();
                let res = tokio::try_join!(
                    self.get_optional(Self::device_path(e, "rightascension")),
                    self.get_optional(Self::device_path(e, "declination")),
                    self.get_optional(Self::device_path(e, "altitude")),
                    self.get_optional(Self::device_path(e, "azimuth")),
                    self.get_optional(Self::device_path(e, "sideofpier")),
                    self.get_optional(Self::device_path(e, "atpark")),
                    self.get_optional(Self::device_path(e, "tracking")),
                    self.get_optional(Self::device_path(e, "slewing")),
                    self.get_optional(Self::device_path(e, "sitelatitude")),
                    self.get_optional(Self::device_path(e, "sitelongitude")),
                    self.get_optional(Self::device_path(e, "siteelevation")),
                    self.get_optional(Self::device_path(e, "focallength")),
                )?;
                Ok::<_, DriverError>(Some(res))
            },
            async {
                if !cam_conn {
                    return Ok(None);
                }
                let e = cam_entry.unwrap();
                let res = tokio::try_join!(
                    self.get_optional(Self::device_path(e, "cameraxsize")),
                    self.get_optional(Self::device_path(e, "cameraysize")),
                    self.get_optional(Self::device_path(e, "pixelsizex")),
                    self.get_optional(Self::device_path(e, "ccdtemperature")),
                    self.get_optional(Self::device_path(e, "setccdtemperature")),
                    self.get_optional(Self::device_path(e, "cooleron")),
                    self.get_optional(Self::device_path(e, "cansetccdtemperature")),
                    self.get_optional(Self::device_path(e, "camerastate")),
                )?;
                Ok::<_, DriverError>(Some(res))
            },
            async {
                if !fw_conn {
                    return Ok(None);
                }
                let e = fw_entry.unwrap();
                let res = tokio::try_join!(
                    self.get_optional(Self::device_path(e, "names")),
                    self.get_optional(Self::device_path(e, "position")),
                )?;
                Ok::<_, DriverError>(Some(res))
            },
            async {
                if !foc_conn {
                    return Ok(None);
                }
                let e = foc_entry.unwrap();
                let res = tokio::try_join!(
                    self.get_optional(Self::device_path(e, "position")),
                    self.get_optional(Self::device_path(e, "ismoving")),
                )?;
                Ok::<_, DriverError>(Some(res))
            },
            async {
                if !flat_conn {
                    return Ok(None);
                }
                let e = flat_entry.unwrap();
                let res = tokio::try_join!(
                    self.get_optional(Self::device_path(e, "coverstate")),
                    self.get_optional(Self::device_path(e, "calibratorstate")),
                    self.get_optional(Self::device_path(e, "brightness")),
                    self.get_optional(Self::device_path(e, "maxbrightness")),
                )?;
                Ok::<_, DriverError>(Some(res))
            },
            async {
                if !safe_conn {
                    return Ok(None);
                }
                let e = safe_entry.unwrap();
                self.get_optional(Self::device_path(e, "issafe")).await
            }
        );

        let mount_props = mount_props?;
        let cam_props = cam_props?;
        let fw_props = fw_props?;
        let foc_props = foc_props?;
        let flat_props = flat_props?;
        let safe_val = safe_val?;

        let (ra, dec, alt, az, pier, parked, tracking, slewing, lat, lon, elev, focal_m) = match &mount_props {
            Some(m) => (
                Self::finite_num(m.0.as_ref()),
                Self::finite_num(m.1.as_ref()),
                Self::finite_num(m.2.as_ref()),
                Self::finite_num(m.3.as_ref()),
                Self::finite_num(m.4.as_ref()),
                m.5.as_ref().and_then(|v| v.as_bool()) == Some(true),
                m.6.as_ref().and_then(|v| v.as_bool()) == Some(true),
                m.7.as_ref().and_then(|v| v.as_bool()) == Some(true),
                Self::finite_num(m.8.as_ref()),
                Self::finite_num(m.9.as_ref()),
                Self::finite_num(m.10.as_ref()),
                Self::finite_num(m.11.as_ref()),
            ),
            None => (None, None, None, None, None, false, false, false, None, None, None, None),
        };

        let site = match (lat, lon) {
            (Some(la), Some(lo)) if la != 0.0 || lo != 0.0 => Some(Site {
                latitude_deg: la,
                longitude_deg: lo,
                elevation_m: elev.unwrap_or(0.0),
            }),
            _ => None,
        };

        let side_of_pier = match pier.map(|v| v as i64) {
            Some(0) => SideOfPier::East,
            Some(1) => SideOfPier::West,
            _ => SideOfPier::Unknown,
        };

        let focal_length_mm = focal_m.filter(|m| *m > 0.0).map(|m| m * 1000.0);
        let (x_size, y_size, px_size, temp, target_temp, cooler_on, can_set_temp, cam_state) = match &cam_props {
            Some(c) => (
                Self::finite_num(c.0.as_ref()),
                Self::finite_num(c.1.as_ref()),
                Self::finite_num(c.2.as_ref()),
                Self::finite_num(c.3.as_ref()),
                Self::finite_num(c.4.as_ref()),
                c.5.as_ref().and_then(|v| v.as_bool()),
                c.6.as_ref().and_then(|v| v.as_bool()),
                Self::finite_num(c.7.as_ref()).map(|n| n as i64),
            ),
            None => (None, None, None, None, None, None, None, None),
        };

        let filters: Vec<String> = fw_props
            .as_ref()
            .and_then(|(names, _)| names.as_ref())
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|i| i.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        let current_filter = fw_props
            .as_ref()
            .and_then(|(_, pos)| Self::finite_num(pos.as_ref()))
            .and_then(|p| {
                let idx = p as isize;
                if idx >= 0 && (idx as usize) < filters.len() {
                    Some(filters[idx as usize].clone())
                } else {
                    None
                }
            });

        let flat_panel = flat_props.map(|(cover, calib, bright, max_bright)| {
            let cover_num = Self::finite_num(cover.as_ref()).map(|n| n as i64);
            let calib_num = Self::finite_num(calib.as_ref()).map(|n| n as i64);
            FlatPanelStatus {
                cover_state: match cover_num {
                    Some(3) => FlatCoverState::Open,
                    Some(1) => FlatCoverState::Closed,
                    Some(2) => FlatCoverState::Moving,
                    Some(5) => FlatCoverState::Error,
                    _ => FlatCoverState::Unknown,
                },
                light_on: matches!(calib_num, Some(2) | Some(3)),
                brightness: Self::finite_num(bright.as_ref()).unwrap_or(0.0),
                min_brightness: 0.0,
                max_brightness: Self::finite_num(max_bright.as_ref()).unwrap_or(100.0),
                supports_open_close: cover_num.is_some_and(|n| n != 0),
                supports_on_off: calib_num.is_some_and(|n| n != 0),
            }
        });

        let focuser = foc_props
            .and_then(|(pos, moving)| {
                Self::finite_num(pos.as_ref()).map(|p| FocuserStatus {
                    position: p.round() as i64,
                    moving: moving.as_ref().and_then(|v| v.as_bool()) == Some(true),
                    step_sizes: None,
                })
            });

        let optics = match (cam_conn, x_size, y_size, px_size, focal_length_mm) {
            (true, Some(w), Some(h), Some(px), Some(fl)) if w > 0.0 && h > 0.0 && px > 0.0 => {
                Some(Optics {
                    width_px: w,
                    height_px: h,
                    pixel_size_um: px,
                    focal_length_mm: fl,
                })
            }
            _ => None,
        };

        Ok(DriverStatus {
            driver: "ASCOM Alpaca".to_string(),
            capabilities: ascom_capabilities(),
            devices: device_states,
            site,
            mount: DriverMountStatus {
                connected: mount_conn,
                ra_deg: ra.unwrap_or(0.0) * 15.0,
                dec_deg: dec.unwrap_or(0.0),
                altitude_deg: alt.unwrap_or(0.0),
                azimuth_deg: az.unwrap_or(0.0),
                side_of_pier,
                parked,
                tracking,
                slewing,
                at_home: None,
            },
            camera: DriverCameraStatus {
                connected: cam_conn,
                name: cam_entry.map(|e| e.name.clone()).unwrap_or_default(),
                temperature_c: temp,
                target_temperature_c: target_temp,
                cooler_on,
                can_set_temperature: can_set_temp,
                cooler_power_pct: None,
                sensor: None,
                exposing: matches!(cam_state, Some(2) | Some(3) | Some(4)),
            },
            filters,
            current_filter,
            flat_panel,
            focuser,
            filter_moving: None,
            rotator: None,
            safe: safe_val.and_then(|v| v.as_bool()),
            sequence: None,
            recent_images: Vec::new(),
            optics,
        })
    }

    async fn mount(&self, action: MountAction) -> Result<String, DriverError> {
        let entry = self
            .require_device(DeviceKind::Mount, &format!("mount"))
            .await?;
        match action {
            MountAction::Home => {
                self.put("home mount", &Self::device_path(&entry, "findhome"), &[]).await?;
                Ok("Mount homing.".to_string())
            }
            MountAction::Park => {
                self.put("park mount", &Self::device_path(&entry, "park"), &[]).await?;
                Ok("Mount parked.".to_string())
            }
            MountAction::Unpark => {
                self.put("unpark mount", &Self::device_path(&entry, "unpark"), &[]).await?;
                Ok("Mount unparked.".to_string())
            }
            MountAction::Stop => {
                self.put("abort mount slew", &Self::device_path(&entry, "abortslew"), &[]).await?;
                Ok("Mount stopped.".to_string())
            }
            MountAction::Slew { target, .. } => {
                self.put(
                    "slew mount",
                    &Self::device_path(&entry, "slewtocoordinatesasync"),
                    &[
                        ("RightAscension", ((target.ra_deg % 360.0) / 15.0).to_string()),
                        ("Declination", target.dec_deg.to_string()),
                    ],
                )
                .await?;
                Ok(format!("Slewing to {}.", target.name))
            }
        }
    }

    async fn move_axis(&self, direction: MoveDirection, moving: bool) -> Result<(), DriverError> {
        let entry = self.require_device(DeviceKind::Mount, "move mount").await?;
        let axis = if direction.is_ra() { "0" } else { "1" };
        let rate = if moving {
            let rates = self
                .get(
                    "read mount axis rates",
                    &format!("{}?Axis={axis}", Self::device_path(&entry, "axisrates")),
                )
                .await?;
            let max = max_axis_rate(&rates).ok_or_else(|| {
                DriverError::refused("move mount", "The mount reports no manual move rates.")
            })?;
            max * direction.sign()
        } else {
            0.0
        };
        self.put(
            if moving { "move mount" } else { "stop mount move" },
            &Self::device_path(&entry, "moveaxis"),
            &[("Axis", axis.into()), ("Rate", rate.to_string())],
        )
        .await?;
        Ok(())
    }

    async fn equipment(&self, command: ObservatoryEquipmentCommand) -> Result<String, DriverError> {
        match command {
            ObservatoryEquipmentCommand::Device { kind, action } => {
                let act = match action {
                    DeviceConnectionAction::Connect => "connect",
                    DeviceConnectionAction::Disconnect => "disconnect",
                };
                let entry = self
                    .require_device(kind, &format!("{act} {}", kind.as_str()))
                    .await?;
                self.put(
                    &format!("{act} {}", kind.as_str()),
                    &Self::device_path(&entry, "connected"),
                    &[(
                        "Connected",
                        matches!(action, DeviceConnectionAction::Connect).to_string(),
                    )],
                )
                .await?;
                Ok(if matches!(action, DeviceConnectionAction::Connect) {
                    "Connected."
                } else {
                    "Disconnected."
                }
                .to_string())
            }
            ObservatoryEquipmentCommand::MountMove { .. } => {
                return Err(DriverError::refused(
                    "move mount",
                    "Hand moves go through the node's move relay, not the driver.",
                ))
            }
            ObservatoryEquipmentCommand::Mount { action } => {
                let entry = self.require_device(DeviceKind::Mount, "mount").await?;
                match action {
                    MountManualAction::TrackingOn => {
                        self.put(
                            "enable tracking",
                            &Self::device_path(&entry, "tracking"),
                            &[("Tracking", "true".into())],
                        )
                        .await?;
                        Ok("Tracking enabled.".to_string())
                    }
                    MountManualAction::TrackingOff => {
                        self.put(
                            "disable tracking",
                            &Self::device_path(&entry, "tracking"),
                            &[("Tracking", "false".into())],
                        )
                        .await?;
                        Ok("Tracking stopped.".to_string())
                    }
                    MountManualAction::Home => self.mount(MountAction::Home).await,
                    MountManualAction::Park => self.mount(MountAction::Park).await,
                    MountManualAction::Unpark => self.mount(MountAction::Unpark).await,
                    MountManualAction::Stop => self.mount(MountAction::Stop).await,
                }
            }
            ObservatoryEquipmentCommand::Camera { command } => {
                let entry = self.require_device(DeviceKind::Camera, "camera").await?;
                match command {
                    CameraManualCommand::Capture { duration_sec, gain, .. } => {
                        if let Some(g) = gain {
                            self.put(
                                "set camera gain",
                                &Self::device_path(&entry, "gain"),
                                &[("Gain", g.to_string())],
                            )
                            .await?;
                        }
                        self.put(
                            "start exposure",
                            &Self::device_path(&entry, "startexposure"),
                            &[
                                ("Duration", duration_sec.to_string()),
                                ("Light", "true".into()),
                            ],
                        )
                        .await?;
                        Ok(format!("Started {duration_sec}s exposure."))
                    }
                    CameraManualCommand::Abort => {
                        self.put("abort exposure", &Self::device_path(&entry, "abortexposure"), &[])
                            .await?;
                        Ok("Exposure aborted.".to_string())
                    }
                    CameraManualCommand::Cool { temperature_c } => {
                        self.put(
                            "enable cooler",
                            &Self::device_path(&entry, "cooleron"),
                            &[("CoolerOn", "true".into())],
                        )
                        .await?;
                        self.put(
                            "set target temperature",
                            &Self::device_path(&entry, "setccdtemperature"),
                            &[("SetCCDTemperature", temperature_c.to_string())],
                        )
                        .await?;
                        Ok(format!("Cooling camera to {temperature_c}°C."))
                    }
                    CameraManualCommand::Warm | CameraManualCommand::CoolerOff => {
                        self.put(
                            "disable cooler",
                            &Self::device_path(&entry, "cooleron"),
                            &[("CoolerOn", "false".into())],
                        )
                        .await?;
                        Ok("Camera cooler disabled.".to_string())
                    }
                }
            }
            ObservatoryEquipmentCommand::FilterWheel {
                command: FilterWheelManualCommand::Select { filter },
            } => {
                let entry = self
                    .require_device(DeviceKind::FilterWheel, "select filter")
                    .await?;
                let names_val = self
                    .get("read filters", &Self::device_path(&entry, "names"))
                    .await?;
                let names: Vec<String> = names_val
                    .as_array()
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                let Some(index) = names.iter().position(|n| n == &filter) else {
                    let list = names.join(", ");
                    return Err(DriverError::refused(
                        "change filter",
                        format!(
                            "ASCOM filter wheel has no \"{filter}\". Available: {}.",
                            if list.is_empty() { "none" } else { &list }
                        ),
                    ));
                };
                self.put(
                    "change filter",
                    &Self::device_path(&entry, "position"),
                    &[("Position", index.to_string())],
                )
                .await?;
                Ok(format!("Selected filter {filter}."))
            }
            ObservatoryEquipmentCommand::FlatPanel { command } => {
                let entry = self
                    .require_device(DeviceKind::FlatPanel, "flat panel")
                    .await?;
                match command {
                    FlatPanelManualCommand::OpenCover => {
                        self.put("open flat cover", &Self::device_path(&entry, "opencover"), &[])
                            .await?;
                        Ok("Opening flat cover.".to_string())
                    }
                    FlatPanelManualCommand::CloseCover => {
                        self.put("close flat cover", &Self::device_path(&entry, "closecover"), &[])
                            .await?;
                        Ok("Closing flat cover.".to_string())
                    }
                    FlatPanelManualCommand::LightOn => {
                        let cur = Self::finite_num(
                            self.get_optional(Self::device_path(&entry, "brightness"))
                                .await?
                                .as_ref(),
                        );
                        let max_b = Self::finite_num(
                            self.get_optional(Self::device_path(&entry, "maxbrightness"))
                                .await?
                                .as_ref(),
                        );
                        let target = match cur {
                            Some(c) if c > 0.0 => c,
                            _ => max_b.unwrap_or(100.0),
                        };
                        self.put(
                            "turn flat light on",
                            &Self::device_path(&entry, "calibratoron"),
                            &[("Brightness", target.to_string())],
                        )
                        .await?;
                        Ok("Flat light on.".to_string())
                    }
                    FlatPanelManualCommand::LightOff => {
                        self.put(
                            "turn flat light off",
                            &Self::device_path(&entry, "calibratoroff"),
                            &[],
                        )
                        .await?;
                        Ok("Flat light off.".to_string())
                    }
                    FlatPanelManualCommand::SetBrightness { brightness } => {
                        self.put(
                            "set flat brightness",
                            &Self::device_path(&entry, "calibratoron"),
                            &[("Brightness", brightness.to_string())],
                        )
                        .await?;
                        Ok(format!("Flat brightness set to {brightness}."))
                    }
                }
            }
            ObservatoryEquipmentCommand::Focuser { command } => {
                let entry = self.require_device(DeviceKind::Focuser, "focuser").await?;
                match command {
                    FocuserManualCommand::Move { position } => {
                        self.put(
                            "move focuser",
                            &Self::device_path(&entry, "move"),
                            &[("Position", position.to_string())],
                        )
                        .await?;
                        Ok(format!("Moving focuser to {position}."))
                    }
                    FocuserManualCommand::Stop => {
                        self.put("halt focuser", &Self::device_path(&entry, "halt"), &[])
                            .await?;
                        Ok("Focuser halted.".to_string())
                    }
                    FocuserManualCommand::Autofocus | FocuserManualCommand::CancelAutofocus => {
                        Err(DriverError::refused(
                            "autofocus",
                            "ASCOM Alpaca focusers expose manual moves only; autofocus requires a sequencer.",
                        ))
                    }
                }
            }
            ObservatoryEquipmentCommand::Rotator { .. } => Err(DriverError::refused(
                "rotate",
                "Rotator control is only available through NINA for now.",
            )),
            ObservatoryEquipmentCommand::Dome { action } => {
                let entry = self.require_device(DeviceKind::Dome, "dome").await?;
                match action {
                    DomeManualAction::Open => {
                        self.put("open dome", &Self::device_path(&entry, "openshutter"), &[])
                            .await?;
                        Ok("Opening dome.".to_string())
                    }
                    DomeManualAction::Close => {
                        self.put("close dome", &Self::device_path(&entry, "closeshutter"), &[])
                            .await?;
                        Ok("Closing dome.".to_string())
                    }
                    DomeManualAction::Park => {
                        self.put("park dome", &Self::device_path(&entry, "park"), &[]).await?;
                        Ok("Parking dome.".to_string())
                    }
                    DomeManualAction::Home => {
                        self.put("home dome", &Self::device_path(&entry, "findhome"), &[])
                            .await?;
                        Ok("Homing dome.".to_string())
                    }
                    DomeManualAction::Stop => {
                        self.put("stop dome", &Self::device_path(&entry, "abortslew"), &[])
                            .await?;
                        Ok("Dome stopped.".to_string())
                    }
                }
            }
            ObservatoryEquipmentCommand::Guider { .. } => Err(DriverError::refused(
                "guider",
                "ASCOM Alpaca does not control an external guider.",
            )),
        }
    }

    async fn read_sequence(&self) -> Result<Value, DriverError> {
        Err(DriverError::refused(
            "reading sequences",
            "ASCOM Alpaca does not support reading sequences.",
        ))
    }

    async fn load_sequence(
        &self,
        _: &ObservatorySequence,
        _: &RigSessionConfig,
    ) -> Result<SessionOutline, DriverError> {
        Err(DriverError::refused(
            "loading sequences",
            "ASCOM Alpaca does not support loading sequences.",
        ))
    }

    async fn run_sequence(&self, action: SequenceRunAction) -> Result<(), DriverError> {
        let op = match action {
            SequenceRunAction::Start => "starting sequences",
            SequenceRunAction::Stop => "stopping sequences",
        };
        Err(DriverError::refused(
            op,
            format!("ASCOM Alpaca does not support {op}."),
        ))
    }

    async fn guiding(&self) -> Result<Option<ObservatoryGuiding>, DriverError> {
        Ok(None)
    }

    async fn image(&self, _: usize) -> Result<Vec<u8>, DriverError> {
        Err(DriverError::refused(
            "reading image previews",
            "ASCOM Alpaca does not support reading image previews.",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::{get, put}, Json, Router};
    use std::sync::{Arc, Mutex};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn ascom_driver_discovers_reads_status_and_commands() {
        let parked = Arc::new(Mutex::new(false));
        let parked_put = Arc::clone(&parked);

        let app = Router::new()
            .route("/management/apiversions", get(|| async { Json(serde_json::json!({"Value": [1], "ErrorNumber": 0})) }))
            .route("/management/v1/configureddevices", get(|| async {
                Json(serde_json::json!({
                    "Value": [
                        { "DeviceName": "Alpaca Mount", "DeviceType": "Telescope", "DeviceNumber": 0 },
                        { "DeviceName": "Alpaca Cam", "DeviceType": "Camera", "DeviceNumber": 0 }
                    ],
                    "ErrorNumber": 0
                }))
            }))
            .route("/api/v1/telescope/0/connected", get(|| async { Json(serde_json::json!({"Value": true, "ErrorNumber": 0})) }))
            .route("/api/v1/telescope/0/rightascension", get(|| async { Json(serde_json::json!({"Value": 6.0, "ErrorNumber": 0})) }))
            .route("/api/v1/telescope/0/declination", get(|| async { Json(serde_json::json!({"Value": 22.5, "ErrorNumber": 0})) }))
            .route("/api/v1/telescope/0/altitude", get(|| async { Json(serde_json::json!({"Value": 55.0, "ErrorNumber": 0})) }))
            .route("/api/v1/telescope/0/azimuth", get(|| async { Json(serde_json::json!({"Value": 150.0, "ErrorNumber": 0})) }))
            .route("/api/v1/telescope/0/sitelatitude", get(|| async { Json(serde_json::json!({"Value": 31.5, "ErrorNumber": 0})) }))
            .route("/api/v1/telescope/0/sitelongitude", get(|| async { Json(serde_json::json!({"Value": -97.1, "ErrorNumber": 0})) }))
            .route("/api/v1/telescope/0/siteelevation", get(|| async { Json(serde_json::json!({"Value": 200.0, "ErrorNumber": 0})) }))
            .route("/api/v1/telescope/0/focallength", get(|| async { Json(serde_json::json!({"Value": 0.5, "ErrorNumber": 0})) }))
            .route("/api/v1/telescope/0/park", put(move || {
                let parked_put = Arc::clone(&parked_put);
                async move {
                    *parked_put.lock().unwrap() = true;
                    Json(serde_json::json!({"Value": null, "ErrorNumber": 0}))
                }
            }))
            .route("/api/v1/camera/0/connected", get(|| async { Json(serde_json::json!({"Value": true, "ErrorNumber": 0})) }))
            .route("/api/v1/camera/0/cameraxsize", get(|| async { Json(serde_json::json!({"Value": 3000.0, "ErrorNumber": 0})) }))
            .route("/api/v1/camera/0/cameraysize", get(|| async { Json(serde_json::json!({"Value": 2000.0, "ErrorNumber": 0})) }))
            .route("/api/v1/camera/0/pixelsizex", get(|| async { Json(serde_json::json!({"Value": 3.76, "ErrorNumber": 0})) }))
            .route("/api/v1/{*rest}", get(|| async { Json(serde_json::json!({"Value": false, "ErrorNumber": 0})) }));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let driver = AscomDriver::new(format!("http://127.0.0.1:{port}"), None);
        let st = driver.status().await.expect("status");
        assert_eq!(st.driver, "ASCOM Alpaca");
        assert!((st.mount.ra_deg - 90.0).abs() < 1e-6);
        assert_eq!(st.optics.unwrap().focal_length_mm, 500.0);
        driver.mount(MountAction::Park).await.expect("park");
        assert!(*parked.lock().unwrap());
    }
}
