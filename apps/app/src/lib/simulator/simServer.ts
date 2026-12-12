/**
 * Simulate mode: a stand-in for the Discovery server with one simulated rig PC, all inside
 * the app. Nothing leaves the device; the rig's state lasts until the app reloads.
 */
import {
  DiscoveryClientError,
  type DiscoveryClient,
  type PairedNode,
  type ServerClient,
} from "@discovery/protocol/client";
import type { ObservatoryRigSummary } from "@discovery/protocol/observatory";
import {
  DEFAULT_OBSERVATORY_SETTINGS,
  type ObservatorySequence,
  type ObservatorySettings,
  type SessionOutline,
} from "@discovery/protocol/settings";

import { SimRig } from "./simRig";

/** The saved connection that means "simulate mode" instead of a real server. */
export const SIMULATOR_URL = "simulator://local";
export const SIMULATOR_TOKEN = "simulator";
const NODE_ID = "simulated-rig-pc";
/** A little delay so the app feels the way it does over a real network. */
const LATENCY_MS = 120;

export function isSimulatorConnection(connection: { readonly baseUrl: string } | null | undefined): boolean {
  return connection?.baseUrl === SIMULATOR_URL;
}

function unavailable(what: string): never {
  throw new DiscoveryClientError(501, "simulator", `${what} isn't available in simulate mode.`);
}

const wait = () => new Promise<void>((resolve) => setTimeout(resolve, LATENCY_MS));

class SimulatedNode {
  private config: ObservatorySettings = {
    ...DEFAULT_OBSERVATORY_SETTINGS,
    rigs: [{ id: "simulator", name: "Simulated Rig", provider: "simulator", failPercent: 0 }],
    defaultRigId: "simulator",
    autoUpdate: false,
  };
  private readonly sims = new Map<string, SimRig>();

  rigSummaries(): ObservatoryRigSummary[] {
    return this.config.rigs.map((rig) => ({ id: rig.id, name: rig.name, provider: rig.provider }));
  }

  /** The rig a request is for, and its simulator, created on first use. */
  private rig(rigId: string | undefined) {
    const rig = this.config.rigs.find((r) => r.id === (rigId ?? this.config.defaultRigId)) ?? this.config.rigs[0];
    if (!rig) throw new DiscoveryClientError(404, "no_rig", "This simulated rig PC has no rigs.");
    let sim = this.sims.get(rig.id);
    if (!sim) {
      sim = new SimRig();
      this.sims.set(rig.id, sim);
    }
    sim.failRate = rig.provider === "simulator" ? rig.failPercent / 100 : 0;
    return { rig, sim };
  }

