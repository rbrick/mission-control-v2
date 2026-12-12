//! Turns a rig's session settings, the equipment its sequencer has, and a target plan into one
//! fixed night: the same inputs always give the same steps in the same order.

use serde::Serialize;

use crate::types::{
    MountPosition, ObservatorySequence, ObservatorySessionStep as Step, RigSessionConfig,
};

/// Which devices the sequencer is set up with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionEquipment {
    pub mount: bool,
    /// Whether the camera can hold a setpoint. Assumed when the camera isn't connected to ask.
    pub camera_cooler: bool,
    pub flat_panel: bool,
    pub safety_monitor: bool,
    pub guider: bool,
    pub focuser: bool,
}

/// How the scope gets onto the target.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Acquire {
    Slew,
    Center,
    CenterAndRotate(f64),
}

/// The resolved night. Providers translate it; they don't make choices of their own.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionPlan {
    pub startup: Vec<Step>,
    /// Wait for astronomical dusk before the target and image only until astronomical dawn.
    pub wait_for_dark: bool,
    /// Wait for the target to rise above this and stop imaging when it sets below it.
    pub min_altitude_deg: Option<f64>,
    pub unpark: bool,
    pub acquire: Acquire,
    pub autofocus: bool,
    pub guide: bool,
    pub dither_every: Option<u32>,
    pub meridian_flip: bool,
    pub cool_to_c: Option<i32>,
    /// What runs when the safety monitor turns unsafe mid-target (needs provider support).
    pub on_unsafe: Vec<Step>,
    pub teardown: Vec<Step>,
}

fn position_step(position: MountPosition) -> Option<Step> {
    match position {
        MountPosition::Home => Some(Step::FindHome),
        MountPosition::Park => Some(Step::Park),
        MountPosition::None => None,
    }
}

pub fn resolve_session(
    config: &RigSessionConfig,
    sequence: &ObservatorySequence,
    equipment: SessionEquipment,
) -> SessionPlan {
    let cool_to_c = config.cool_to_c.filter(|_| equipment.camera_cooler);
    let guide = config.guide && equipment.guider;
    let start_position = position_step(config.start_position).filter(|_| equipment.mount);
    let end_position = position_step(config.end_position).filter(|_| equipment.mount);

    // 1. connect, 2. wait until safe, 3. home or park, 4. flat panel dark, open, and disconnect, 5. cool.
    let mut startup = vec![Step::ConnectAll];
    if equipment.safety_monitor {
        startup.push(Step::WaitUntilSafe);
    }
    startup.extend(start_position);
    if equipment.flat_panel {
        startup.extend([Step::FlatLightOff, Step::OpenCover, Step::DisconnectFlatPanel]);
    }
    if cool_to_c.is_some() {
        startup.push(Step::Cool);
    }

    let mut on_unsafe = Vec::new();
    if guide {
        on_unsafe.push(Step::StopGuiding);
    }
    on_unsafe.extend(end_position);

    let mut teardown = Vec::new();
    if guide {
        teardown.push(Step::StopGuiding);
    }
    if equipment.flat_panel {
        teardown.extend([Step::ConnectFlatPanel, Step::CloseCover, Step::DisconnectFlatPanel]);
    }
    teardown.extend(end_position);
    if end_position == Some(Step::FindHome) {
        teardown.push(Step::StopTracking);
    }
    if cool_to_c.is_some() && config.warm_at_end {
        teardown.push(Step::Warm);
    }
    if config.disconnect_at_end {
        teardown.push(Step::DisconnectAll);
    }

    let acquire = match (config.center, sequence.target.position_angle_deg) {
        (false, _) => Acquire::Slew,
        (true, Some(pa)) => Acquire::CenterAndRotate(pa),
        (true, None) => Acquire::Center,
    };

    let min_altitude_deg = sequence
        .min_altitude_deg
        .or_else(|| config.wait_for_target.then_some(f64::from(config.min_altitude_deg)));

    let dither = sequence.dither_every.unwrap_or(config.dither_every);

    SessionPlan {
        startup,
        wait_for_dark: config.wait_for_dark,
        min_altitude_deg,
        unpark: equipment.mount,
        acquire,
        autofocus: config.autofocus && equipment.focuser,
        guide,
        dither_every: (guide && dither > 0).then_some(dither),
        meridian_flip: equipment.mount,
        cool_to_c,
        on_unsafe,
        teardown,
    }
}

