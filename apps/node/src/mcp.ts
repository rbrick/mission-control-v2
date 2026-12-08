import { allocateExposures, planNight } from "@mission-control/core/planner";
import { Target } from "@mission-control/core/target";
import {
  ObservatoryCameraServerAction,
  ObservatoryEquipmentCommand,
} from "@mission-control/protocol/observatory";
import { ObservatorySequence } from "@mission-control/protocol/settings";
import { ObservatoryTargetKind, ObservatoryTargetSort } from "@mission-control/protocol/targets";
import * as Schema from "effect/Schema";

import type { RigService } from "./rigService.ts";

const decodeSequence = Schema.decodeUnknownSync(ObservatorySequence);
const decodeTarget = Schema.decodeUnknownSync(Target);
const decodeCameraAction = Schema.decodeUnknownSync(ObservatoryCameraServerAction);
const decodeEquipment = Schema.decodeUnknownSync(ObservatoryEquipmentCommand);
const isTargetKind = Schema.is(ObservatoryTargetKind);
const isTargetSort = Schema.is(ObservatoryTargetSort);
const decodePlanFilters = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      name: Schema.String.check(Schema.isMinLength(1)),
      exposureSec: Schema.Number.check(Schema.isGreaterThan(0)),
      weight: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
    }),
  ).check(Schema.isMinLength(1)),
);

const rigProperty = {
  type: "string",
  description: "Rig id from mc_observatory_status. Required when multiple rigs are configured.",
} as const;

export const NODE_MCP_TOOLS = [
  {
    name: "mc_observatory_discover",
    description:
      "Discover local NINA, ASCOM Alpaca, and INDI servers/installations and report setup warnings.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "mc_observatory_status",
    description:
      "Read a rig's status (NINA, ASCOM Alpaca, or INDI): connected devices, mount, camera, filter wheel, focuser, safety monitor, site, pier camera, and capabilities.",
    inputSchema: {
      type: "object",
      properties: { rig: rigProperty },
    },
  },
  {
    name: "mc_observatory_targets",
    description:
      "List catalog deep-sky targets visible tonight above minAltitudeDeg from the rig's site and FOV.",
    inputSchema: {
      type: "object",
      properties: {
        rig: rigProperty,
        query: { type: "string" },
        kinds: { type: "array", items: { type: "string" } },
        sort: { type: "string", enum: ["best", "altitude", "size", "time"] },
        minAltitudeDeg: { type: "number" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "mc_observatory_plan",
    description:
      "Plan a night on one target from the rig's site: resolve target coordinates, compute darkness and altitude window, Moon separation, and exposure counts.",
    inputSchema: {
      type: "object",
      required: ["target", "filters"],
      properties: {
        rig: rigProperty,
        target: { type: "string" },
        filters: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["name", "exposureSec"],
            properties: {
              name: { type: "string" },
              exposureSec: { type: "number" },
              weight: { type: "number" },
            },
          },
        },
        minAltitudeDeg: { type: "number" },
        from: { type: "string" },
        setupMinutes: { type: "number" },
        overheadSec: { type: "number" },
      },
    },
  },
  {
    name: "mc_observatory_sequence_read",
    description: "Read the currently loaded sequencer tree (supported providers such as NINA).",
    inputSchema: {
      type: "object",
      properties: { rig: rigProperty },
    },
  },
  {
    name: "mc_observatory_sequence_load",
    description: "Build or select a sequence (`saved` or `sequence`) and load it without starting.",
    inputSchema: {
      type: "object",
      properties: {
        saved: { type: "string" },
        sequence: { type: "object" },
        save: { type: "boolean" },
        rig: rigProperty,
      },
    },
  },
  {
    name: "mc_observatory_sequence_run",
    description:
      "Start or stop the loaded sequence. Start is refused if the safety monitor reports unsafe conditions.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["start", "stop"] },
        rig: rigProperty,
      },
    },
  },
  {
    name: "mc_observatory_mount",
    description: "Move the mount: home, park, unpark, stop slew, or slew to target.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["home", "park", "unpark", "stop", "slew"] },
        target: {
          type: "object",
          properties: {
            name: { type: "string" },
            raDeg: { type: "number" },
            decDeg: { type: "number" },
          },
        },
        center: { type: "boolean" },
        rig: rigProperty,
      },
    },
  },
  {
    name: "mc_observatory_equipment",
    description:
      "Execute a manual equipment command on mount, camera, filterWheel, focuser, flatPanel, guider, dome, or device connection.",
    inputSchema: {
      type: "object",
      required: ["target", "action"],
      properties: {
        rig: rigProperty,
        target: { type: "string" },
        action: { type: "string" },
      },
      additionalProperties: true,
    },
  },
  {
    name: "mc_observatory_camera_server",
    description: "Manage this node's pier camera server (status, download, devices, start, stop).",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["status", "start", "stop", "download", "devices"] },
      },
    },
  },
] as const;

