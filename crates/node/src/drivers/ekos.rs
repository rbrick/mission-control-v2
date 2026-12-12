use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tokio::{process::Command, sync::Mutex};

use futures_util::future::join_all;

use super::{DriverError, DriverSequenceActivity, SequenceRunAction};
use crate::{
    session::SessionOutline,
    types::{ObservatorySequence, RigSessionConfig, SequenceStep, SequenceStepState},
};

const SERVICE: &str = "org.kde.kstars";
const CAPTURE: &str = "Capture";
const SCHEDULER: &str = "Scheduler";

pub struct Ekos {
    module: &'static str,
    data_dir: PathBuf,
    image_dir: String,
    operation: Mutex<()>,
    /// What the node last loaded, to name the scheduler's preparation step.
    loaded: std::sync::Mutex<Option<LoadedPlan>>,
    /// The capture queue's jobs, read once per queue: they don't change while it runs.
    queue: std::sync::Mutex<Vec<CaptureJob>>,
}

#[derive(Debug, Clone, PartialEq)]
struct LoadedPlan {
    target: String,
    autofocus: bool,
    center: bool,
    guide: bool,
    /// The capture rows written for the job, so a job not yet started still lists them.
    captures: Vec<CaptureJob>,
}

/// One row of the Ekos capture queue.
#[derive(Debug, Clone, PartialEq)]
struct CaptureJob {
    filter: Option<String>,
    exposure_sec: Option<f64>,
    count: Option<u32>,
}

/// A capture job's progress as Ekos reports it on this poll.
#[derive(Debug, Clone, Default, PartialEq)]
struct CaptureProgress {
    captured: Option<u32>,
    /// Whether this is the job Ekos reports active (getActiveJobID).
    active: bool,
    /// Ekos's status string, translated: "Idle", "In Progress", "Error", "Aborted" or "Complete".
    state: String,
}

impl Ekos {
    pub fn for_rig(id: &str, data_dir: &Path) -> Option<Self> {
        if !cfg!(target_os = "linux") || std::env::var("MC_EKOS_RIG").ok()?.as_str() != id {
            return None;
        }
        let module = match std::env::var("MC_EKOS_MODE").as_deref() {
            Ok("capture") => CAPTURE,
            _ => SCHEDULER,
        };
        Some(Self {
            module,
            data_dir: data_dir.join("ekos"),
            image_dir: std::env::var("MC_EKOS_IMAGE_DIR").unwrap_or_default(),
            loaded: std::sync::Mutex::new(None),
            queue: std::sync::Mutex::new(Vec::new()),
            operation: Mutex::new(()),
        })
    }

    async fn request(module: &str, verb: &str, args: &[&str]) -> Result<Value, DriverError> {
        let mut command = Command::new("busctl");
        command.args(["--user", "--json=short", "--timeout=3s"]);
        let no_reply =
            matches!(args[0], "abort" | "stop") || (module == SCHEDULER && args[0] == "start");
        if verb == "call" && no_reply {
            command.arg("--expect-reply=no");
        }
        let command = command
            .args(["--", verb, SERVICE])
            .arg(format!("/KStars/Ekos/{module}"))
            .arg(format!("org.kde.kstars.Ekos.{module}"))
            .args(args)
            .kill_on_drop(true)
            .output();
        let output = command
            .await
            .map_err(|err| DriverError::unreachable("Ekos", err.to_string()))?;
        if !output.status.success() {
            return Err(DriverError::unreachable(
                "Ekos",
                String::from_utf8_lossy(&output.stderr).trim(),
            ));
        }
        if output.stdout.is_empty() {
            return Ok(Value::Null);
        }
        let response: Value = serde_json::from_slice(&output.stdout)
            .map_err(|err| DriverError::unreachable("Ekos", err.to_string()))?;
        let data = &response["data"];
        Ok(if verb == "call" {
            data[0].clone()
        } else {
            data.clone()
        })
    }

    async fn property(module: &str, name: &str) -> Result<Value, DriverError> {
        Self::request(module, "get-property", &[name]).await
    }

