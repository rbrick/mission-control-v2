//! A pretend rig for trying the app without hardware. Everything lives in memory and changes
//! over time like the real thing: parking takes seconds, the camera cools gradually, the
//! filter wheel and focuser take a moment to move, the guider calibrates before it guides.
//!
//! `fail_rate` (0 to 1) makes that share of commands go wrong on purpose. Half of those are
//! refused outright; the other half are accepted and then never finish, so the app's timeouts
//! can be seen too.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use serde_json::Value;

use crate::astronomy::{horizon, local_sidereal_deg};
use crate::drivers::{
    DriverCameraStatus, DriverError, DriverMountStatus, DriverSequenceActivity, DriverStatus,
    MountAction, ObservatoryDriver, SequenceRunAction, SideOfPier,
};
use crate::planning::CameraSensor;
use crate::session::{outline, resolve_session, SessionEquipment, SessionOutline};
use crate::types::{
    CameraManualCommand, DeviceConnectionAction, DeviceKind, DeviceState, DomeManualAction,
    FilterWheelManualCommand, FlatCoverState, FlatPanelManualCommand, FlatPanelStatus,
    FocuserManualCommand, FocuserStatus, FocuserStepSizes, GuideRms, GuideStep, GuiderManualCommand,
    MountManualAction, MoveDirection, ObservatoryCapabilities, ObservatoryEquipmentCommand,
    ObservatoryGuiding, ObservatorySequence, Optics, RigSessionConfig, RotatorManualCommand,
    RotatorStatus, SequenceStep, SequenceStepState, Site,
};

const AMBIENT_C: f64 = 14.0;
/// The coldest the cooler can hold below ambient. Asking for more makes it run flat out and
/// never arrive, which is how a real cooler fails on a warm night.
const MAX_COOLING_DELTA_C: f64 = 40.0;
const COOL_RATE_C_PER_S: f64 = 0.5;
const DRIFT_RATE_C_PER_S: f64 = 0.2;
const SLEW_DEG_PER_S: f64 = 4.0;
const HAND_MOVE_DEG_PER_S: f64 = 2.0;
const SIDEREAL_DEG_PER_S: f64 = 360.0 / 86_164.0;
const FOCUSER_STEPS_PER_S: f64 = 800.0;
const ROTATOR_DEG_PER_S: f64 = 6.0;
const FILTER_MOVE: Duration = Duration::from_millis(1_400);
const COVER_MOVE: Duration = Duration::from_secs(4);
const CONNECT_TIME: Duration = Duration::from_millis(1_500);
const AUTOFOCUS_TIME: Duration = Duration::from_secs(15);
const CALIBRATION_TIME: Duration = Duration::from_secs(12);
const UNPARK_TIME: Duration = Duration::from_secs(2);
const EXPOSURE_CYCLE: Duration = Duration::from_secs(65);
const EXPOSURE_TIME: Duration = Duration::from_secs(60);
const GUIDE_STEP_EVERY: Duration = Duration::from_secs(2);
const FILTERS: [&str; 7] = ["L", "R", "G", "B", "Ha", "OIII", "SII"];
const SIM_FRAMES: u32 = 36;

/// A scripted night for the loaded target: setup steps take a few seconds each, then frames
/// come one per exposure cycle. `elapsed` is how long the sequence has run, if it is running.
fn sim_steps(target: &str, filter: &str, elapsed: Option<Duration>) -> Vec<SequenceStep> {
    let setup: [(&str, String, f64); 5] = [
        ("Start", "Connect all equipment".into(), 2.0),
        ("Start", "Cool camera to −10 °C".into(), 8.0),
        ("Targets", format!("Slew and center {target}"), 6.0),
        ("Targets", format!("Autofocus on {filter}"), 15.0),
        ("Targets", "Start guiding".into(), 4.0),
    ];
    let mut t = elapsed.map_or(-1.0, |d| d.as_secs_f64());
    let state_for = |t: &mut f64, len: f64| {
        let state = if *t < 0.0 {
            SequenceStepState::Pending
        } else if *t < len {
            SequenceStepState::Running
        } else {
            SequenceStepState::Done
        };
        if *t >= 0.0 {
            *t = if *t < len { -1.0 } else { *t - len };
        }
        state
    };
    let step = |area: &str, name: String, state| SequenceStep {
        name,
        state,
        area: Some(area.to_string()),
        completed: None,
        total: None,
    };
    let mut steps: Vec<SequenceStep> = setup
        .into_iter()
        .map(|(area, name, len)| {
            let state = state_for(&mut t, len);
            step(area, name, state)
        })
        .collect();
    let cycle = EXPOSURE_CYCLE.as_secs_f64();
    let frames = if t < 0.0 { 0 } else { ((t / cycle) as u32).min(SIM_FRAMES) };
    let capture = state_for(&mut t, cycle * f64::from(SIM_FRAMES));
    steps.push(SequenceStep {
        completed: Some(if capture == SequenceStepState::Done { SIM_FRAMES } else { frames }),
        total: Some(SIM_FRAMES),
        ..step("Targets", format!("Capture {filter} {}s", EXPOSURE_TIME.as_secs()), capture)
    });
    for name in ["Stop guiding", "Park mount", "Warm camera"] {
        let state = state_for(&mut t, 3.0);
        steps.push(step("End", name.into(), state));
    }
    steps
}