/// The plan in plain words, for the assistant to relay and the app to show.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionOutline {
    pub startup: Vec<String>,
    pub target: Vec<String>,
    pub on_unsafe: Vec<String>,
    pub teardown: Vec<String>,
}

fn step_label(step: Step, plan: &SessionPlan) -> String {
    match step {
        Step::ConnectAll => "Connect all equipment".into(),
        Step::DisconnectAll => "Disconnect all equipment".into(),
        Step::WaitUntilSafe => "Wait until the safety monitor reports safe".into(),
        Step::FindHome => "Find home".into(),
        Step::Park => "Park the mount".into(),
        Step::Unpark => "Unpark the mount".into(),
        Step::FlatLightOff => "Turn the flat panel light off".into(),
        Step::OpenCover => "Open the flat panel cover".into(),
        Step::CloseCover => "Close the flat panel cover".into(),
        Step::DisconnectFlatPanel => "Disconnect the flat panel".into(),
        Step::ConnectFlatPanel => "Connect the flat panel".into(),
        Step::Cool => match plan.cool_to_c {
            Some(t) => format!("Cool the camera to {t} °C"),
            None => "Cool the camera".into(),
        },
        Step::Warm => "Warm the camera".into(),
        Step::StopGuiding => "Stop guiding".into(),
        Step::StopTracking => "Stop tracking".into(),
    }
}