    async fn running(module: &str) -> Result<bool, DriverError> {
        let state = Self::property(module, "status").await?;
        // Qt registers these enum properties as an integer or a single-field structure.
        let code = state
            .as_i64()
            .or_else(|| state.get(0).and_then(Value::as_i64))
            .ok_or_else(|| {
                DriverError::unreachable("Ekos status", "Unexpected Ekos status type.")
            })?;
        Ok(if module == CAPTURE {
            !matches!(code, 0 | 6 | 19)
        } else {
            !matches!(code, 0 | 5)
        })
    }

    async fn require_idle() -> Result<(), DriverError> {
        if Self::running(SCHEDULER).await? || Self::running(CAPTURE).await? {
            return Err(DriverError::refused(
                "Ekos sequence",
                "Stop active Ekos scheduler and capture jobs first.",
            ));
        }
        Ok(())
    }

    async fn scheduler_jobs() -> Result<Value, DriverError> {
        let jobs = Self::property(SCHEDULER, "jsonJobs").await?;
        serde_json::from_str(jobs.as_str().unwrap_or_default())
            .map_err(|err| DriverError::unreachable("read Ekos scheduler", err.to_string()))
    }

    pub async fn activity(&self) -> Result<DriverSequenceActivity, DriverError> {
        let scheduler_running = Self::running(SCHEDULER).await?;
        let running = scheduler_running || Self::running(CAPTURE).await?;
        let (targets, current) = if self.module == SCHEDULER || scheduler_running {
            let jobs = Self::scheduler_jobs().await?;
            let targets = jobs
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|job| job["name"].as_str().map(str::to_owned))
                .collect();
            (targets, Self::property(SCHEDULER, "currentJobName").await?)
        } else {
            let target = Self::request(CAPTURE, "call", &["getTargetName"]).await?;
            (
                target
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .into_iter()
                    .collect(),
                target,
            )
        };
        let running_path = if running {
            current
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .into_iter()
                .collect()
        } else {
            Vec::new()
        };
        // Steps are a bonus: if Ekos won't say, the rest of the activity still reports.
        let steps = self
            .steps(running, scheduler_running, current.as_str().unwrap_or_default())
            .await
            .unwrap_or_default();
        Ok(DriverSequenceActivity {
            running,
            running_path,
            loaded_targets: targets,
            steps,
        })
    }

    async fn int(method: &str, index: Option<&str>) -> Option<i64> {
        let value = match index {
            Some(i) => Self::capture_job_field(method, i).await.ok()?,
            None => Self::request(CAPTURE, "call", &[method]).await.ok()?,
        };
        value.as_i64().or_else(|| value.as_f64().map(|n| n as i64))
    }

    /// The capture queue's jobs, from the cache while the queue's length holds.
    async fn capture_jobs(&self, count: usize) -> Result<Vec<CaptureJob>, DriverError> {
        let cached = self.queue.lock().unwrap().clone();
        if cached.len() == count {
            return Ok(cached);
        }
        let jobs = join_all((0..count).map(|index| async move {
            let index = index.to_string();
            let (filter, exposure, frames) = tokio::join!(
                Self::capture_job_field("getJobFilterName", &index),
                Self::capture_job_field("getJobExposureDuration", &index),
                Self::int("getJobImageCount", Some(&index)),
            );
            CaptureJob {
                filter: filter.ok().and_then(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)),
                exposure_sec: exposure.ok().and_then(|v| v.as_f64()).filter(|n| n.is_finite() && *n > 0.0),
                count: frames.and_then(|n| u32::try_from(n).ok()),
            }
        }))
        .await;
        *self.queue.lock().unwrap() = jobs.clone();
        Ok(jobs)
    }

    async fn steps(&self, running: bool, scheduler_running: bool, current_job: &str) -> Result<Vec<SequenceStep>, DriverError> {
        let count = Self::int("getJobCount", None)
            .await
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| *n <= 200)
            .unwrap_or(0);
        let (jobs, active) = tokio::join!(self.capture_jobs(count), Self::int("getActiveJobID", None));
        let jobs = jobs?;
        let progress = join_all((0..count).map(|index_num| async move {
            let index = index_num.to_string();
            let (captured, state) = tokio::join!(
                Self::int("getJobImageProgress", Some(&index)),
                Self::capture_job_field("getJobState", &index),
            );
            CaptureProgress {
                captured: captured.and_then(|n| u32::try_from(n).ok()),
                active: active == i64::try_from(index_num).ok(),
                state: state.ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default(),
            }
        }))
        .await;
        let captures = capture_steps(&jobs, &progress, running);
        if self.module != SCHEDULER && !scheduler_running {
            return Ok(captures);
        }
        let scheduler = Self::scheduler_jobs().await.unwrap_or(Value::Null);
        let loaded = self.loaded.lock().unwrap().clone();
        Ok(scheduler_steps(&scheduler, current_job, scheduler_running, loaded.as_ref(), captures))
    }

    async fn capture_job_field(method: &str, index: &str) -> Result<Value, DriverError> {
        Self::request(CAPTURE, "call", &[method, "i", index]).await
    }

    pub async fn read(&self) -> Result<Value, DriverError> {
        let _operation = self.operation.lock().await;
        if self.module == SCHEDULER {
            return Self::scheduler_jobs().await;
        }
        let count = Self::request(CAPTURE, "call", &["getJobCount"]).await?;
        let count = count
            .as_u64()
            .filter(|count| *count <= 10_000)
            .ok_or_else(|| {
                DriverError::unreachable("read Ekos capture queue", "Invalid Ekos job count.")
            })?;
        let mut jobs = Vec::new();
        for index in 0..count {
            let index = index.to_string();
            let (filter, exposure, count, captured, state) = tokio::try_join!(
                Self::capture_job_field("getJobFilterName", &index),
                Self::capture_job_field("getJobExposureDuration", &index),
                Self::capture_job_field("getJobImageCount", &index),
                Self::capture_job_field("getJobImageProgress", &index),
                Self::capture_job_field("getJobState", &index),
            )?;
            jobs.push(
                json!({"filter": filter, "exposureSec": exposure, "count": count,
                "captured": captured, "state": state}),
            );
        }
        Ok(json!({"jobs": jobs}))
    }

    pub async fn load(
        &self,
        sequence: &ObservatorySequence,
        session: &RigSessionConfig,
    ) -> Result<SessionOutline, DriverError> {
        let _operation = self.operation.lock().await;
        Self::require_idle().await?;
        if !Path::new(&self.image_dir).is_absolute() {
            return Err(DriverError::not_configured(
                "load Ekos sequence",
                "Set MC_EKOS_IMAGE_DIR to an absolute image directory.",
            ));
        }
        self.queue.lock().unwrap().clear();
        *self.loaded.lock().unwrap() = None;
        let mut session = session.clone();
        if session.cool_to_c.is_some()
            && Self::request(CAPTURE, "call", &["hasCoolerControl"]).await? != true
        {
            session.cool_to_c = None;
        }
        let instance = uuid::Uuid::new_v4().to_string();
        let image_dir = Path::new(&self.image_dir).join(&instance);
        let capture = capture_xml(
            sequence,
            &session,
            image_dir.to_str().ok_or_else(invalid_path)?,
        )?;
        let directory = std::path::absolute(self.data_dir.join(instance)).map_err(file_error)?;
        tokio::fs::create_dir_all(&directory)
            .await
            .map_err(file_error)?;
        let capture_path = directory.join("capture.esq");
        tokio::fs::write(&capture_path, capture)
            .await
            .map_err(file_error)?;
        let capture_path = capture_path.to_str().ok_or_else(invalid_path)?;
        let loaded = if self.module == SCHEDULER {
            let scheduler_path = directory.join("schedule.esl");
            tokio::fs::write(
                &scheduler_path,
                scheduler_xml(sequence, &session, capture_path),
            )
            .await
            .map_err(file_error)?;
            let scheduler_path = scheduler_path.to_str().ok_or_else(invalid_path)?;
            Self::request(SCHEDULER, "call", &["loadScheduler", "s", scheduler_path]).await?
        } else {
            Self::request(
                CAPTURE,
                "call",
                &[
                    "loadSequenceQueue",
                    "ssbs",
                    capture_path,
                    "",
                    "true",
                    &sequence.target.name,
                ],
            )
            .await?
        };
        if loaded != true {
            return Err(DriverError::refused(
                "load Ekos sequence",
                "Ekos rejected the generated sequence.",
            ));
        }
        *self.loaded.lock().unwrap() = Some(LoadedPlan {
            target: sequence.target.name.clone(),
            autofocus: session.autofocus,
            center: session.center,
            guide: session.guide,
            captures: sequence
                .exposures
                .iter()
                .map(|row| CaptureJob {
                    filter: row.filter.clone(),
                    exposure_sec: Some(row.exposure_sec),
                    count: Some(row.count),
                })
                .collect(),
        });
        Ok(SessionOutline {
            startup: Vec::new(),
            target: vec![format!(
                "{} exposure rows for {}",
                sequence.exposures.len(),
                sequence.target.name
            )],
            on_unsafe: Vec::new(),
            teardown: Vec::new(),
        })
    }

    pub async fn run(&self, action: SequenceRunAction) -> Result<(), DriverError> {
        let _operation = self.operation.lock().await;
        match action {
            SequenceRunAction::Start => {
                Self::require_idle().await?;
                if self.module == SCHEDULER {
                    if !Self::scheduler_jobs()
                        .await?
                        .as_array()
                        .is_some_and(|jobs| !jobs.is_empty())
                    {
                        return Err(DriverError::refused(
                            "start Ekos scheduler",
                            "Load a scheduler job first.",
                        ));
                    }
                    Self::request(SCHEDULER, "call", &["start"]).await?;
                } else {
                    let count = Self::request(CAPTURE, "call", &["getJobCount"]).await?;
                    if !count.as_u64().is_some_and(|count| count > 0) {
                        return Err(DriverError::refused(
                            "start Ekos capture",
                            "Load a capture queue first.",
                        ));
                    }
                    Self::request(CAPTURE, "call", &["start", "s", ""]).await?;
                }
            }
            SequenceRunAction::Stop => {
                if Self::running(SCHEDULER).await? {
                    Self::request(SCHEDULER, "call", &["stop"]).await?;
                } else {
                    Self::request(CAPTURE, "call", &["abort", "s", ""]).await?;
                }
            }
        }
        Ok(())
    }
}