const SITE: Site = Site {
    latitude_deg: 51.5,
    longitude_deg: -0.1,
    elevation_m: 40.0,
};

pub fn simulator_capabilities() -> ObservatoryCapabilities {
    ObservatoryCapabilities {
        manual_control: true,
        sequencing: true,
        guiding: true,
        imaging: false,
        profiles: false,
        launch: false,
    }
}

#[derive(Clone, Copy, PartialEq)]
enum MountGoal {
    Park,
    Unpark,
    Home,
    Slew,
}

struct Slew {
    goal: MountGoal,
    from: (f64, f64),
    to: (f64, f64),
    start: Instant,
    end: Instant,
}

#[derive(Clone, Copy, PartialEq)]
enum GuidePhase {
    Idle,
    Calibrating(Instant),
    Guiding,
}

struct Device {
    kind: DeviceKind,
    name: &'static str,
    connected: bool,
    changing: Option<(bool, Instant)>,
}

struct State {
    last: Instant,
    devices: Vec<Device>,
    // Mount
    ra: f64,
    dec: f64,
    parked: bool,
    tracking: bool,
    at_home: bool,
    slew: Option<Slew>,
    hand: Option<MoveDirection>,
    // Camera
    temp_c: f64,
    setpoint_c: f64,
    cooler_on: bool,
    warming: bool,
    capture_until: Option<Instant>,
    // Filter wheel
    filter: usize,
    filter_to: Option<(usize, Instant)>,
    // Focuser
    focus_pos: f64,
    focus_target: f64,
    autofocus: Option<(Instant, f64)>,
    // Rotator
    rot_pos: f64,
    rot_target: f64,
    // Flat panel
    cover_open: bool,
    cover_to: Option<(bool, Instant)>,
    light_on: bool,
    brightness: f64,
    // Guider
    guide: GuidePhase,
    guide_steps: VecDeque<GuideStep>,
    last_guide_step: Instant,
    // Sequence
    loaded: Option<String>,
    running_since: Option<Instant>,
}

fn device(kind: DeviceKind, name: &'static str) -> Device {
    Device {
        kind,
        name,
        connected: true,
        changing: None,
    }
}

impl State {
    fn new(now: Instant) -> Self {
        let lst = local_sidereal_deg(&SITE, Utc::now());
        Self {
            last: now,
            devices: vec![
                device(DeviceKind::Mount, "Sim EQ Mount"),
                device(DeviceKind::Camera, "Sim Cooled Camera"),
                device(DeviceKind::FilterWheel, "Sim 7-Position Wheel"),
                device(DeviceKind::Focuser, "Sim Focuser"),
                device(DeviceKind::Rotator, "Sim Rotator"),
                device(DeviceKind::Guider, "Sim Guider"),
                device(DeviceKind::FlatPanel, "Sim Flat Panel"),
                device(DeviceKind::Switch, "Sim Power Box"),
                device(DeviceKind::SafetyMonitor, "Sim Safety Monitor"),
            ],
            ra: lst.rem_euclid(360.0),
            dec: 89.9,
            parked: true,
            tracking: false,
            at_home: false,
            slew: None,
            hand: None,
            temp_c: AMBIENT_C,
            setpoint_c: -10.0,
            cooler_on: false,
            warming: false,
            capture_until: None,
            filter: 0,
            filter_to: None,
            focus_pos: 21_800.0,
            focus_target: 21_800.0,
            autofocus: None,
            rot_pos: 90.0,
            rot_target: 90.0,
            cover_open: false,
            cover_to: None,
            light_on: false,
            brightness: 40.0,
            guide: GuidePhase::Idle,
            guide_steps: VecDeque::new(),
            last_guide_step: now,
            loaded: None,
            running_since: None,
        }
    }

