use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::drivers::{MountAction, SequenceRunAction};
use crate::planning::{NightQuery, PlanExposure};
use crate::service::{RigService, TargetsQueryParams};
use crate::types::{
    ObservatoryEquipmentCommand, ObservatorySequence, ObservatoryTargetKind, ObservatoryTargetSort,
    SequenceExposure, SequenceTarget, Target,
};

pub fn node_mcp_tools() -> Value {
    let rig_prop = json!({
        "type": "string",
        "description": "Rig id from mc_observatory_status. Required when multiple rigs are configured."
    });
    json!([
        {
            "name": "mc_observatory_discover",
            "description": "Discover local NINA, ASCOM Alpaca, and INDI servers/installations and report setup warnings.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "mc_observatory_config_get",
            "description": "Read the observatory node configuration (rigs, defaultRigId, pierCameraRtspUrl, cameraServer, saved sequences).",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "mc_observatory_session_update",
            "description": "Update a NINA rig's night session defaults (startPosition, endPosition, coolToC, warmAtEnd, disconnectAtEnd, waitForDark, waitForTarget, minAltitudeDeg, guide, ditherEvery, autofocus, center, exposureSec, filterRoles).",
            "inputSchema": {
                "type": "object",
                "required": ["session"],
                "properties": {
                    "rig": rig_prop,
                    "session": {
                        "type": "object",
                        "description": "Partial RigSessionConfig fields to update for this rig (startPosition, endPosition, coolToC, warmAtEnd, disconnectAtEnd, waitForDark, waitForTarget, minAltitudeDeg, guide, ditherEvery, autofocus, center, exposureSec, filterRoles)."
                    }
                }
            }
        },
        {
            "name": "mc_observatory_status",
            "description": "Read a rig's status (NINA, ASCOM Alpaca, or INDI): connected devices, mount, camera, filter wheel, focuser, safety monitor, site, pier camera, and capabilities.",
            "inputSchema": { "type": "object", "properties": { "rig": rig_prop } }
        },
        {
            "name": "mc_observatory_targets",
            "description": "List catalog deep-sky targets visible tonight above minAltitudeDeg from the rig's site and FOV. The result's `block` shows them in the app as cards with sky previews and Frame / Slew actions: put it in your reply verbatim when suggesting targets (keep limit small, e.g. 6).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rig": rig_prop,
                    "query": { "type": "string" },
                    "kinds": { "type": "array", "items": { "type": "string" } },
                    "sort": { "type": "string", "enum": ["best", "altitude", "size", "time"] },
                    "minAltitudeDeg": { "type": "number" },
                    "limit": { "type": "number" }
                }
            }
        },
        {
            "name": "mc_observatory_frame",
            "description": "Let the user frame a target: returns a block to put in your reply verbatim, which the app shows as the rig's field of view over sky imagery to drag and rotate. Offer it before loading a sequence when the user wants to set the framing, then end your turn; their reply gives the center and position angle to use. Coordinates are looked up from `target` when omitted.",
            "inputSchema": {
                "type": "object",
                "required": ["target"],
                "properties": {
                    "target": { "type": "string", "description": "The target's name." },
                    "raDeg": { "type": "number", "minimum": 0, "maximum": 360 },
                    "decDeg": { "type": "number", "minimum": -90, "maximum": 90 },
                    "positionAngleDeg": {
                        "type": "number",
                        "minimum": 0,
                        "maximum": 360,
                        "description": "A suggested starting angle. Default 0."
                    }
                }
            }
        },
        {
            "name": "mc_observatory_plan",
            "description": "Plan tonight at the rig's site. Without `target`: astronomical darkness (start, end, minutes), Moon, and the rig's filters with their roles, the camera sensor (mono/color) and suggested filter sets. With `target`: also when it's above the minimum altitude in darkness, and an exposure plan that fills that window. Pick a filter set by id from `suggestions` and a `strategy`: `even` gives every filter the same time; `lumWeighted` gives luminance as much as the colors combined (LRGB 3:1:1:1).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "rig": rig_prop,
                    "target": { "type": "string", "description": "Target name. Omit for darkness and filters only." },
                    "raDeg": { "type": "number", "minimum": 0, "maximum": 360 },
                    "decDeg": { "type": "number", "minimum": -90, "maximum": 90 },
                    "filterSet": { "type": "string", "description": "Suggestion id, e.g. lrgb, sho, hoo, dualband, osc. Defaults to the first suggestion." },
                    "strategy": { "type": "string", "enum": ["even", "lumWeighted"] },
                    "exposureSec": { "type": "number", "exclusiveMinimum": 0, "description": "Sub length; the rig's default when omitted." },
                    "minAltitudeDeg": { "type": "number", "minimum": 0, "maximum": 90 },
                    "from": { "type": "string", "description": "ISO time to plan from. Defaults to now." }
                }
            }
        },
        {
            "name": "mc_observatory_sequence_read",
            "description": "Read the currently loaded NINA sequencer tree or Ekos capture queue/scheduler jobs, plus all saved sequences for the rig.",
            "inputSchema": { "type": "object", "properties": { "rig": rig_prop } }
        },
        {
            "name": "mc_observatory_sequence_load",
            "description": "Load a sequence for one target without starting it: pass `saved` to load a saved sequence, or `target` to build one. Choose the target, framing and exposures. Ekos builds a capture queue and, in scheduler mode, a scheduler job. For NINA, the node builds the night from the rig's `session` settings and the equipment NINA has: connect, wait until safe, find home or park, flat panel light off, cover open, and disconnect, cool, wait for astronomical dark and for the target to rise, unpark, center, autofocus, guide, image with dithering, then stop guiding, reconnect, close, and disconnect the flat panel, park or home, warm, and optionally disconnect all equipment. With Sequencer Powerups installed, a roof closure stops guiding, parks, and resumes once safe. To change how nights run, update the rig's `session` with mc_observatory_session_update; don't vary it per target. Show the user the returned `outline`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "saved": { "type": "string", "description": "Name of a saved sequence to load." },
                    "target": { "type": "string", "description": "Target name. Coordinates are looked up when raDeg/decDeg are omitted." },
                    "raDeg": { "type": "number", "minimum": 0, "maximum": 360, "description": "Framing center from mc_observatory_frame, if the user framed it." },
                    "decDeg": { "type": "number", "minimum": -90, "maximum": 90 },
                    "positionAngleDeg": { "type": "number", "minimum": 0, "maximum": 360, "description": "Framing rotation from mc_observatory_frame." },
                    "exposures": {
                        "type": "array",
                        "description": "One row per filter, imaged in order. Omit to use the filter set. Omitted counts fill tonight's window using `strategy`.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "filter": { "type": "string" },
                                "exposureSec": { "type": "number", "exclusiveMinimum": 0 },
                                "count": { "type": "integer", "minimum": 1 },
                                "gain": { "type": "integer", "minimum": 0 },
                                "binning": { "type": "integer", "minimum": 1, "maximum": 4 }
                            }
                        }
                    },
                    "filterSet": { "type": "string", "description": "Suggestion id from mc_observatory_plan (lrgb, sho, hoo, dualband, osc, ...), used when `exposures` is omitted. Defaults to the first suggestion for the target." },
                    "strategy": { "type": "string", "enum": ["even", "lumWeighted"], "description": "How omitted counts split the night. Default even." },
                    "exposureSec": { "type": "number", "exclusiveMinimum": 0, "description": "Sub length for rows without one; the rig's default when omitted." },
                    "ditherEvery": { "type": "integer", "minimum": 0, "description": "Only when the user asks; overrides the rig's interval. 0 turns dithering off." },
                    "minAltitudeDeg": { "type": "number", "minimum": 0, "maximum": 90, "description": "Only when the user asks; overrides the rig's minimum altitude." },
                    "name": { "type": "string", "description": "Saved name. Defaults to the target name." },
                    "save": { "type": "boolean", "description": "Save to the rig's Sequences list so it can be reused or referred to later (default true)." },
                    "rig": rig_prop
                }
            }
        },
        {
            "name": "mc_observatory_sequence_run",
            "description": "Start or stop the loaded sequence. Start is refused if the safety monitor reports unsafe conditions.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["start", "stop"] },
                    "rig": rig_prop
                }
            }
        },
        {
            "name": "mc_observatory_mount",
            "description": "Move the mount: home, park, unpark, stop slew, or slew to target.",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["home", "park", "unpark", "stop", "slew"] },
                    "target": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string" },
                            "raDeg": { "type": "number" },
                            "decDeg": { "type": "number" }
                        }
                    },
                    "center": { "type": "boolean" },
                    "rig": rig_prop
                }
            }
        },
        {
            "name": "mc_observatory_equipment",
            "description": "Execute a manual equipment command on mount, camera, filterWheel, focuser, flatPanel, guider, dome, or device connection.",
            "inputSchema": {
                "type": "object",
                "required": ["target", "action"],
                "properties": {
                    "rig": rig_prop,
                    "target": { "type": "string" },
                    "action": { "type": "string" }
                },
                "additionalProperties": true
            }
        }
    ])
}