/// A capture job's state. KStars's `getJobState` returns a translated status ("Idle",
/// "In Progress", "Error", "Aborted", "Complete" in English: SequenceJob::StatusStrings), so the
/// active job's index and the frame counts decide first and the English names only fill in.
fn capture_state(job: &CaptureJob, progress: &CaptureProgress, running: bool) -> SequenceStepState {
    let state = progress.state.to_ascii_lowercase();
    let full = matches!((progress.captured, job.count), (Some(done), Some(total)) if total > 0 && done >= total);
    if full || state.contains("complete") {
        SequenceStepState::Done
    } else if running && progress.active {
        SequenceStepState::Running
    } else if state.contains("error") {
        SequenceStepState::Failed
    } else {
        // Idle, or aborted by a stop: the job can still be resumed.
        SequenceStepState::Pending
    }
}

fn fmt_seconds(n: f64) -> String {
    if (n - n.round()).abs() < 1e-9 { format!("{}", n.round() as i64) } else { format!("{n}") }
}

fn step(name: String, state: SequenceStepState) -> SequenceStep {
    SequenceStep { name, state, area: Some("Targets".into()), completed: None, total: None }
}

/// The capture queue as steps, worded as NINA's are ("Capture Ha 300s", 18 / 36) and filed
/// under the imaging part of the night.
fn capture_steps(jobs: &[CaptureJob], progress: &[CaptureProgress], running: bool) -> Vec<SequenceStep> {
    jobs.iter()
        .zip(progress)
        .map(|(job, prog)| {
            let name = match (&job.filter, job.exposure_sec) {
                (Some(f), Some(t)) => format!("Capture {f} {}s", fmt_seconds(t)),
                (None, Some(t)) => format!("Capture {}s", fmt_seconds(t)),
                (Some(f), None) => format!("Capture {f}"),
                (None, None) => "Capture".to_string(),
            };
            let state = capture_state(job, prog, running);
            SequenceStep {
                completed: job.count.map(|total| {
                    if state == SequenceStepState::Done { total } else { prog.captured.unwrap_or(0).min(total) }
                }),
                total: job.count,
                ..step(name, state)
            }
        })
        .collect()
}

