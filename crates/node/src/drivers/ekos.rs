use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tokio::{process::Command, sync::Mutex};

use super::{DriverError, DriverSequenceActivity, SequenceRunAction};
use crate::{
    session::SessionOutline,
    types::{ObservatorySequence, RigSessionConfig},
};

const SERVICE: &str = "org.kde.kstars";
const CAPTURE: &str = "Capture";
const SCHEDULER: &str = "Scheduler";

pub struct Ekos {
    module: &'static str,
    data_dir: PathBuf,
    image_dir: String,
    operation: Mutex<()>,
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
        Ok(DriverSequenceActivity {
            running,
            running_path,
            loaded_targets: targets,
            steps: Vec::new(),
        })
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