async fn resolve_mcp_rig(
    rig: &RigService,
    raw_rig: Option<&Value>,
    allow_implicit_first: bool,
) -> Result<Option<String>, String> {
    let rigs = rig.list_rigs().await;
    let trimmed = raw_rig
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(id) = trimmed {
        return Ok(Some(id.to_string()));
    }
    if rigs.len() > 1 && !allow_implicit_first {
        let list = rigs
            .iter()
            .map(|r| format!("{} ({}, {})", r.id, r.name, r.provider))
            .collect::<Vec<_>>()
            .join(", ");
        return Err(format!(
            "Multiple rigs are configured ({list}). Pass `rig` to choose which one."
        ));
    }
    Ok(rigs.first().map(|r| r.id.clone()))
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExposureArg {
    filter: Option<String>,
    exposure_sec: Option<f64>,
    count: Option<u32>,
    gain: Option<u32>,
    binning: Option<u32>,
}

/// Builds a sequence from typed tool arguments: target, framing and exposures. Exposures and
/// counts the user didn't give come from the same night plan as mc_observatory_plan.
async fn build_sequence(
    rig: &RigService,
    target_name: &str,
    args: &serde_json::Map<String, Value>,
    rig_id: Option<&str>,
) -> Result<ObservatorySequence, String> {
    let num = |key: &str| args.get(key).and_then(Value::as_f64);
    let rows: Vec<ExposureArg> = match args.get("exposures") {
        Some(raw) => serde_json::from_value(raw.clone()).map_err(|e| format!("`exposures`: {e}"))?,
        None => Vec::new(),
    };

    let (ra_deg, dec_deg, exposures) = if !rows.is_empty() && rows.iter().all(|r| r.count.is_some()) {
        let session = rig.rig_session(rig_id).await.map_err(|e| e.detail().to_string())?;
        let target = match (num("raDeg"), num("decDeg")) {
            (Some(ra_deg), Some(dec_deg)) => Target { name: target_name.to_string(), ra_deg, dec_deg },
            (None, None) => rig.target(target_name).await?,
            _ => return Err("Give both `raDeg` and `decDeg`, or neither.".into()),
        };
        let default_exposure = num("exposureSec").unwrap_or(f64::from(session.exposure_sec));
        let exposures = rows
            .into_iter()
            .map(|row| SequenceExposure {
                exposure_sec: row.exposure_sec.unwrap_or(default_exposure),
                filter: row.filter.map(|f| f.trim().to_string()).filter(|f| !f.is_empty()),
                count: row.count.unwrap_or(1),
                gain: row.gain,
                binning: row.binning,
            })
            .collect();
        (target.ra_deg, target.dec_deg, exposures)
    } else {
        let mut query: NightQuery =
            serde_json::from_value(Value::Object(args.clone())).map_err(|e| e.to_string())?;
        query.target = Some(target_name.to_string());
        query.exposures = (!rows.is_empty()).then(|| {
            rows.iter()
                .map(|r| PlanExposure { filter: r.filter.clone(), exposure_sec: r.exposure_sec, count: r.count })
                .collect()
        });
        let report = rig.night_plan(query, rig_id).await.map_err(|e| e.detail().to_string())?;
        let target = report.target.ok_or("The target couldn't be planned.")?;
        let plan = report.plan.ok_or_else(|| {
            format!(
                "{} Give a `count` for each exposure to load it anyway.",
                report.problem.unwrap_or_else(|| "There's no imaging window tonight.".into())
            )
        })?;
        let exposures = plan
            .exposures
            .into_iter()
            .enumerate()
            .map(|(i, planned)| SequenceExposure {
                filter: planned.filter,
                exposure_sec: planned.exposure_sec,
                count: planned.count,
                gain: rows.get(i).and_then(|r| r.gain),
                binning: rows.get(i).and_then(|r| r.binning),
            })
            .collect();
        (target.ra_deg, target.dec_deg, exposures)
    };

    let name = args
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(target_name)
        .to_string();
    Ok(ObservatorySequence {
        name,
        target: SequenceTarget {
            name: target_name.to_string(),
            ra_deg,
            dec_deg,
            position_angle_deg: num("positionAngleDeg"),
        },
        exposures,
        dither_every: args
            .get("ditherEvery")
            .and_then(Value::as_u64)
            .map(|n| u32::try_from(n).unwrap_or(u32::MAX)),
        min_altitude_deg: num("minAltitudeDeg"),
        rig_id: rig_id.map(str::to_string),
    })
}

async fn call_node_tool(
    rig: &RigService,
    name: &str,
    args: &serde_json::Map<String, Value>,
) -> Result<Value, String> {
    match name {
        "mc_observatory_discover" => {
            let report = rig.discover().await?;
            serde_json::to_value(report).map_err(|e| e.to_string())
        }
        "mc_observatory_config_get" => {
            let cfg = rig.get_config().await?;
            serde_json::to_value(json!({ "observatory": cfg.observatory })).map_err(|e| e.to_string())
        }
        "mc_observatory_session_update" => {
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), false).await?;
            let session_patch = args
                .get("session")
                .cloned()
                .ok_or_else(|| "`session` object is required.".to_string())?;
            let (rig_id, session) = rig
                .update_nina_session(target_rig.as_deref(), session_patch)
                .await?;
            Ok(json!({ "rigId": rig_id, "session": session }))
        }
        "mc_observatory_status" => {
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), true).await?;
            let st = rig
                .driver_status(target_rig.as_deref())
                .await
                .map_err(|e| e.detail().to_string())?;
            Ok(json!({
                "rigId": st.rig_id,
                "rigName": st.rig_name,
                "provider": st.provider,
                "rigs": if st.rigs.is_empty() { Value::Null } else { json!(st.rigs) },
                "driver": st.inner.driver,
                "capabilities": st.inner.capabilities,
                "devices": st.inner.devices,
                "pierCamera": {
                    "state": st.pier_camera.state,
                    "detail": st.pier_camera.detail,
                },
                "site": st.inner.site,
                "mount": {
                    "connected": st.inner.mount.connected,
                    "raDeg": st.inner.mount.ra_deg,
                    "decDeg": st.inner.mount.dec_deg,
                    "altitudeDeg": st.inner.mount.altitude_deg,
                    "azimuthDeg": st.inner.mount.azimuth_deg,
                    "parked": st.inner.mount.parked,
                    "tracking": st.inner.mount.tracking,
                    "slewing": st.inner.mount.slewing,
                },
                "camera": {
                    "connected": st.inner.camera.connected,
                    "name": st.inner.camera.name,
                    "exposing": st.inner.camera.exposing,
                    "temperatureC": st.inner.camera.temperature_c,
                },
                "filters": st.inner.filters,
                "currentFilter": st.inner.current_filter,
                "focuser": st.inner.focuser,
                "safe": st.inner.safe,
                "savedSequences": st.saved_sequences,
                "loadedSequence": st.loaded_sequence,
                "sequenceSteps": st.inner.sequence.as_ref().map(|s| s.steps.clone()),
                "runningPath": st.inner.sequence.filter(|s| s.running).map(|s| s.running_path),
            }))
        }
        "mc_observatory_targets" => {
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), true).await?;
            let kinds: Option<Vec<ObservatoryTargetKind>> = args
                .get("kinds")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|item| serde_json::from_value(item.clone()).ok())
                        .collect()
                });
            let sort: Option<ObservatoryTargetSort> = args
                .get("sort")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let res = rig
                .targets(
                    TargetsQueryParams {
                        query: args.get("query").and_then(|v| v.as_str()).map(str::to_string),
                        kinds,
                        sort,
                        min_altitude_deg: args.get("minAltitudeDeg").and_then(|v| v.as_f64()),
                        limit: args
                            .get("limit")
                            .and_then(|v| v.as_u64())
                            .map(|l| l as usize),
                    },
                    target_rig.as_deref(),
                )
                .await
                .map_err(|e| e.detail().to_string())?;
            let block_payload = json!({ "fov": res.fov, "targets": res.targets });
            let mut value = serde_json::to_value(res).map_err(|e| e.to_string())?;
            value["block"] = json!(format!("```mc-targets\n{block_payload}\n```"));
            Ok(value)
        }
        "mc_observatory_frame" => {
            let target_name = args
                .get("target")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "`target` is required.".to_string())?;
            let given = (
                args.get("raDeg").and_then(|v| v.as_f64()),
                args.get("decDeg").and_then(|v| v.as_f64()),
            );
            let (ra_deg, dec_deg) = match given {
                (Some(ra), Some(dec)) => (ra, dec),
                _ => {
                    let resolved = rig.target(target_name).await?;
                    (resolved.ra_deg, resolved.dec_deg)
                }
            };
            Target {
                name: target_name.to_string(),
                ra_deg,
                dec_deg,
            }
            .validate()?;
            let position_angle_deg = args
                .get("positionAngleDeg")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            let payload = json!({
                "target": target_name,
                "raDeg": ra_deg,
                "decDeg": dec_deg,
                "positionAngleDeg": position_angle_deg,
            });
            Ok(json!({ "block": format!("```mc-frame\n{payload}\n```") }))
        }
        "mc_observatory_plan" => {
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), false).await?;
            let query: NightQuery =
                serde_json::from_value(Value::Object(args.clone())).map_err(|e| e.to_string())?;
            let report = rig
                .night_plan(query, target_rig.as_deref())
                .await
                .map_err(|e| e.detail().to_string())?;
            serde_json::to_value(report).map_err(|e| e.to_string())
        }
        "mc_observatory_sequence_read" => {
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), false).await?;
            let cfg = rig.get_config().await?;
            let saved_sequences: Vec<_> = cfg
                .observatory
                .sequences
                .into_iter()
                .filter(|s| {
                    s.rig_id.is_none()
                        || target_rig.is_none()
                        || s.rig_id.as_deref() == target_rig.as_deref()
                })
                .collect();
            match rig.read_sequence(target_rig.as_deref()).await {
                Ok(seq) => Ok(json!({ "sequence": seq, "savedSequences": saved_sequences })),
                Err(err) => Ok(json!({
                    "sequence": Value::Null,
                    "sequencerError": err.detail(),
                    "savedSequences": saved_sequences,
                })),
            }
        }
        "mc_observatory_sequence_load" => {
            let saved = args
                .get("saved")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let target = args
                .get("target")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            if saved.is_some() == target.is_some() {
                return Err("Give exactly one of `saved` or `target`.".into());
            }
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), false).await?;
            let (seq, save) = match (saved, target) {
                (Some(name), _) => {
                    let cfg = rig.get_config().await?;
                    let matching_rig = |s: &ObservatorySequence| {
                        s.rig_id.is_none()
                            || target_rig.is_none()
                            || s.rig_id.as_deref() == target_rig.as_deref()
                    };
                    let seq = cfg
                        .observatory
                        .sequences
                        .iter()
                        .find(|s| matching_rig(s) && s.name == name)
                        .or_else(|| {
                            cfg.observatory
                                .sequences
                                .iter()
                                .find(|s| matching_rig(s) && s.name.eq_ignore_ascii_case(name))
                        })
                        .or_else(|| {
                            cfg.observatory
                                .sequences
                                .iter()
                                .find(|s| s.name.eq_ignore_ascii_case(name))
                        })
                        .cloned()
                        .ok_or_else(|| {
                            let names: Vec<&str> = cfg
                                .observatory
                                .sequences
                                .iter()
                                .filter(|s| matching_rig(s))
                                .map(|s| s.name.as_str())
                                .collect();
                            if names.is_empty() {
                                format!("No saved sequence is named \"{name}\". There are no saved sequences yet.")
                            } else {
                                format!(
                                    "No saved sequence is named \"{name}\". Saved sequences: {}.",
                                    names.join(", ")
                                )
                            }
                        })?;
                    (seq, false)
                }
                (None, Some(target)) => {
                    let seq = build_sequence(rig, target, args, target_rig.as_deref()).await?;
                    (seq, args.get("save").and_then(|v| v.as_bool()) != Some(false))
                }
                (None, None) => unreachable!(),
            };
            let (loaded, outline) = rig
                .load_sequence_object(seq, target_rig.as_deref(), save)
                .await
                .map_err(|e| e.detail().to_string())?;
            Ok(json!({ "loaded": loaded.name, "saved": save, "sequence": loaded, "outline": outline }))
        }
        "mc_observatory_sequence_run" => {
            let action = match args.get("action").and_then(|v| v.as_str()) {
                Some("start") => SequenceRunAction::Start,
                Some("stop") => SequenceRunAction::Stop,
                _ => return Err("`action` must be 'start' or 'stop'.".into()),
            };
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), false).await?;
            rig.run_sequence_direct(action, target_rig.as_deref())
                .await
                .map_err(|e| e.detail().to_string())?;
            Ok(json!({
                "action": if action == SequenceRunAction::Start { "start" } else { "stop" }
            }))
        }
        "mc_observatory_mount" => {
            let action_str = args
                .get("action")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "`action` must be one of home, park, unpark, stop, slew.".to_string())?;
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), false).await?;
            let action = match action_str {
                "home" => MountAction::Home,
                "park" => MountAction::Park,
                "unpark" => MountAction::Unpark,
                "stop" => MountAction::Stop,
                "slew" => {
                    let target_val = args
                        .get("target")
                        .cloned()
                        .ok_or_else(|| "`target` is required for slew.".to_string())?;
                    let target: Target =
                        serde_json::from_value(target_val).map_err(|e| e.to_string())?;
                    target.validate()?;
                    let center = args.get("center").and_then(|v| v.as_bool()) == Some(true);
                    MountAction::Slew { target, center }
                }
                _ => {
                    return Err(
                        "`action` must be one of home, park, unpark, stop, slew.".to_string()
                    )
                }
            };
            let res = rig
                .mount_command(action, target_rig.as_deref())
                .await
                .map_err(|e| e.detail().to_string())?;
            Ok(json!({ "result": res }))
        }
        "mc_observatory_equipment" => {
            let mut rest = args.clone();
            let raw_rig = rest.remove("rig");
            let target_rig = resolve_mcp_rig(rig, raw_rig.as_ref(), false).await?;
            let command: ObservatoryEquipmentCommand =
                serde_json::from_value(Value::Object(rest)).map_err(|e| e.to_string())?;
            match rig.equipment_command(command, target_rig.as_deref()).await {
                Ok(Some(message)) => Ok(json!({ "ok": true, "message": message })),
                Ok(None) => Ok(json!({ "ok": true })),
                Err(detail) => Err(detail),
            }
        }
        _ => Err(format!("Unknown tool: {name}")),
    }
}