/// Where a scheduler job is in its run, from its SchedulerJobStage (kstars/ekos/scheduler/
/// schedulertypes.h): 0 slew, 1 focus, 2 align (re-slew and post-align focus included),
/// 3 guide, 4 capture, 5 finished.
fn stage_phase(stage: i64) -> u8 {
    match stage {
        0..=2 => 0,
        3 | 4 => 1,
        5..=10 => 2,
        11 | 12 => 3,
        13 => 4,
        _ => 5,
    }
}

/// The steps a scheduler job takes before capturing, each with the phase it runs in. With the
/// node's own plan these follow the rig's session; for a job loaded some other way, Ekos
/// doesn't say which it will run, so focus, align and guide share one step.
fn prepare_steps(target: &str, plan: Option<&LoadedPlan>) -> Vec<(String, u8, u8)> {
    let mut steps = vec![(format!("Slew to {target}"), 0, 0)];
    match plan {
        Some(plan) => {
            if plan.autofocus {
                steps.push(("Autofocus".into(), 1, 1));
            }
            if plan.center {
                steps.push((format!("Plate solve and center {target}"), 2, 2));
            }
            if plan.guide {
                steps.push(("Start guiding".into(), 3, 3));
            }
        }
        None => steps.push(("Focus, align and guide".into(), 1, 3)),
    }
    steps
}