    fn connected(&self, kind: DeviceKind) -> bool {
        self.devices.iter().any(|d| d.kind == kind && d.connected)
    }

    /// Moves every simulated device forward to `now`.
    fn advance(&mut self, now: Instant) {
        let dt = now.saturating_duration_since(self.last).as_secs_f64();
        self.last = now;

        for d in &mut self.devices {
            if let Some((to, at)) = d.changing {
                if now >= at {
                    d.connected = to;
                    d.changing = None;
                }
            }
        }

        // Mount
        if let Some(slew) = &self.slew {
            if now >= slew.end {
                let (ra, dec) = slew.to;
                self.ra = ra;
                self.dec = dec;
                match slew.goal {
                    MountGoal::Park => {
                        self.parked = true;
                        self.tracking = false;
                    }
                    MountGoal::Unpark => {
                        self.parked = false;
                        self.tracking = true;
                    }
                    MountGoal::Home => {
                        self.at_home = true;
                        self.tracking = false;
                    }
                    MountGoal::Slew => self.tracking = true,
                }
                self.slew = None;
            } else {
                let span = slew.end.duration_since(slew.start).as_secs_f64().max(0.001);
                let t = now.duration_since(slew.start).as_secs_f64() / span;
                self.ra = slew.from.0 + (slew.to.0 - slew.from.0) * t;
                self.dec = slew.from.1 + (slew.to.1 - slew.from.1) * t;
            }
        } else if let Some(direction) = self.hand {
            let step = HAND_MOVE_DEG_PER_S * dt * direction.sign();
            if direction.is_ra() {
                self.ra = (self.ra + step).rem_euclid(360.0);
            } else {
                self.dec = (self.dec + step).clamp(-90.0, 90.0);
            }
            self.at_home = false;
        }
        if !self.parked && !self.tracking && self.slew.is_none() {
            // Not tracking: the scope stays put against the ground while the sky turns.
            self.ra = (self.ra + SIDEREAL_DEG_PER_S * dt).rem_euclid(360.0);
        }

        // Camera
        if self.cooler_on {
            let floor = AMBIENT_C - MAX_COOLING_DELTA_C;
            let goal = if self.warming { AMBIENT_C } else { self.setpoint_c.max(floor) };
            self.temp_c = approach(self.temp_c, goal, COOL_RATE_C_PER_S * dt);
            if self.warming && (self.temp_c - AMBIENT_C).abs() < 0.05 {
                self.warming = false;
                self.cooler_on = false;
            }
        } else {
            self.temp_c = approach(self.temp_c, AMBIENT_C, DRIFT_RATE_C_PER_S * dt);
        }
        if self.capture_until.is_some_and(|at| now >= at) {
            self.capture_until = None;
        }

        // Filter wheel
        if let Some((to, at)) = self.filter_to {
            if now >= at {
                self.filter = to;
                self.filter_to = None;
            }
        }

        // Focuser: autofocus sweeps out and back, then settles a little off where it began.
        if let Some((start, base)) = self.autofocus {
            let t = now.duration_since(start).as_secs_f64();
            let total = AUTOFOCUS_TIME.as_secs_f64();
            if t >= total {
                self.focus_target = (base + 37.0).round();
                self.autofocus = None;
            } else {
                let sweep = (t / total * std::f64::consts::TAU).sin();
                self.focus_target = (base + sweep * 300.0).round();
            }
        }
        self.focus_pos = approach(self.focus_pos, self.focus_target, FOCUSER_STEPS_PER_S * dt);

        // Rotator
        self.rot_pos = approach(self.rot_pos, self.rot_target, ROTATOR_DEG_PER_S * dt);

        // Flat panel
        if let Some((open, at)) = self.cover_to {
            if now >= at {
                self.cover_open = open;
                self.cover_to = None;
            }
        }

        // Guider
        if let GuidePhase::Calibrating(until) = self.guide {
            if now >= until {
                self.guide = GuidePhase::Guiding;
            }
        }
        if self.guide == GuidePhase::Guiding {
            while now.duration_since(self.last_guide_step) >= GUIDE_STEP_EVERY {
                self.last_guide_step += GUIDE_STEP_EVERY;
                self.guide_steps.push_back(GuideStep {
                    ra_arcsec: gaussian() * 0.6,
                    dec_arcsec: gaussian() * 0.45,
                    dither: false,
                });
                while self.guide_steps.len() > 100 {
                    self.guide_steps.pop_front();
                }
            }
        } else {
            self.last_guide_step = now;
        }
    }