  client(): DiscoveryClient {
    return {
      baseUrl: SIMULATOR_URL,
      health: async () => {
        await wait();
        return { ok: true, version: "simulated", rigs: this.rigSummaries() };
      },
      status: async (rigId) => {
        await wait();
        const { rig, sim } = this.rig(rigId);
        return { ...sim.status(rig), rigs: this.rigSummaries() };
      },
      guiding: async (rigId) => {
        await wait();
        const guiding = this.rig(rigId).sim.guiding();
        return guiding ? { guiding } : {};
      },
      image: async () => {
        await wait();
        return { status: "failed", detail: "The simulator doesn't make images yet." };
      },
      targets: async () => unavailable("Target search"),
      nightPlan: async () => unavailable("Night planning"),
      resolveTarget: async () => unavailable("Target lookup"),
      profiles: async () => ({ profiles: [] }),
      detectNina: async () => ({ paths: [] }),
      discover: async () => unavailable("Discovery"),
      autoSetup: async () => unavailable("Auto setup"),
      readSequence: async (rigId) => {
        await wait();
        return { sequence: { running: this.rig(rigId).sim.status(this.rig(rigId).rig).sequence?.running ?? false } };
      },
      sequenceCommand: async (command, rigId) => {
        await wait();
        const { sim } = this.rig(rigId);
        switch (command.action) {
          case "start":
          case "stop": {
            const result = sim.runSequence(command.action);
            return result.ok ? { ok: true } : result;
          }
          case "load": {
            const saved = this.config.sequences.find((s) => s.name === command.name);
            if (!saved) return { ok: false, detail: `No saved sequence is named "${command.name}".` };
            sim.loadSequence(saved.target.name);
            return { ok: true };
          }
          case "launch":
            return { ok: true };
        }
      },
      loadSequence: async (sequence, options) => {
        await wait();
        this.rig(options?.rigId).sim.loadSequence(sequence.target.name);
        if (options?.save ?? true) {
          this.config = {
            ...this.config,
            sequences: [...this.config.sequences.filter((s) => s.name !== sequence.name), sequence],
          };
        }
        return { loaded: sequence.name, outline: outlineFor(sequence) };
      },
      mountCommand: async (payload, rigId) => {
        await wait();
        const { sim } = this.rig(rigId);
        const result = sim.mount(payload.action === "slew" ? payload.target : payload.action);
        if (!result.ok) throw new DiscoveryClientError(409, "refused", result.detail);
        return { result: result.message ?? "" };
      },
      equipmentCommand: async (command, rigId) => {
        await wait();
        return this.rig(rigId).sim.equipment(command);
      },
      cameraServer: async () => ({ running: false, installed: false, detail: "No pier camera in simulate mode." }),
      getConfig: async () => {
        await wait();
        return { observatory: this.config };
      },
      patchConfig: async (patch) => {
        await wait();
        const { defaultRigId, ...rest } = patch;
        const next: ObservatorySettings = { ...this.config, ...rest };
        if (defaultRigId === null) {
          const { defaultRigId: _, ...withoutDefault } = next;
          this.config = withoutDefault;
        } else {
          this.config = defaultRigId === undefined ? next : { ...next, defaultRigId };
        }
        return { observatory: this.config };
      },
      issueCameraStreamTicket: async () => unavailable("The pier camera"),
      createCameraStreamUrl: async () => unavailable("The pier camera"),
    };
  }
}

function outlineFor(sequence: ObservatorySequence): SessionOutline {
  return {
    startup: [
      "Connect all equipment",
      "Unpark the mount",
      "Open the flat panel cover",
      "Disconnect the flat panel",
      "Cool the camera",
    ],
    target: [
      `Slew to ${sequence.target.name} and center`,
      "Start guiding",
      ...sequence.exposures.map((e) => `${e.count} × ${e.exposureSec}s${e.filter ? ` ${e.filter}` : ""}`),
    ],
    onUnsafe: ["Stop guiding", "Close the flat panel cover", "Park the mount"],
    teardown: [
      "Stop guiding",
      "Connect the flat panel",
      "Close the flat panel cover",
      "Disconnect the flat panel",
      "Warm the camera",
      "Park the mount",
      "Disconnect all equipment",
    ],
  };
}

let shared: { server: ServerClient; node: SimulatedNode } | null = null;

/** One simulated server per app session, so the rig keeps its state across screens. */
export function simulatedServerClient(): ServerClient {
  if (shared) return shared.server;
  const node = new SimulatedNode();
  const client = node.client();
  const paired = (): PairedNode => ({
    id: NODE_ID,
    url: SIMULATOR_URL,
    reachable: true,
    version: "simulated",
    rigs: node.rigSummaries(),
  });
  const server: ServerClient = {
    baseUrl: SIMULATOR_URL,
    health: async () => ({ ok: true, version: "simulated", role: "server" }),
    listNodes: async () => {
      await wait();
      return { nodes: [paired()] };
    },
    pairNode: async () => unavailable("Pairing a rig PC"),
    forgetNode: async () => unavailable("Removing the simulated rig PC"),
    rig: () => client,
    listAgentProviders: async () => ({ providers: [] }),
    listAgentModels: async () => ({ models: [] }),
    startAgentLogin: async () => unavailable("Agents"),
    getAgentLogin: async () => unavailable("Agents"),
    cancelAgentLogin: async () => unavailable("Agents"),
    logoutAgent: async () => ({ ok: false, detail: "Agents aren't available in simulate mode." }),
    promptAgent: async () => unavailable("Agents"),
    streamAgentPrompt: async () => unavailable("Agents"),
  };
  shared = { server, node };
  return server;
}