fn int_field(job: &Value, key: &str) -> Option<i64> {
    job[key].as_i64()
}

/// A scheduler job's state, its SchedulerJobStatus: 0 idle, 1 evaluating, 2 scheduled, 3 busy,
/// 4 error, 5 aborted (rescheduled), 6 invalid, 7 complete.
fn scheduler_state(job: &Value) -> SequenceStepState {
    match int_field(job, "state") {
        Some(3) => SequenceStepState::Running,
        Some(4) | Some(6) => SequenceStepState::Failed,
        Some(7) => SequenceStepState::Done,
        _ => SequenceStepState::Pending,
    }
}

/// Each scheduler job becomes its preparation steps and its captures. The running job's
/// captures come live from the capture module (the scheduler loads a job's queue when it starts
/// it); a job not running lists the rows the node wrote for it, or one capture step with the
/// scheduler's frame counts.
fn scheduler_steps(
    jobs: &Value,
    current_job: &str,
    running: bool,
    plan: Option<&LoadedPlan>,
    captures: Vec<SequenceStep>,
) -> Vec<SequenceStep> {
    let mut out = Vec::new();
    let mut captures = Some(captures);
    for job in jobs.as_array().into_iter().flatten() {
        let Some(name) = job["name"].as_str().map(str::trim).filter(|n| !n.is_empty()) else {
            continue;
        };
        let plan = plan.filter(|p| p.target == name);
        let state = scheduler_state(job);
        let current = running && name == current_job;
        let phase = if current {
            stage_phase(int_field(job, "stage").unwrap_or(0))
        } else if state == SequenceStepState::Done {
            5
        } else {
            0
        };
        for (label, from, to) in prepare_steps(name, plan) {
            let prep = if phase > to {
                SequenceStepState::Done
            } else if current && phase >= from {
                SequenceStepState::Running
            } else if !current && state == SequenceStepState::Failed && from == 0 {
                SequenceStepState::Failed
            } else {
                SequenceStepState::Pending
            };
            out.push(step(label, prep));
        }
        let live = if current { captures.take().filter(|c| !c.is_empty()) } else { None };
        let counts = |s: SequenceStep| SequenceStep {
            completed: int_field(job, "completedCount").and_then(|n| u32::try_from(n).ok()),
            total: int_field(job, "sequenceCount").and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0),
            ..s
        };
        let capture_state = match (current, phase) {
            (true, 4) => SequenceStepState::Running,
            (_, 5) => SequenceStepState::Done,
            _ => SequenceStepState::Pending,
        };
        match (live, plan.filter(|p| !p.captures.is_empty())) {
            (Some(live), _) => out.extend(live),
            (None, Some(plan)) => {
                let blank = vec![CaptureProgress::default(); plan.captures.len()];
                out.extend(capture_steps(&plan.captures, &blank, false).into_iter().map(|mut c| {
                    c.state = capture_state;
                    if capture_state == SequenceStepState::Done {
                        c.completed = c.total;
                    }
                    c
                }));
            }
            (None, None) => out.push(counts(step(format!("Capture {name}"), capture_state))),
        }
    }
    out
}