    fn exposing(&self, now: Instant) -> bool {
        if self.capture_until.is_some() {
            return true;
        }
        self.running_since.is_some_and(|since| {
            let into = now.duration_since(since).as_secs_f64() % EXPOSURE_CYCLE.as_secs_f64();
            into < EXPOSURE_TIME.as_secs_f64()
        })
    }

    fn start_slew(&mut self, goal: MountGoal, to: (f64, f64), now: Instant) {
        let distance = ((to.0 - self.ra).abs()).max((to.1 - self.dec).abs());
        let secs = (distance / SLEW_DEG_PER_S).max(3.0);
        self.hand = None;
        self.at_home = false;
        self.slew = Some(Slew {
            goal,
            from: (self.ra, self.dec),
            to,
            start: now,
            end: now + Duration::from_secs_f64(secs),
        });
    }
}

fn approach(value: f64, goal: f64, step: f64) -> f64 {
    if (goal - value).abs() <= step {
        goal
    } else if goal > value {
        value + step
    } else {
        value - step
    }
}

/// A rough normal sample (sum of uniforms), plenty for fake guide errors.
fn gaussian() -> f64 {
    (0..6).map(|_| rand::random::<f64>()).sum::<f64>() - 3.0
}

fn rms(values: impl Iterator<Item = f64> + Clone) -> f64 {
    let n = values.clone().count();
    if n == 0 {
        return 0.0;
    }
    (values.map(|v| v * v).sum::<f64>() / n as f64).sqrt()
}

/// What a simulated failure does to a command.
enum Outcome {
    Run,
    Refuse,
    /// Accepted, then nothing happens.
    Stall,
}

pub struct SimDriver {
    state: Mutex<State>,
    fail_rate: Mutex<f64>,
}

impl SimDriver {
    fn new() -> Self {
        Self {
            state: Mutex::new(State::new(Instant::now())),
            fail_rate: Mutex::new(0.0),
        }
    }

    /// One simulator per rig id, kept for the life of the node so its state carries across
    /// requests.
    pub fn for_rig(id: &str, fail_rate: f64) -> Arc<Self> {
        static SIMS: OnceLock<Mutex<HashMap<String, Arc<SimDriver>>>> = OnceLock::new();
        let sims = SIMS.get_or_init(Default::default);
        let sim = Arc::clone(
            sims.lock()
                .unwrap()
                .entry(id.to_string())
                .or_insert_with(|| Arc::new(SimDriver::new())),
        );
        *sim.fail_rate.lock().unwrap() = fail_rate.clamp(0.0, 1.0);
        sim
    }

    fn roll(&self) -> Outcome {
        let rate = *self.fail_rate.lock().unwrap();
        let r = rand::random::<f64>();
        if r >= rate {
            Outcome::Run
        } else if r < rate / 2.0 {
            Outcome::Refuse
        } else {
            Outcome::Stall
        }
    }

    /// Runs `apply` on the current state unless a simulated failure says otherwise.
    fn command(
        &self,
        operation: &str,
        needs: Option<DeviceKind>,
        apply: impl FnOnce(&mut State, Instant) -> Result<String, String>,
    ) -> Result<String, DriverError> {
        let now = Instant::now();
        let mut st = self.state.lock().unwrap();
        st.advance(now);
        if let Some(kind) = needs {
            if !st.connected(kind) {
                return Err(DriverError::refused(
                    operation,
                    format!("The {} is not connected.", kind.as_str()),
                ));
            }
        }
        match self.roll() {
            Outcome::Refuse => Err(DriverError::refused(
                operation,
                format!("Simulated failure: the rig refused to {operation}."),
            )),
            Outcome::Stall => Ok("Accepted.".to_string()),
            Outcome::Run => apply(&mut st, now).map_err(|detail| DriverError::refused(operation, detail)),
        }
    }
}

