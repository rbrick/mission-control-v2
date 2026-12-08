use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use serde_json::{json, Value};

use crate::astronomy::{allocate_exposures, plan_night, FilterRequest};
use crate::drivers::{MountAction, SequenceRunAction};
use crate::service::{RigService, TargetsQueryParams};
use crate::types::{
    ObservatoryCameraServerAction, ObservatoryEquipmentCommand, ObservatorySequence,
    ObservatorySequenceCommand, ObservatoryTargetKind, ObservatoryTargetSort, Target,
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
            "name": "mc_observatory_auto_setup",
            "description": "Scan for local NINA, ASCOM Alpaca, and INDI installations/servers and automatically add missing rigs.",
            "inputSchema": {
                "type": "object",
                "properties": { "replace": { "type": "boolean" } }
            }
        },
        {
            "name": "mc_observatory_config_get",
            "description": "Read the observatory node configuration (rigs, defaultRigId, pierCameraRtspUrl, cameraServer, saved sequences).",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "mc_observatory_config_patch",
            "description": "Patch the observatory node configuration (add/update rigs, set defaultRigId, update pierCameraRtspUrl, cameraServer, or sequences).",
            "inputSchema": {
                "type": "object",
                "required": ["patch"],
                "properties": {
                    "patch": { "type": "object" }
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
            "description": "Plan a night on one target from the rig's site: resolve target coordinates, compute darkness and altitude window, Moon separation, and exposure counts.",
            "inputSchema": {
                "type": "object",
                "required": ["target", "filters"],
                "properties": {
                    "rig": rig_prop,
                    "target": { "type": "string" },
                    "filters": {
                        "type": "array",
                        "minItems": 1,
                        "items": {
                            "type": "object",
                            "required": ["name", "exposureSec"],
                            "properties": {
                                "name": { "type": "string" },
                                "exposureSec": { "type": "number" },
                                "weight": { "type": "number" }
                            }
                        }
                    },
                    "minAltitudeDeg": { "type": "number" },
                    "from": { "type": "string" },
                    "setupMinutes": { "type": "number" },
                    "overheadSec": { "type": "number" }
                }
            }
        },
        {
            "name": "mc_observatory_sequence_read",
            "description": "Read the currently loaded sequencer tree (supported providers such as NINA).",
            "inputSchema": { "type": "object", "properties": { "rig": rig_prop } }
        },
        {
            "name": "mc_observatory_sequence_load",
            "description": "Build or select a sequence (`saved` or `sequence`) and load it without starting. On NINA with Sequencer Powerups installed, built sequences always get a When Becomes Unsafe trigger (`onUnsafe` steps, default stop guiding + home) ending in Once Safe, which undoes those steps, re-centers and resumes imaging after a roof closure.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "saved": { "type": "string" },
                    "sequence": { "type": "object" },
                    "save": { "type": "boolean" },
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
        },
        {
            "name": "mc_observatory_camera_server",
            "description": "Manage this node's pier camera server (status, download, devices, start, stop).",
            "inputSchema": {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "enum": ["status", "start", "stop", "download", "devices"] }
                }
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
        "mc_observatory_auto_setup" => {
            let replace = args.get("replace").and_then(|v| v.as_bool()) == Some(true);
            let res = rig.auto_setup(replace).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "mc_observatory_config_get" => {
            let cfg = rig.get_config().await?;
            serde_json::to_value(json!({ "observatory": cfg.observatory })).map_err(|e| e.to_string())
        }
        "mc_observatory_config_patch" => {
            let patch = args
                .get("patch")
                .cloned()
                .ok_or_else(|| "`patch` object is required.".to_string())?;
            let updated = rig.patch_observatory(patch).await?;
            serde_json::to_value(json!({ "observatory": updated })).map_err(|e| e.to_string())
        }
        "mc_observatory_camera_server" => {
            let raw_action = args
                .get("action")
                .cloned()
                .ok_or_else(|| "`action` is required.".to_string())?;
            let action: ObservatoryCameraServerAction =
                serde_json::from_value(raw_action).map_err(|e| e.to_string())?;
            let status = rig.camera_server(action).await?;
            serde_json::to_value(status).map_err(|e| e.to_string())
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
            let target_name = args
                .get("target")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "`target` is required.".to_string())?;
            let raw_filters = args
                .get("filters")
                .cloned()
                .ok_or_else(|| "`filters` is required.".to_string())?;
            let filters: Vec<FilterRequest> =
                serde_json::from_value(raw_filters).map_err(|e| e.to_string())?;
            if filters.is_empty()
                || filters
                    .iter()
                    .any(|f| f.name.trim().is_empty() || !f.exposure_sec.is_finite() || f.exposure_sec <= 0.0)
            {
                return Err("`filters` must contain non-empty items with exposureSec > 0.".into());
            }
            let from = match args.get("from").and_then(|v| v.as_str()) {
                Some(raw) => DateTime::parse_from_rfc3339(raw)
                    .map(|dt| dt.with_timezone(&Utc))
                    .map_err(|_| format!("`from` is not an ISO time: {raw}"))?,
                None => Utc::now(),
            };
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), false).await?;
            let status = rig
                .driver_status(target_rig.as_deref())
                .await
                .map_err(|e| e.detail().to_string())?;
            let site = status.inner.site.ok_or_else(|| {
                "Connect the mount so its site coordinates are known, then plan again.".to_string()
            })?;
            let target = rig.target(target_name).await?;
            let min_alt = args
                .get("minAltitudeDeg")
                .and_then(|v| v.as_f64())
                .unwrap_or(30.0);
            let setup_minutes = args
                .get("setupMinutes")
                .and_then(|v| v.as_f64())
                .unwrap_or(15.0);
            let overhead_sec = args
                .get("overheadSec")
                .and_then(|v| v.as_f64())
                .unwrap_or(8.0);
            let night = plan_night(&site, &target, from, min_alt);
            let exposures = allocate_exposures(
                night.window.as_ref().map(|w| w.minutes).unwrap_or(0.0),
                &filters,
                setup_minutes,
                overhead_sec,
            );
            Ok(json!({
                "target": target,
                "site": site,
                "dark": night.dark.map(|(s, e)| json!({
                    "start": s.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    "end": e.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                })),
                "window": night.window.map(|w| json!({
                    "start": w.start.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    "end": w.end.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                    "minutes": w.minutes.round(),
                    "peakAltitudeDeg": (w.peak_altitude_deg * 10.0).round() / 10.0,
                })),
                "moon": {
                    "illumination": (night.moon_illumination * 100.0).round() / 100.0,
                    "separationDeg": night.moon_separation_deg.round(),
                },
                "exposures": exposures,
            }))
        }
        "mc_observatory_sequence_read" => {
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), false).await?;
            let seq = rig
                .read_sequence(target_rig.as_deref())
                .await
                .map_err(|e| e.detail().to_string())?;
            Ok(json!({ "sequence": seq }))
        }
        "mc_observatory_sequence_load" => {
            let saved = args.get("saved").and_then(|v| v.as_str());
            let raw_seq = args.get("sequence");
            if saved.is_some() == raw_seq.is_some() {
                return Err("Give exactly one of `saved` or `sequence`.".into());
            }
            let target_rig = resolve_mcp_rig(rig, args.get("rig"), false).await?;
            if let Some(name) = saved {
                rig.sequence_command(
                    ObservatorySequenceCommand::Load {
                        name: name.to_string(),
                    },
                    target_rig.as_deref(),
                )
                .await?;
                return Ok(json!({ "loaded": name }));
            }
            let mut seq: ObservatorySequence =
                serde_json::from_value(raw_seq.unwrap().clone()).map_err(|e| e.to_string())?;
            if seq.rig_id.is_none() {
                seq.rig_id = target_rig.clone();
            }
            let save = args.get("save").and_then(|v| v.as_bool()) != Some(false);
            let loaded = rig
                .load_sequence_object(seq, target_rig.as_deref(), save)
                .await
                .map_err(|e| e.detail().to_string())?;
            Ok(json!({ "loaded": loaded.name }))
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
                    "serverInfo": { "name": "mission-control-node", "version": env!("CARGO_PKG_VERSION") }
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