fn file_error(err: std::io::Error) -> DriverError {
    DriverError::not_configured("write Ekos sequence", err.to_string())
}

fn invalid_path() -> DriverError {
    DriverError::not_configured(
        "write Ekos sequence",
        "Ekos sequence paths must be valid UTF-8.",
    )
}

fn xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn capture_xml(
    sequence: &ObservatorySequence,
    session: &RigSessionConfig,
    image_dir: &str,
) -> Result<String, DriverError> {
    let mut output =
        String::from("<?xml version='1.0' encoding='UTF-8'?>\n<SequenceQueue version='2.6'>\n");
    let target = xml(&sequence.target.name);
    let directory = xml(image_dir);
    let dither = if session.guide {
        sequence.dither_every.unwrap_or(session.dither_every)
    } else {
        0
    };
    for (index, row) in sequence.exposures.iter().enumerate() {
        if row.count > i32::MAX as u32 || dither > i32::MAX as u32 {
            return Err(DriverError::refused(
                "create Ekos capture queue",
                "Exposure count or dither interval exceeds Ekos limits.",
            ));
        }
        let exposure = row.exposure_sec;
        let count = row.count;
        let bin = row.binning.unwrap_or(1);
        output.push_str(&format!(
            "<Job>\n\
             <Exposure>{exposure}</Exposure><Encoding>FITS</Encoding>\n\
             <Binning><X>{bin}</X><Y>{bin}</Y></Binning>\n\
             <Type>Light</Type><Count>{count}</Count><Delay>0</Delay>\n\
             <TargetName>{target}</TargetName><FITSDirectory>{directory}</FITSDirectory>\n\
             <PlaceholderFormat>/job_{index}/Light</PlaceholderFormat>\n\
             <PlaceholderSuffix>3</PlaceholderSuffix><UploadMode>0</UploadMode>\n\
             <GuideDitherPerJob>{dither}</GuideDitherPerJob>\n"
        ));
        if let Some(filter) = &row.filter {
            output.push_str(&format!("<Filter>{}</Filter>\n", xml(filter)));
        }
        if let Some(temperature) = session.cool_to_c {
            output.push_str(&format!(
                "<Temperature force='true'>{temperature}</Temperature>\n"
            ));
        }
        if let Some(gain) = row.gain {
            output.push_str(&format!("<Properties><PropertyVector name='CCD_GAIN'><OneElement name='GAIN'>{gain}</OneElement></PropertyVector></Properties>\n"));
        }
        output.push_str("</Job>\n");
    }
    output.push_str("</SequenceQueue>\n");
    Ok(output)
}