async function resolveMcpRig(
  rig: RigService,
  rawRig: unknown,
  allowImplicitFirst = false,
): Promise<string | undefined> {
  const rigs = await rig.listRigs();
  const trimmed = typeof rawRig === "string" ? rawRig.trim() : "";
  if (trimmed !== "") return trimmed;
  if (rigs.length > 1 && !allowImplicitFirst) {
    throw new Error(
      `Multiple rigs are configured (${rigs.map((r) => `${r.id} (${r.name}, ${r.provider})`).join(", ")}). Pass \`rig\` to choose which one.`,
    );
  }
  return rigs[0]?.id;
}

async function callNodeTool(
  rig: RigService,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case "mc_observatory_discover": {
      return rig.discover();
    }
    case "mc_observatory_camera_server": {
      const action = decodeCameraAction(args["action"]);
      return rig.cameraServer(action);
    }
    case "mc_observatory_status": {
      const targetRig = await resolveMcpRig(rig, args["rig"], true);
      const status = await rig.driverStatus(targetRig);
      return {
        rigId: status.rigId,
        rigName: status.rigName,
        provider: status.provider,
        ...(status.rigs.length > 0 ? { rigs: status.rigs } : {}),
        driver: status.driver,
        ...(status.capabilities === undefined ? {} : { capabilities: status.capabilities }),
        devices: status.devices,
        pierCamera: {
          state: status.pierCamera.state,
          ...(status.pierCamera.detail === undefined ? {} : { detail: status.pierCamera.detail }),
        },
        ...(status.site === undefined ? {} : { site: status.site }),
        mount: status.mount,
        camera: {
          connected: status.camera.connected,
          name: status.camera.name,
          exposing: status.camera.exposing,
          ...(status.camera.temperatureC === undefined
            ? {}
            : { temperatureC: status.camera.temperatureC }),
        },
        filters: status.filters,
        ...(status.currentFilter === undefined ? {} : { currentFilter: status.currentFilter }),
        ...(status.focuser === undefined ? {} : { focuser: status.focuser }),
        ...(status.safe === undefined ? {} : { safe: status.safe }),
        savedSequences: status.savedSequences,
        ...(status.loadedSequence === undefined ? {} : { loadedSequence: status.loadedSequence }),
        ...(status.sequence?.running === true ? { runningPath: status.sequence.runningPath } : {}),
      };
    }
    case "mc_observatory_targets": {
      const targetRig = await resolveMcpRig(rig, args["rig"], true);
      const kinds = Array.isArray(args["kinds"])
        ? args["kinds"].filter((item): item is ObservatoryTargetKind => isTargetKind(item))
        : undefined;
      const sort = isTargetSort(args["sort"]) ? args["sort"] : undefined;
      return rig.targets(
        {
          query: typeof args["query"] === "string" ? args["query"] : undefined,
          kinds,
          sort,
          minAltitudeDeg:
            typeof args["minAltitudeDeg"] === "number" ? args["minAltitudeDeg"] : undefined,
          limit: typeof args["limit"] === "number" ? args["limit"] : undefined,
        },
        targetRig,
      );
    }
    case "mc_observatory_plan": {
      const targetName = typeof args["target"] === "string" ? args["target"].trim() : "";
      if (!targetName) throw new Error("`target` is required.");
      const filters = decodePlanFilters(args["filters"]);
      const fromRaw = typeof args["from"] === "string" ? args["from"] : undefined;
      const from = fromRaw === undefined ? new Date() : new Date(fromRaw);
      if (Number.isNaN(from.getTime())) {
        throw new Error(`\`from\` is not an ISO time: ${fromRaw}`);
      }
      const targetRig = await resolveMcpRig(rig, args["rig"]);
      const status = await rig.driverStatus(targetRig);
      if (status.site === undefined) {
        throw new Error("Connect the mount so its site coordinates are known, then plan again.");
      }
      const target = await rig.target(targetName);
      const minAltitudeDeg =
        typeof args["minAltitudeDeg"] === "number" ? args["minAltitudeDeg"] : 30;
      const setupMinutes = typeof args["setupMinutes"] === "number" ? args["setupMinutes"] : 15;
      const overheadSec = typeof args["overheadSec"] === "number" ? args["overheadSec"] : 8;
      const night = planNight({ site: status.site, target, from, minAltitudeDeg });
      const exposures = allocateExposures({
        windowMinutes: night.window?.minutes ?? 0,
        filters,
        setupMinutes,
        overheadSec,
      });
      return {
        target,
        site: status.site,
        ...(night.dark === undefined
          ? {}
          : { dark: { start: night.dark.start.toISOString(), end: night.dark.end.toISOString() } }),
        ...(night.window === undefined
          ? {}
          : {
              window: {
                start: night.window.start.toISOString(),
                end: night.window.end.toISOString(),
                minutes: Math.round(night.window.minutes),
                peakAltitudeDeg: Math.round(night.window.peakAltitudeDeg * 10) / 10,
              },
            }),
        moon: {
          illumination: Math.round(night.moon.illumination * 100) / 100,
          separationDeg: Math.round(night.moon.separationDeg),
        },
        exposures,
      };
    }
    case "mc_observatory_sequence_read": {
      const targetRig = await resolveMcpRig(rig, args["rig"]);
      return { sequence: await rig.readSequence(targetRig) };
    }
    case "mc_observatory_sequence_load": {
      const saved = typeof args["saved"] === "string" ? args["saved"] : undefined;
      const rawSequence = args["sequence"];
      if ((saved === undefined) === (rawSequence === undefined)) {
        throw new Error("Give exactly one of `saved` or `sequence`.");
      }
      const targetRig = await resolveMcpRig(rig, args["rig"]);
      if (saved !== undefined) {
        const result = await rig.sequenceCommand({ action: "load", name: saved }, targetRig);
        if (!result.ok) throw new Error(result.detail);
        return { loaded: saved };
      }
      const sequence = decodeSequence(rawSequence);
      const save = args["save"] !== false;
      const toLoad =
        targetRig !== undefined && sequence.rigId === undefined
          ? { ...sequence, rigId: targetRig }
          : sequence;
      const loaded = await rig.loadSequenceObject(toLoad, { rigId: targetRig, save });
      return { loaded: loaded.name };
    }
    case "mc_observatory_sequence_run": {
      const action = args["action"];
      if (action !== "start" && action !== "stop") {
        throw new Error("`action` must be 'start' or 'stop'.");
      }
      const targetRig = await resolveMcpRig(rig, args["rig"]);
      await rig.runSequenceDirect(action, targetRig);
      return { action };
    }
    case "mc_observatory_mount": {
      const action = args["action"];
      if (
        action !== "home" &&
        action !== "park" &&
        action !== "unpark" &&
        action !== "stop" &&
        action !== "slew"
      ) {
        throw new Error("`action` must be one of home, park, unpark, stop, slew.");
      }
      const targetRig = await resolveMcpRig(rig, args["rig"]);
      if (action !== "slew") {
        return { result: await rig.mountCommand({ action }, targetRig) };
      }
      const target = decodeTarget(args["target"]);
      const center = args["center"] === true;
      return { result: await rig.mountCommand({ action: "slew", target, center }, targetRig) };
    }
    case "mc_observatory_equipment": {
      const { rig: rawRig, ...rest } = args;
      const targetRig = await resolveMcpRig(rig, rawRig);
      const command = decodeEquipment(rest);
      const res = await rig.equipmentCommand(command, targetRig);
      if (!res.ok) throw new Error(res.detail);
      return res;
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function handleMcpRequest(
  rig: RigService,
  payload: unknown,
): Promise<{ readonly status: number; readonly body?: unknown }> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return {
      status: 400,
      body: {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      },
    };
  }
  const msg = payload as Record<string, unknown>;
  const method = msg["method"];
  const hasId = Object.hasOwn(msg, "id") && msg["id"] !== undefined;
  const id = msg["id"] ?? null;
  if (typeof method !== "string") {
    return {
      status: 400,
      body: { jsonrpc: "2.0", id, error: { code: -32600, message: "Missing method" } },
    };
  }
  if (!hasId || method.startsWith("notifications/")) {
    return { status: 202 };
  }
  switch (method) {
    case "initialize":
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "mission-control-node", version: "0.1.0" },
          },
        },
      };
    case "ping":
      return { status: 200, body: { jsonrpc: "2.0", id, result: {} } };
    case "tools/list":
      return {
        status: 200,
        body: { jsonrpc: "2.0", id, result: { tools: NODE_MCP_TOOLS } },
      };
    case "tools/call": {
      const params =
        typeof msg["params"] === "object" && msg["params"] !== null
          ? (msg["params"] as Record<string, unknown>)
          : {};
      const toolName = typeof params["name"] === "string" ? params["name"] : "";
      const toolArgs =
        typeof params["arguments"] === "object" && params["arguments"] !== null
          ? (params["arguments"] as Record<string, unknown>)
          : {};
      try {
        const result = await callNodeTool(rig, toolName, toolArgs);
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(result) }],
            },
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          status: 200,
          body: {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: JSON.stringify({ error: message }) }],
            },
          },
        };
      }
    }
    default:
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        },
      };
  }
}
