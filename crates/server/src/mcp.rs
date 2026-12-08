//! MCP for agents: every node's rig tools, addressed fleet-wide as `nodeId/rigId`, plus a tool
//! that lists the whole fleet. Calls are relayed to the node that owns the rig.

use axum::http::StatusCode;
use mission_control_node::mcp::node_mcp_tools;
use serde_json::{json, Map, Value};

use crate::fleet::Fleet;

const FLEET_TOOL: &str = "mc_fleet_rigs";

fn rig_property() -> Value {
    json!({
        "type": "string",
        "description": "Which rig, as `nodeId/rigId` from mc_fleet_rigs. Defaults to the rig the user has open."
    })
}

/// Node tools with a fleet-wide `rig` argument, plus the fleet listing.
pub fn fleet_mcp_tools() -> Value {
    let mut tools = vec![json!({
        "name": FLEET_TOOL,
        "description": "List every rig on every paired rig PC, with whether its PC is reachable. Use the `rig` values it returns to address other tools.",
        "inputSchema": { "type": "object", "properties": {} }
    })];
    if let Value::Array(node_tools) = node_mcp_tools() {
        for mut tool in node_tools {
            if let Some(props) = tool
                .pointer_mut("/inputSchema/properties")
                .and_then(Value::as_object_mut)
            {
                props.insert("rig".into(), rig_property());
            }
            tools.push(tool);
        }
    }
    Value::Array(tools)
}

fn tool_text(id: &Value, payload: Value, is_error: bool) -> Value {
    let mut result = json!({
        "content": [{ "type": "text", "text": serde_json::to_string(&payload).unwrap_or_default() }]
    });
    if is_error {
        result["isError"] = Value::Bool(true);
    }
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

/// Splits a rig reference into the node to ask and the rig id that node knows it by.
async fn resolve(fleet: &Fleet, reference: Option<&str>) -> Result<(String, Option<String>), String> {
    let nodes = fleet.nodes().await;
    let Some(reference) = reference.map(str::trim).filter(|r| !r.is_empty()) else {
        return match nodes.as_slice() {
            [only] => Ok((only.id.clone(), None)),
            [] => Err("No rig PCs are paired yet. Ask the user to pair one under Rigs -> Pair rig PC.".into()),
            _ => Err("Several rig PCs are paired; pass `rig` (see mc_fleet_rigs).".into()),
        };
    };
    if let Some((node, rig)) = reference.split_once('/') {
        if nodes.iter().any(|n| n.id == node) {
            return Ok((node.to_string(), Some(rig.to_string()).filter(|r| !r.is_empty())));
        }
        return Err(format!("No paired rig PC has id {node}; see mc_fleet_rigs."));
    }
    if nodes.iter().any(|n| n.id == reference) {
        return Ok((reference.to_string(), None));
    }
    // A bare rig id is fine while only one node has it.
    let owners: Vec<String> = fleet
        .list()
        .await
        .into_iter()
        .filter(|n| n.rigs.iter().any(|r| r.id == reference))
        .map(|n| n.id)
        .collect();
    match owners.as_slice() {
        [node] => Ok((node.clone(), Some(reference.to_string()))),
        [] => Err(format!("No rig called {reference}; see mc_fleet_rigs.")),
        _ => Err(format!("Several rig PCs have a rig called {reference}; pass it as nodeId/{reference}.")),
    }
}

async fn fleet_rigs(fleet: &Fleet) -> Value {
    let rigs: Vec<Value> = fleet
        .list()
        .await
        .into_iter()
        .flat_map(|node| {
            let base = json!({ "node": node.id, "nodeUrl": node.url, "reachable": node.reachable, "error": node.error });
            if node.rigs.is_empty() {
                return vec![json!({ "rig": node.id, "name": null, "node": base })];
            }
            node.rigs
                .into_iter()
                .map(|rig| json!({ "rig": format!("{}/{}", node.id, rig.id), "name": rig.name, "provider": rig.provider, "node": base.clone() }))
                .collect()
        })
        .collect();
    json!({ "rigs": rigs })
}

async fn relay(fleet: &Fleet, id: &Value, name: &str, mut args: Map<String, Value>, default_rig: Option<&str>) -> Value {
    let reference = args
        .remove("rig")
        .and_then(|v| v.as_str().map(str::to_string));
    let (node_id, rig) = match resolve(fleet, reference.as_deref().or(default_rig)).await {
        Ok(found) => found,
        Err(message) => return tool_text(id, json!({ "error": message }), true),
    };
    if let Some(rig) = rig {
        args.insert("rig".into(), Value::String(rig));
    }
    let Some(node) = fleet.node(&node_id).await else {
        return tool_text(id, json!({ "error": "That rig PC was just forgotten." }), true);
    };
    let request = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": { "name": name, "arguments": args }
    });
    let res = fleet
        .http()
        .post(format!("{}/mcp", node.url))
        .bearer_auth(&node.token)
        .json(&request)
        .send()
        .await;
    match res {
        Ok(res) if res.status().is_success() => match res.json::<Value>().await {
            Ok(body) => body,
            Err(err) => tool_text(id, json!({ "error": format!("The rig PC sent an unreadable reply: {err}") }), true),
        },
        Ok(res) => tool_text(id, json!({ "error": format!("The rig PC answered HTTP {}.", res.status()) }), true),
        Err(err) => tool_text(id, json!({ "error": format!("The rig PC at {} did not answer: {err}", node.url) }), true),
    }
}

/// `default_rig` is the rig the user had open when the agent was asked (`nodeId/rigId`).
pub async fn handle_fleet_mcp(fleet: &Fleet, payload: Value, default_rig: Option<&str>) -> (StatusCode, Option<Value>) {
    let Some(msg) = payload.as_object() else {
        return (
            StatusCode::BAD_REQUEST,
            Some(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32600, "message": "Invalid JSON-RPC request" } })),
        );
    };
    let id = msg.get("id").cloned().unwrap_or(Value::Null);
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    if id.is_null() || method.starts_with("notifications/") {
        return (StatusCode::ACCEPTED, None);
    }
    let body = match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2025-03-26",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "mission-control-server", "version": env!("CARGO_PKG_VERSION") }
            }
        }),
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": fleet_mcp_tools() } }),
        "tools/call" => {
            let params = msg.get("params").and_then(Value::as_object);
            let name = params.and_then(|p| p.get("name")).and_then(Value::as_str).unwrap_or("");
            let args = params
                .and_then(|p| p.get("arguments"))
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            if name == FLEET_TOOL {
                tool_text(&id, fleet_rigs(fleet).await, false)
            } else {
                relay(fleet, &id, name, args, default_rig).await
            }
        }
        _ => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": format!("Method not found: {method}") } }),
    };
    (StatusCode::OK, Some(body))
}