fn scheduler_xml(
    sequence: &ObservatorySequence,
    session: &RigSessionConfig,
    capture_path: &str,
) -> String {
    let name = xml(&sequence.target.name);
    let ra = sequence.target.ra_deg / 15.0;
    let dec = sequence.target.dec_deg;
    let path = xml(capture_path);
    let mut constraints = String::new();
    if let Some(altitude) = sequence.min_altitude_deg.or_else(|| {
        session
            .wait_for_target
            .then_some(f64::from(session.min_altitude_deg))
    }) {
        constraints.push_str(&format!(
            "<Constraint value='{altitude}'>MinimumAltitude</Constraint>"
        ));
    }
    if session.wait_for_dark {
        constraints.push_str("<Constraint>EnforceTwilight</Constraint>");
    }
    let mut steps = String::from("<Step>Track</Step>");
    for (enabled, step) in [
        (session.autofocus, "Focus"),
        (session.center, "Align"),
        (session.guide, "Guide"),
    ] {
        if enabled {
            steps.push_str(&format!("<Step>{step}</Step>"));
        }
    }
    let angle = sequence
        .target
        .position_angle_deg
        .map(|angle| format!("<PositionAngle>{angle}</PositionAngle>"))
        .unwrap_or_default();
    format!("<?xml version='1.0' encoding='UTF-8'?>\n<SchedulerList version='2.2'>\n<Job><JobType lead='true'/><Name>{name}</Name><Coordinates><J2000RA>{ra}</J2000RA><J2000DE>{dec}</J2000DE></Coordinates>{angle}<Sequence>{path}</Sequence><StartupCondition><Condition>ASAP</Condition></StartupCondition><Constraints>{constraints}</Constraints><CompletionCondition><Condition>Sequence</Condition></CompletionCondition><Steps>{steps}</Steps></Job>\n</SchedulerList>\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(filter: &str, exposure: f64, count: u32) -> CaptureJob {
        CaptureJob { filter: Some(filter.into()), exposure_sec: Some(exposure), count: Some(count) }
    }

    fn progress(captured: u32, active: bool, state: &str) -> CaptureProgress {
        CaptureProgress { captured: Some(captured), active, state: state.into() }
    }

    fn summary(steps: &[SequenceStep]) -> Vec<(&str, SequenceStepState, Option<u32>, Option<u32>)> {
        steps.iter().map(|s| (s.name.as_str(), s.state, s.completed, s.total)).collect()
    }

    #[test]
    fn capture_queue_becomes_capture_steps() {
        use SequenceStepState::*;
        let jobs = [job("Ha", 300.0, 36), job("OIII", 300.0, 20), job("SII", 300.0, 20), job("L", 60.0, 10)];
        let steps = capture_steps(
            &jobs,
            &[
                progress(36, false, "Complete"),
                progress(18, true, "In Progress"),
                progress(0, false, "Idle"),
                progress(2, false, "Error"),
            ],
            true,
        );
        assert_eq!(
            summary(&steps),
            vec![
                ("Capture Ha 300s", Done, Some(36), Some(36)),
                ("Capture OIII 300s", Running, Some(18), Some(20)),
                ("Capture SII 300s", Pending, Some(0), Some(20)),
                ("Capture L 60s", Failed, Some(2), Some(10)),
            ]
        );
        assert!(steps.iter().all(|s| s.area.as_deref() == Some("Targets")));
        // A translated KStars: the active job and frame counts still tell the story.
        let steps = capture_steps(&jobs[..3], &[progress(36, false, "Terminé"), progress(3, true, "En cours"), progress(0, false, "Inactif")], true);
        assert_eq!([steps[0].state, steps[1].state, steps[2].state], [Done, Running, Pending]);
        // Stopped: nothing is running, the partly done job waits to resume.
        let steps = capture_steps(&jobs[..2], &[progress(36, false, "Complete"), progress(3, true, "Aborted")], false);
        assert_eq!(steps[1].state, Pending);
    }

    #[test]
    fn scheduler_jobs_follow_their_stage() {
        use SequenceStepState::*;
        let plan = LoadedPlan {
            target: "NGC 7000".into(),
            autofocus: true,
            center: true,
            guide: true,
            captures: vec![job("Ha", 300.0, 36)],
        };
        let states = |stage: i64, captures: Vec<SequenceStep>| {
            let jobs = json!([{ "name": "NGC 7000", "state": 3, "stage": stage }]);
            scheduler_steps(&jobs, "NGC 7000", true, Some(&plan), captures)
                .iter()
                .map(|s| s.state)
                .collect::<Vec<_>>()
        };

        let jobs = json!([{ "name": "NGC 7000", "state": 2, "stage": 0 }]);
        assert_eq!(
            summary(&scheduler_steps(&jobs, "", false, Some(&plan), Vec::new())),
            vec![
                ("Slew to NGC 7000", Pending, None, None),
                ("Autofocus", Pending, None, None),
                ("Plate solve and center NGC 7000", Pending, None, None),
                ("Start guiding", Pending, None, None),
                ("Capture Ha 300s", Pending, Some(0), Some(36)),
            ]
        );
        // SCHEDSTAGE_SLEWING, _FOCUSING, _ALIGNING, _POSTALIGN_FOCUSING, _GUIDING.
        assert_eq!(states(1, Vec::new()), [Running, Pending, Pending, Pending, Pending]);
        assert_eq!(states(3, Vec::new()), [Done, Running, Pending, Pending, Pending]);
        assert_eq!(states(5, Vec::new()), [Done, Done, Running, Pending, Pending]);
        assert_eq!(states(9, Vec::new()), [Done, Done, Running, Pending, Pending]);
        assert_eq!(states(11, Vec::new()), [Done, Done, Done, Running, Pending]);
        // SCHEDSTAGE_CAPTURING, with the capture module's live queue.
        let live = capture_steps(&plan.captures, &[progress(18, true, "In Progress")], true);
        let jobs = json!([
            { "name": "NGC 7000", "state": 3, "stage": 13 },
            { "name": "M31", "state": 2, "stage": 0, "sequenceCount": 40, "completedCount": 0 },
            { "name": "M42", "state": 7, "stage": 14, "sequenceCount": 20, "completedCount": 20 }
        ]);
        assert_eq!(
            summary(&scheduler_steps(&jobs, "NGC 7000", true, Some(&plan), live)),
            vec![
                ("Slew to NGC 7000", Done, None, None),
                ("Autofocus", Done, None, None),
                ("Plate solve and center NGC 7000", Done, None, None),
                ("Start guiding", Done, None, None),
                ("Capture Ha 300s", Running, Some(18), Some(36)),
                ("Slew to M31", Pending, None, None),
                ("Focus, align and guide", Pending, None, None),
                ("Capture M31", Pending, Some(0), Some(40)),
                ("Slew to M42", Done, None, None),
                ("Focus, align and guide", Done, None, None),
                ("Capture M42", Done, Some(20), Some(20)),
            ]
        );
    }

    #[test]
    fn generates_linked_capture_and_scheduler_files() {
        let sequence: ObservatorySequence = serde_json::from_value(json!({
            "name": "Night",
            "target": {"name": "M31 & friends", "raDeg": 30, "decDeg": 40, "positionAngleDeg": 90},
            "exposures": [
                {"filter": "L < 500", "exposureSec": 30.5, "count": 6, "gain": 120, "binning": 2},
                {"exposureSec": 10, "count": 1}
            ],
            "minAltitudeDeg": 35,
            "ditherEvery": 2
        }))
        .unwrap();
        let session = RigSessionConfig::default();
        let capture = capture_xml(&sequence, &session, "/images/a & b").unwrap();
        assert_eq!(capture.matches("<Job>").count(), 2);
        for field in [
            "<SequenceQueue version='2.6'>",
            "<Exposure>30.5</Exposure>",
            "<Filter>L &lt; 500</Filter>",
            "<Binning><X>2</X><Y>2</Y></Binning>",
            "<OneElement name='GAIN'>120</OneElement>",
            "<GuideDitherPerJob>2</GuideDitherPerJob>",
            "<FITSDirectory>/images/a &amp; b</FITSDirectory>",
            "<PlaceholderFormat>/job_0/Light</PlaceholderFormat>",
            "<PlaceholderFormat>/job_1/Light</PlaceholderFormat>",
        ] {
            assert!(capture.contains(field), "Missing {field}");
        }
        let schedule = scheduler_xml(&sequence, &session, "/ekos/a & b/capture.esq");
        for field in [
            "<J2000RA>2</J2000RA>",
            "<J2000DE>40</J2000DE>",
            "<PositionAngle>90</PositionAngle>",
            "<Name>M31 &amp; friends</Name>",
            "<Sequence>/ekos/a &amp; b/capture.esq</Sequence>",
            "<Constraint value='35'>MinimumAltitude</Constraint>",
            "<Constraint>EnforceTwilight</Constraint>",
            "<Step>Track</Step><Step>Focus</Step><Step>Align</Step><Step>Guide</Step>",
        ] {
            assert!(schedule.contains(field), "Missing {field}");
        }
    }
}