#[async_trait]
impl ObservatoryDriver for SimDriver {
    fn name(&self) -> &'static str {
        "Simulator"
    }

    fn capabilities(&self) -> ObservatoryCapabilities {
        simulator_capabilities()
    }

    async fn ping(&self) -> Result<(), DriverError> {
        Ok(())
    }

    async fn status(&self) -> Result<DriverStatus, DriverError> {
        let now = Instant::now();
        let mut st = self.state.lock().unwrap();
        st.advance(now);
        let lst = local_sidereal_deg(&SITE, Utc::now());
        let (altitude_deg, azimuth_deg) = horizon(&SITE, lst, st.ra, st.dec);
        let hour_angle = (lst - st.ra).rem_euclid(360.0);

        let mut devices: Vec<DeviceState> = st
            .devices
            .iter()
            .map(|d| DeviceState {
                kind: d.kind,
                connected: d.connected,
                name: d.name.to_string(),
                configured: Some(true),
            })
            .collect();
        for kind in [DeviceKind::Dome, DeviceKind::Weather] {
            devices.push(DeviceState {
                kind,
                connected: false,
                name: String::new(),
                configured: Some(false),
            });
        }

        let mount = DriverMountStatus {
            connected: st.connected(DeviceKind::Mount),
            ra_deg: st.ra,
            dec_deg: st.dec,
            altitude_deg,
            azimuth_deg,
            side_of_pier: if hour_angle < 180.0 { SideOfPier::West } else { SideOfPier::East },
            parked: st.parked,
            tracking: st.tracking,
            slewing: st.slew.is_some() || st.hand.is_some(),
            at_home: Some(st.at_home),
        };
        let cam_on = st.connected(DeviceKind::Camera);
        let floor = AMBIENT_C - MAX_COOLING_DELTA_C;
        let camera = DriverCameraStatus {
            connected: cam_on,
            name: "Sim Cooled Camera".to_string(),
            temperature_c: cam_on.then_some((st.temp_c * 10.0).round() / 10.0),
            target_temperature_c: cam_on.then_some(if st.warming { AMBIENT_C } else { st.setpoint_c }),
            cooler_on: cam_on.then_some(st.cooler_on),
            can_set_temperature: Some(true),
            cooler_power_pct: (cam_on && st.cooler_on).then(|| {
                if st.setpoint_c <= floor && !st.warming {
                    100.0
                } else {
                    ((AMBIENT_C - st.temp_c) / MAX_COOLING_DELTA_C * 90.0 + 5.0).clamp(0.0, 100.0).round()
                }
            }),
            sensor: Some(CameraSensor::Mono),
            exposing: cam_on && st.exposing(now),
        };
        let wheel_on = st.connected(DeviceKind::FilterWheel);
        let sequence = DriverSequenceActivity {
            running: st.running_since.is_some(),
            running_path: if st.running_since.is_some() {
                vec![
                    "Simulated session".to_string(),
                    st.loaded.clone().unwrap_or_else(|| "M42".to_string()),
                    format!("{} exposures", FILTERS[st.filter]),
                ]
            } else {
                Vec::new()
            },
            loaded_targets: st.loaded.iter().cloned().collect(),
            steps: match &st.loaded {
                Some(target) => sim_steps(target, FILTERS[st.filter], st.running_since.map(|since| now.duration_since(since))),
                None => Vec::new(),
            },
        };
        Ok(DriverStatus {
            driver: "Simulator".to_string(),
            capabilities: simulator_capabilities(),
            devices,
            site: Some(SITE),
            mount,
            camera,
            filters: FILTERS.iter().map(|f| f.to_string()).collect(),
            current_filter: wheel_on.then(|| FILTERS[st.filter].to_string()),
            flat_panel: st.connected(DeviceKind::FlatPanel).then(|| FlatPanelStatus {
                cover_state: if st.cover_to.is_some() {
                    FlatCoverState::Moving
                } else if st.cover_open {
                    FlatCoverState::Open
                } else {
                    FlatCoverState::Closed
                },
                light_on: st.light_on,
                brightness: st.brightness,
                min_brightness: 0.0,
                max_brightness: 100.0,
                supports_open_close: true,
                supports_on_off: true,
            }),
            focuser: st.connected(DeviceKind::Focuser).then(|| FocuserStatus {
                position: st.focus_pos.round() as i64,
                moving: (st.focus_pos - st.focus_target).abs() > 0.5 || st.autofocus.is_some(),
                step_sizes: Some(FocuserStepSizes { fine: 10, coarse: 100 }),
            }),
            filter_moving: wheel_on.then_some(st.filter_to.is_some()),
            rotator: st.connected(DeviceKind::Rotator).then(|| RotatorStatus {
                mechanical_position_deg: (st.rot_pos * 10.0).round() / 10.0,
                moving: (st.rot_pos - st.rot_target).abs() > 0.05,
            }),
            safe: st.connected(DeviceKind::SafetyMonitor).then_some(true),
            sequence: Some(sequence),
            recent_images: Vec::new(),
            optics: Some(Optics {
                width_px: 6248.0,
                height_px: 4176.0,
                pixel_size_um: 3.76,
                focal_length_mm: 540.0,
            }),
        })
    }

    async fn mount(&self, action: MountAction) -> Result<String, DriverError> {
        let (operation, goal) = match &action {
            MountAction::Home => ("home the mount", MountGoal::Home),
            MountAction::Park => ("park the mount", MountGoal::Park),
            MountAction::Unpark => ("unpark the mount", MountGoal::Unpark),
            MountAction::Stop => ("stop the mount", MountGoal::Slew),
            MountAction::Slew { .. } => ("slew the mount", MountGoal::Slew),
        };
        self.command(operation, Some(DeviceKind::Mount), |st, now| {
            if matches!(action, MountAction::Stop) {
                st.slew = None;
                st.hand = None;
                return Ok("Stopped.".to_string());
            }
            if st.parked && !matches!(goal, MountGoal::Unpark | MountGoal::Park) {
                return Err("The mount is parked. Unpark it first.".to_string());
            }
            let lst = local_sidereal_deg(&SITE, Utc::now());
            match &action {
                MountAction::Park | MountAction::Home => {
                    st.start_slew(goal, (lst.rem_euclid(360.0), 89.9), now);
                }
                MountAction::Unpark => {
                    st.slew = Some(Slew {
                        goal,
                        from: (st.ra, st.dec),
                        to: (st.ra, st.dec),
                        start: now,
                        end: now + UNPARK_TIME,
                    });
                }
                MountAction::Slew { target, .. } => {
                    st.start_slew(MountGoal::Slew, (target.ra_deg, target.dec_deg), now);
                }
                MountAction::Stop => {}
            }
            Ok("Started.".to_string())
        })
    }

    async fn move_axis(&self, direction: MoveDirection, moving: bool) -> Result<(), DriverError> {
        let now = Instant::now();
        let mut st = self.state.lock().unwrap();
        st.advance(now);
        if !st.connected(DeviceKind::Mount) {
            return Err(DriverError::refused("move mount", "The mount is not connected."));
        }
        if moving {
            if st.parked {
                return Err(DriverError::refused("move mount", "Mount parked"));
            }
            st.hand = Some(direction);
        } else if st.hand == Some(direction) {
            st.hand = None;
        }
        Ok(())
    }

    async fn equipment(&self, command: ObservatoryEquipmentCommand) -> Result<String, DriverError> {
        use ObservatoryEquipmentCommand as C;
        match command {
            C::Device { kind, action } => {
                let to = matches!(action, DeviceConnectionAction::Connect);
                self.command(&format!("{} the {}", if to { "connect" } else { "disconnect" }, kind.as_str()), None, |st, now| {
                    let d = st
                        .devices
                        .iter_mut()
                        .find(|d| d.kind == kind)
                        .ok_or_else(|| format!("The simulator has no {}.", kind.as_str()))?;
                    d.changing = Some((to, now + CONNECT_TIME));
                    Ok(if to { "Connecting." } else { "Disconnecting." }.to_string())
                })
            }
            C::Mount { action } => match action {
                MountManualAction::Home => self.mount(MountAction::Home).await,
                MountManualAction::Park => self.mount(MountAction::Park).await,
                MountManualAction::Unpark => self.mount(MountAction::Unpark).await,
                MountManualAction::Stop => self.mount(MountAction::Stop).await,
                MountManualAction::TrackingOn | MountManualAction::TrackingOff => {
                    let on = matches!(action, MountManualAction::TrackingOn);
                    self.command("change tracking", Some(DeviceKind::Mount), |st, _| {
                        if st.parked {
                            return Err("The mount is parked.".to_string());
                        }
                        st.tracking = on;
                        Ok(if on { "Tracking enabled." } else { "Tracking stopped." }.to_string())
                    })
                }
            },
            C::MountMove { .. } => Err(DriverError::refused(
                "move mount",
                "Hand moves go through the node's move relay, not the driver.",
            )),
            C::Camera { command } => self.command("control the camera", Some(DeviceKind::Camera), |st, now| {
                match command {
                    CameraManualCommand::Capture { duration_sec, .. } => {
                        st.capture_until = Some(now + Duration::from_secs_f64(duration_sec));
                        Ok("Exposing.".to_string())
                    }
                    CameraManualCommand::Abort => {
                        st.capture_until = None;
                        Ok("Aborted.".to_string())
                    }
                    CameraManualCommand::Cool { temperature_c } => {
                        st.setpoint_c = temperature_c;
                        st.cooler_on = true;
                        st.warming = false;
                        Ok("Cooling.".to_string())
                    }
                    CameraManualCommand::Warm => {
                        st.warming = true;
                        Ok("Warming.".to_string())
                    }
                    CameraManualCommand::CoolerOff => {
                        st.cooler_on = false;
                        st.warming = false;
                        Ok("Cooler off.".to_string())
                    }
                }
            }),
            C::FilterWheel {
                command: FilterWheelManualCommand::Select { filter },
            } => self.command("change filter", Some(DeviceKind::FilterWheel), |st, now| {
                let index = FILTERS
                    .iter()
                    .position(|f| f.eq_ignore_ascii_case(&filter))
                    .ok_or_else(|| format!("No filter is named {filter}."))?;
                if index != st.filter {
                    st.filter_to = Some((index, now + FILTER_MOVE));
                }
                Ok("Moving.".to_string())
            }),
            C::FlatPanel { command } => self.command("control the flat panel", Some(DeviceKind::FlatPanel), |st, now| {
                match command {
                    FlatPanelManualCommand::OpenCover | FlatPanelManualCommand::CloseCover => {
                        let open = matches!(command, FlatPanelManualCommand::OpenCover);
                        if open != st.cover_open || st.cover_to.is_some() {
                            st.cover_to = Some((open, now + COVER_MOVE));
                        }
                        Ok(if open { "Opening." } else { "Closing." }.to_string())
                    }
                    FlatPanelManualCommand::LightOn => {
                        st.light_on = true;
                        Ok("Light on.".to_string())
                    }
                    FlatPanelManualCommand::LightOff => {
                        st.light_on = false;
                        Ok("Light off.".to_string())
                    }
                    FlatPanelManualCommand::SetBrightness { brightness } => {
                        st.brightness = (brightness as f64).clamp(0.0, 100.0);
                        Ok("Brightness set.".to_string())
                    }
                }
            }),
            C::Focuser { command } => self.command("move the focuser", Some(DeviceKind::Focuser), |st, now| {
                match command {
                    FocuserManualCommand::Move { position } => {
                        if st.autofocus.is_some() {
                            return Err("Autofocus is running.".to_string());
                        }
                        st.focus_target = position.clamp(0, 60_000) as f64;
                        Ok("Moving.".to_string())
                    }
                    FocuserManualCommand::Stop => {
                        st.focus_target = st.focus_pos.round();
                        st.autofocus = None;
                        Ok("Stopped.".to_string())
                    }
                    FocuserManualCommand::Autofocus => {
                        st.autofocus = Some((now, st.focus_pos.round()));
                        Ok("Autofocus started.".to_string())
                    }
                    FocuserManualCommand::CancelAutofocus => {
                        st.autofocus = None;
                        st.focus_target = st.focus_pos.round();
                        Ok("Autofocus cancelled.".to_string())
                    }
                }
            }),
            C::Guider { command } => self.command("control the guider", Some(DeviceKind::Guider), |st, now| {
                match command {
                    GuiderManualCommand::Start { calibrate } => {
                        if st.parked {
                            return Err("The mount is parked, so there are no stars to guide on.".to_string());
                        }
                        st.guide = if calibrate.unwrap_or(false) {
                            GuidePhase::Calibrating(now + CALIBRATION_TIME)
                        } else {
                            GuidePhase::Guiding
                        };
                        Ok("Guiding.".to_string())
                    }
                    GuiderManualCommand::Stop => {
                        st.guide = GuidePhase::Idle;
                        st.guide_steps.clear();
                        Ok("Stopped.".to_string())
                    }
                }
            }),
            C::Rotator { command } => self.command("move the rotator", Some(DeviceKind::Rotator), |st, _| {
                match command {
                    RotatorManualCommand::Move { mechanical_deg } => {
                        st.rot_target = mechanical_deg.rem_euclid(360.0);
                        Ok("Rotating.".to_string())
                    }
                    RotatorManualCommand::Stop => {
                        st.rot_target = st.rot_pos;
                        Ok("Stopped.".to_string())
                    }
                }
            }),
            C::Dome { action } => {
                let _: DomeManualAction = action;
                Err(DriverError::not_configured("control the dome", "The simulator has no dome."))
            }
        }
    }

    async fn read_sequence(&self) -> Result<Value, DriverError> {
        let st = self.state.lock().unwrap();
        Ok(serde_json::json!({ "name": st.loaded, "running": st.running_since.is_some() }))
    }

    async fn load_sequence(
        &self,
        sequence: &ObservatorySequence,
        session: &RigSessionConfig,
    ) -> Result<SessionOutline, DriverError> {
        let plan = resolve_session(
            session,
            sequence,
            SessionEquipment {
                mount: true,
                camera_cooler: true,
                flat_panel: true,
                safety_monitor: true,
                guider: true,
                focuser: true,
            },
        );
        self.state.lock().unwrap().loaded = Some(sequence.target.name.clone());
        Ok(outline(&plan, sequence))
    }

    async fn run_sequence(&self, action: SequenceRunAction) -> Result<(), DriverError> {
        let operation = match action {
            SequenceRunAction::Start => "start the sequence",
            SequenceRunAction::Stop => "stop the sequence",
        };
        self.command(operation, None, |st, now| {
            match action {
                SequenceRunAction::Start => {
                    if st.running_since.is_none() {
                        st.running_since = Some(now);
                    }
                }
                SequenceRunAction::Stop => st.running_since = None,
            }
            Ok(String::new())
        })
        .map(|_| ())
    }

    async fn guiding(&self) -> Result<Option<ObservatoryGuiding>, DriverError> {
        let now = Instant::now();
        let mut st = self.state.lock().unwrap();
        st.advance(now);
        if !st.connected(DeviceKind::Guider) {
            return Ok(None);
        }
        let state = match st.guide {
            GuidePhase::Idle => "Idle",
            GuidePhase::Calibrating(_) => "Calibrating",
            GuidePhase::Guiding => "Guiding",
        };
        let steps: Vec<GuideStep> = st.guide_steps.iter().cloned().collect();
        let ra = rms(steps.iter().map(|s| s.ra_arcsec));
        let dec = rms(steps.iter().map(|s| s.dec_arcsec));
        Ok(Some(ObservatoryGuiding {
            state: Some(state.to_string()),
            pixel_scale: 1.44,
            steps,
            rms_arcsec: GuideRms {
                ra,
                dec,
                total: (ra * ra + dec * dec).sqrt(),
            },
        }))
    }

    async fn image(&self, _: usize) -> Result<Vec<u8>, DriverError> {
        Err(DriverError::refused(
            "read image",
            "The simulator doesn't make images yet.",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn later(st: &mut State, secs: f64) {
        let next = st.last + Duration::from_secs_f64(secs);
        st.advance(next);
    }

    #[test]
    fn unpark_then_park_take_time() {
        let now = Instant::now();
        let mut st = State::new(now);
        assert!(st.parked);
        st.slew = Some(Slew {
            goal: MountGoal::Unpark,
            from: (st.ra, st.dec),
            to: (st.ra, st.dec),
            start: now,
            end: now + UNPARK_TIME,
        });
        later(&mut st, 1.0);
        assert!(st.parked, "still unparking");
        later(&mut st, 1.5);
        assert!(!st.parked && st.tracking);

        let at = st.last;
        st.start_slew(MountGoal::Park, (st.ra, 89.9), at);
        later(&mut st, 10.0);
        assert!(st.parked && !st.tracking);
    }

    #[test]
    fn camera_cools_gradually_and_cannot_beat_its_floor() {
        let mut st = State::new(Instant::now());
        st.cooler_on = true;
        st.setpoint_c = -10.0;
        later(&mut st, 10.0);
        assert!((st.temp_c - (AMBIENT_C - 5.0)).abs() < 0.01);
        later(&mut st, 100.0);
        assert_eq!(st.temp_c, -10.0);

        st.setpoint_c = -60.0;
        later(&mut st, 500.0);
        assert_eq!(st.temp_c, AMBIENT_C - MAX_COOLING_DELTA_C);
    }

    #[test]
    fn warming_turns_the_cooler_off_at_ambient() {
        let mut st = State::new(Instant::now());
        st.cooler_on = true;
        st.temp_c = -10.0;
        st.warming = true;
        later(&mut st, 100.0);
        assert!(!st.cooler_on && !st.warming);
        assert_eq!(st.temp_c, AMBIENT_C);
    }

    #[tokio::test]
    async fn refuses_commands_for_disconnected_devices() {
        let sim = SimDriver::new();
        sim.state.lock().unwrap().devices[1].connected = false;
        let err = sim
            .equipment(ObservatoryEquipmentCommand::Camera {
                command: CameraManualCommand::Cool { temperature_c: -10.0 },
            })
            .await
            .unwrap_err();
        assert!(err.detail().contains("not connected"));
    }

    #[tokio::test]
    async fn fail_rate_one_never_runs_a_command() {
        let sim = SimDriver::new();
        *sim.fail_rate.lock().unwrap() = 1.0;
        for _ in 0..20 {
            let _ = sim
                .equipment(ObservatoryEquipmentCommand::FilterWheel {
                    command: FilterWheelManualCommand::Select { filter: "Ha".into() },
                })
                .await;
        }
        let st = sim.state.lock().unwrap();
        assert!(st.filter_to.is_none() && st.filter == 0);
    }
}