pub fn outline(plan: &SessionPlan, sequence: &ObservatorySequence) -> SessionOutline {
    let labels = |steps: &[Step]| -> Vec<String> { steps.iter().map(|s| step_label(*s, plan)).collect() };
    let mut target = Vec::new();
    if plan.wait_for_dark {
        target.push("Wait for astronomical dusk".to_string());
    }
    if let Some(alt) = plan.min_altitude_deg {
        target.push(format!("Wait for {} to rise above {alt}°", sequence.target.name));
    }
    if plan.unpark {
        target.push("Unpark the mount".into());
    }
    target.push(match plan.acquire {
        Acquire::Slew => format!("Slew to {}", sequence.target.name),
        Acquire::Center => format!("Plate-solve and center {}", sequence.target.name),
        Acquire::CenterAndRotate(pa) => {
            format!("Plate-solve, center and rotate to {pa}° on {}", sequence.target.name)
        }
    });
    if plan.autofocus {
        target.push("Autofocus".into());
    }
    if plan.guide {
        target.push("Start guiding".into());
    }
    for row in &sequence.exposures {
        let filter = row.filter.as_deref().map(|f| format!(" {f}")).unwrap_or_default();
        target.push(format!("{} ×{filter} {} s", row.count, row.exposure_sec));
    }
    if let Some(n) = plan.dither_every {
        target.push(format!("Dither every {n} frames"));
    }
    let mut until = Vec::new();
    if plan.wait_for_dark {
        until.push("astronomical dawn".to_string());
    }
    if let Some(alt) = plan.min_altitude_deg {
        until.push(format!("the target sets below {alt}°"));
    }
    if !until.is_empty() {
        target.push(format!("Stop imaging at {}", until.join(" or when ")));
    }
    SessionOutline {
        startup: labels(&plan.startup),
        target,
        on_unsafe: labels(&plan.on_unsafe),
        teardown: labels(&plan.teardown),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{SequenceExposure, SequenceTarget};

    fn m42() -> ObservatorySequence {
        ObservatorySequence {
            name: "M42".into(),
            target: SequenceTarget {
                name: "M42".into(),
                ra_deg: 83.82,
                dec_deg: -5.39,
                position_angle_deg: Some(15.0),
            },
            exposures: vec![SequenceExposure {
                filter: Some("Ha".into()),
                exposure_sec: 300.0,
                count: 20,
                gain: None,
                binning: None,
            }],
            dither_every: None,
            min_altitude_deg: None,
            rig_id: None,
        }
    }

    const FULL: SessionEquipment = SessionEquipment {
        mount: true,
        camera_cooler: true,
        flat_panel: true,
        safety_monitor: true,
        guider: true,
        focuser: true,
    };

    #[test]
    fn full_rig_runs_the_standard_night() {
        let plan = resolve_session(&RigSessionConfig::default(), &m42(), FULL);
        assert_eq!(
            plan.startup,
            [
                Step::ConnectAll,
                Step::WaitUntilSafe,
                Step::FindHome,
                Step::FlatLightOff,
                Step::OpenCover,
                Step::DisconnectFlatPanel,
                Step::Cool,
            ]
        );
        assert_eq!(
            plan.teardown,
            [
                Step::StopGuiding,
                Step::ConnectFlatPanel,
                Step::CloseCover,
                Step::DisconnectFlatPanel,
                Step::Park,
                Step::Warm,
                Step::DisconnectAll,
            ]
        );
        assert_eq!(plan.on_unsafe, [Step::StopGuiding, Step::Park]);
        assert_eq!(plan.acquire, Acquire::CenterAndRotate(15.0));
        assert_eq!(plan.dither_every, Some(3));
        assert_eq!(plan.min_altitude_deg, Some(30.0));
        assert!(plan.wait_for_dark && plan.autofocus && plan.guide && plan.unpark);
    }

    #[test]
    fn same_inputs_give_the_same_plan() {
        let a = resolve_session(&RigSessionConfig::default(), &m42(), FULL);
        let b = resolve_session(&RigSessionConfig::default(), &m42(), FULL);
        assert_eq!(a, b);
        assert_eq!(outline(&a, &m42()), outline(&b, &m42()));
    }

    #[test]
    fn missing_equipment_drops_its_steps() {
        let bare = SessionEquipment {
            mount: true,
            camera_cooler: false,
            flat_panel: false,
            safety_monitor: false,
            guider: false,
            focuser: false,
        };
        let plan = resolve_session(&RigSessionConfig::default(), &m42(), bare);
        assert_eq!(plan.startup, [Step::ConnectAll, Step::FindHome]);
        assert_eq!(plan.teardown, [Step::Park, Step::DisconnectAll]);
        assert_eq!(plan.cool_to_c, None);
        assert_eq!(plan.dither_every, None, "no guider, no dither");
        assert!(!plan.autofocus && !plan.guide);
    }

    #[test]
    fn imaging_only_instance_skips_guiding_and_home_to_home() {
        let config = RigSessionConfig {
            guide: false,
            end_position: MountPosition::Home,
            cool_to_c: None,
            wait_for_target: false,
            ..RigSessionConfig::default()
        };
        let plan = resolve_session(&config, &m42(), FULL);
        assert!(!plan.guide);
        assert_eq!(plan.dither_every, None);
        assert_eq!(plan.min_altitude_deg, None);
        assert_eq!(
            plan.teardown,
            [
                Step::ConnectFlatPanel,
                Step::CloseCover,
                Step::DisconnectFlatPanel,
                Step::FindHome,
                Step::StopTracking,
                Step::DisconnectAll,
            ]
        );
        assert!(!plan.startup.contains(&Step::Cool));
    }

    #[test]
    fn disconnect_at_end_can_be_disabled() {
        let config = RigSessionConfig {
            disconnect_at_end: false,
            ..RigSessionConfig::default()
        };
        let plan = resolve_session(&config, &m42(), FULL);
        assert_eq!(
            plan.startup,
            [
                Step::ConnectAll,
                Step::WaitUntilSafe,
                Step::FindHome,
                Step::FlatLightOff,
                Step::OpenCover,
                Step::DisconnectFlatPanel,
                Step::Cool,
            ]
        );
        assert_eq!(
            plan.teardown,
            [
                Step::StopGuiding,
                Step::ConnectFlatPanel,
                Step::CloseCover,
                Step::DisconnectFlatPanel,
                Step::Park,
                Step::Warm,
            ]
        );
    }

    #[test]
    fn sequence_overrides_dither_and_altitude() {
        let mut seq = m42();
        seq.dither_every = Some(0);
        seq.min_altitude_deg = Some(20.0);
        seq.target.position_angle_deg = None;
        let plan = resolve_session(&RigSessionConfig::default(), &seq, FULL);
        assert_eq!(plan.dither_every, None);
        assert_eq!(plan.min_altitude_deg, Some(20.0));
        assert_eq!(plan.acquire, Acquire::Center);
    }
}