pub async fn handle_mcp_request(
    rig: &RigService,
    payload: Value,
) -> (StatusCode, Option<Value>) {
    let Some(msg) = payload.as_object() else {
        return (
            StatusCode::BAD_REQUEST,
            Some(json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": { "code": -32600, "message": "Invalid JSON-RPC request" }
            })),
        );
    };
    let id = msg.get("id").cloned().unwrap_or(Value::Null);
    let has_id = msg.contains_key("id") && !msg["id"].is_null();
    let Some(method) = msg.get("method").and_then(|v| v.as_str()) else {
        return (
            StatusCode::BAD_REQUEST,
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32600, "message": "Missing method" }
            })),
        );
    };
    if !has_id || method.starts_with("notifications/") {
        return (StatusCode::ACCEPTED, None);
    }

    match method {
        "initialize" => (
            StatusCode::OK,
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "discovery-node", "version": env!("CARGO_PKG_VERSION") }
                }
            })),
        ),
        "ping" => (
            StatusCode::OK,
            Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })),
        ),
        "tools/list" => (
            StatusCode::OK,
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "tools": node_mcp_tools() }
            })),
        ),
        "tools/call" => {
            let params = msg.get("params").and_then(|v| v.as_object());
            let tool_name = params
                .and_then(|p| p.get("name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let empty_map = serde_json::Map::new();
            let tool_args = params
                .and_then(|p| p.get("arguments"))
                .and_then(|v| v.as_object())
                .unwrap_or(&empty_map);
            match call_node_tool(rig, tool_name, tool_args).await {
                Ok(result) => (
                    StatusCode::OK,
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": serde_json::to_string(&result).unwrap_or_default() }]
                        }
                    })),
                ),
                Err(message) => (
                    StatusCode::OK,
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "isError": true,
                            "content": [{ "type": "text", "text": serde_json::to_string(&json!({ "error": message })).unwrap_or_default() }]
                        }
                    })),
                ),
            }
        }
        _ => (
            StatusCode::OK,
            Some(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            })),
        ),
    }
}
