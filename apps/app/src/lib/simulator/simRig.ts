/**
 * A pretend rig for simulate mode: the same behaviour as the node's simulator
 * (crates/node/src/drivers/sim.rs), running inside the app. Devices change over time like
 * real ones: parking takes seconds, the camera cools gradually, the filter wheel and
 * focuser take a moment, the guider calibrates before it guides.
 *
 * Time comes from `now()` so tests can step it.
 */
import type {
  MountMoveDirection,
  ObservatoryDeviceKind,
  ObservatoryEquipmentCommand,
  ObservatoryGuiding,
  ObservatorySequenceStep,
  ObservatorySequenceStepState,
  ObservatoryStatus,
} from "@discovery/protocol/observatory";

const AMBIENT_C = 14;
/** The coldest the cooler can hold below ambient; asking for more runs it flat out forever. */
const MAX_COOLING_DELTA_C = 40;
const COOL_RATE_C_PER_S = 0.5;
const DRIFT_RATE_C_PER_S = 0.2;
const SLEW_DEG_PER_S = 4;
const HAND_MOVE_DEG_PER_S = 2;
const SIDEREAL_DEG_PER_S = 360 / 86_164;
const FOCUSER_STEPS_PER_S = 800;
const ROTATOR_DEG_PER_S = 6;
const FILTER_MOVE_MS = 1_400;
const COVER_MOVE_MS = 4_000;
const CONNECT_MS = 1_500;
const AUTOFOCUS_MS = 15_000;
const CALIBRATION_MS = 12_000;
const UNPARK_MS = 2_000;
const EXPOSURE_CYCLE_MS = 65_000;
const EXPOSURE_MS = 60_000;
const GUIDE_STEP_MS = 2_000;
/** Matches the node: a hand move stops 1.2 s after the last heartbeat. */
export const HAND_MOVE_TIMEOUT_MS = 1_200;
export const SIM_FILTERS = ["L", "R", "G", "B", "Ha", "OIII", "SII"] as const;
const SITE = { latitudeDeg: 51.5, longitudeDeg: -0.1 };
const SIM_FRAMES = 36;

/**
 * A scripted night for the loaded target, as crates/node/src/drivers/sim.rs scripts it: setup
 * steps take a few seconds each, then one frame per exposure cycle. `elapsedMs` is null until it runs.
 */
export function simSteps(target: string, filter: string, elapsedMs: number | null): ObservatorySequenceStep[] {
  let t = elapsedMs === null ? -1 : elapsedMs / 1000;
  const advance = (len: number): ObservatorySequenceStepState => {
    if (t < 0) return "pending";
    if (t < len) {
      t = -1;
      return "running";
    }
    t -= len;
    return "done";
  };
  const setup: ReadonlyArray<readonly [string, string, number]> = [
    ["Start", "Connect all equipment", 2],
    ["Start", "Cool camera to −10 °C", 8],
    ["Targets", `Slew and center ${target}`, 6],
    ["Targets", `Autofocus on ${filter}`, 15],
    ["Targets", "Start guiding", 4],
  ];
  const steps: ObservatorySequenceStep[] = setup.map(([area, name, len]) => ({ name, area, state: advance(len) }));
  const cycle = EXPOSURE_CYCLE_MS / 1000;
  const frames = t < 0 ? 0 : Math.min(SIM_FRAMES, Math.floor(t / cycle));
  const capture = advance(cycle * SIM_FRAMES);
  steps.push({
    name: `Capture ${filter} ${EXPOSURE_MS / 1000}s`,
    area: "Targets",
    state: capture,
    completed: capture === "done" ? SIM_FRAMES : frames,
    total: SIM_FRAMES,
  });
  for (const name of ["Stop guiding", "Park mount", "Warm camera"]) steps.push({ name, area: "End", state: advance(3) });
  return steps;
}

type MountGoal = "park" | "unpark" | "home" | "slew";

interface Slew {
  readonly goal: MountGoal;
  readonly from: readonly [number, number];
  readonly to: readonly [number, number];
  readonly start: number;
  readonly end: number;
}

interface Device {
  readonly kind: ObservatoryDeviceKind;
  readonly name: string;
  connected: boolean;
  changing: { readonly to: boolean; readonly at: number } | null;
}

type GuidePhase = { readonly kind: "idle" } | { readonly kind: "calibrating"; readonly until: number } | { readonly kind: "guiding" };

export type SimResult = { readonly ok: true; readonly message?: string } | { readonly ok: false; readonly detail: string };

const RAD = Math.PI / 180;

/** Local sidereal time in degrees. */
function localSiderealDeg(ms: number): number {
  const jd = ms / 86_400_000 + 2_440_587.5;
  const gmst = 280.46061837 + 360.98564736629 * (jd - 2_451_545);
  return mod(gmst + SITE.longitudeDeg, 360);
}

function horizon(lst: number, raDeg: number, decDeg: number): { altitudeDeg: number; azimuthDeg: number } {
  const ha = (lst - raDeg) * RAD;
  const lat = SITE.latitudeDeg * RAD;
  const dec = decDeg * RAD;
  const sinAlt = Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(ha);
  const alt = Math.asin(Math.max(-1, Math.min(1, sinAlt)));
  const y = -Math.cos(dec) * Math.sin(ha);
  const x = Math.sin(dec) * Math.cos(lat) - Math.cos(dec) * Math.cos(ha) * Math.sin(lat);
  return { altitudeDeg: alt / RAD, azimuthDeg: mod(Math.atan2(y, x) / RAD, 360) };
}

function mod(value: number, by: number): number {
  return ((value % by) + by) % by;
}

function approach(value: number, goal: number, step: number): number {
  if (Math.abs(goal - value) <= step) return goal;
  return goal > value ? value + step : value - step;
}

function gaussian(random: () => number): number {
  let sum = 0;
  for (let i = 0; i < 6; i++) sum += random();
  return sum - 3;
}

function rms(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  return Math.sqrt(values.reduce((acc, v) => acc + v * v, 0) / values.length);
}

function sign(direction: MountMoveDirection): number {
  return direction === "north" || direction === "east" ? 1 : -1;
}

const DEVICE_NAMES: ReadonlyArray<readonly [ObservatoryDeviceKind, string]> = [
  ["mount", "Sim EQ Mount"],
  ["camera", "Sim Cooled Camera"],
  ["filterWheel", "Sim 7-Position Wheel"],
  ["focuser", "Sim Focuser"],
  ["rotator", "Sim Rotator"],
  ["guider", "Sim Guider"],
  ["flatPanel", "Sim Flat Panel"],
  ["switch", "Sim Power Box"],
  ["safetyMonitor", "Sim Safety Monitor"],
];

export interface SimRigOptions {
  readonly now?: () => number;
  readonly random?: () => number;
}

export class SimRig {
  /** Share of commands that go wrong on purpose, 0 to 1. Half are refused, half never finish. */
  failRate = 0;

  private readonly now: () => number;
  private readonly random: () => number;
  private last: number;
  private readonly devices: Device[];
  private ra: number;
  private dec = 89.9;
  private parked = true;
  private tracking = false;
  private atHome = false;
  private slew: Slew | null = null;
  private hand: { direction: MountMoveDirection; heartbeat: number } | null = null;
  private tempC = AMBIENT_C;
  private setpointC = -10;
  private coolerOn = false;
  private warming = false;
  private captureUntil: number | null = null;
  private filter = 0;
  private filterTo: { index: number; at: number } | null = null;
  private focusPos = 21_800;
  private focusTarget = 21_800;
  private autofocus: { start: number; base: number } | null = null;
  private rotPos = 90;
  private rotTarget = 90;
  private coverOpen = false;
  private coverTo: { open: boolean; at: number } | null = null;
  private lightOn = false;
  private brightness = 40;
  private guide: GuidePhase = { kind: "idle" };
  private guideSteps: Array<{ raArcsec: number; decArcsec: number; dither: boolean }> = [];
  private lastGuideStep: number;
  private loaded: string | undefined;
  private runningSince: number | null = null;

  constructor(options: SimRigOptions = {}) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.last = this.now();
    this.lastGuideStep = this.last;
    this.ra = localSiderealDeg(this.last);
    this.devices = DEVICE_NAMES.map(([kind, name]) => ({ kind, name, connected: true, changing: null }));
  }

  private connected(kind: ObservatoryDeviceKind): boolean {
    return this.devices.some((d) => d.kind === kind && d.connected);
  }

  /** Moves every device forward to now. */
  private advance(): number {
    const now = this.now();
    const dt = Math.max(0, now - this.last) / 1000;
    this.last = now;

    for (const d of this.devices) {
      if (d.changing && now >= d.changing.at) {
        d.connected = d.changing.to;
        d.changing = null;
      }
    }

    // Mount
    if (this.hand && now - this.hand.heartbeat > HAND_MOVE_TIMEOUT_MS) this.hand = null;
    if (this.slew) {
      const slew = this.slew;
      if (now >= slew.end) {
        [this.ra, this.dec] = slew.to;
        if (slew.goal === "park") {
          this.parked = true;
          this.tracking = false;
        } else if (slew.goal === "unpark") {
          this.parked = false;
          this.tracking = true;
        } else if (slew.goal === "home") {
          this.atHome = true;
          this.tracking = false;
        } else {
          this.tracking = true;
        }
        this.slew = null;
      } else {
        const t = (now - slew.start) / Math.max(1, slew.end - slew.start);
        this.ra = slew.from[0] + (slew.to[0] - slew.from[0]) * t;
        this.dec = slew.from[1] + (slew.to[1] - slew.from[1]) * t;
      }
    } else if (this.hand) {
      const step = HAND_MOVE_DEG_PER_S * dt * sign(this.hand.direction);
      if (this.hand.direction === "east" || this.hand.direction === "west") this.ra = mod(this.ra + step, 360);
      else this.dec = Math.max(-90, Math.min(90, this.dec + step));
      this.atHome = false;
    }
    if (!this.parked && !this.tracking && !this.slew) {
      // Not tracking: the scope stays put against the ground while the sky turns.
      this.ra = mod(this.ra + SIDEREAL_DEG_PER_S * dt, 360);
    }

    // Camera
    if (this.coolerOn) {
      const goal = this.warming ? AMBIENT_C : Math.max(this.setpointC, AMBIENT_C - MAX_COOLING_DELTA_C);
      this.tempC = approach(this.tempC, goal, COOL_RATE_C_PER_S * dt);
      if (this.warming && Math.abs(this.tempC - AMBIENT_C) < 0.05) {
        this.warming = false;
        this.coolerOn = false;
      }
    } else {
      this.tempC = approach(this.tempC, AMBIENT_C, DRIFT_RATE_C_PER_S * dt);
    }
    if (this.captureUntil !== null && now >= this.captureUntil) this.captureUntil = null;

    // Filter wheel
    if (this.filterTo && now >= this.filterTo.at) {
      this.filter = this.filterTo.index;
      this.filterTo = null;
    }

    // Focuser: autofocus sweeps out and back, then settles a little off where it began.
    if (this.autofocus) {
      const t = now - this.autofocus.start;
      if (t >= AUTOFOCUS_MS) {
        this.focusTarget = Math.round(this.autofocus.base + 37);
        this.autofocus = null;
      } else {
        this.focusTarget = Math.round(this.autofocus.base + Math.sin((t / AUTOFOCUS_MS) * Math.PI * 2) * 300);
      }
    }
    this.focusPos = approach(this.focusPos, this.focusTarget, FOCUSER_STEPS_PER_S * dt);

    this.rotPos = approach(this.rotPos, this.rotTarget, ROTATOR_DEG_PER_S * dt);

    if (this.coverTo && now >= this.coverTo.at) {
      this.coverOpen = this.coverTo.open;
      this.coverTo = null;
    }

    // Guider
    if (this.guide.kind === "calibrating" && now >= this.guide.until) this.guide = { kind: "guiding" };
    if (this.guide.kind === "guiding") {
      while (now - this.lastGuideStep >= GUIDE_STEP_MS) {
        this.lastGuideStep += GUIDE_STEP_MS;
        this.guideSteps.push({ raArcsec: gaussian(this.random) * 0.6, decArcsec: gaussian(this.random) * 0.45, dither: false });
      }
      if (this.guideSteps.length > 100) this.guideSteps.splice(0, this.guideSteps.length - 100);
    } else {
      this.lastGuideStep = now;
    }
    return now;
  }

  private exposing(now: number): boolean {
    if (this.captureUntil !== null) return true;
    return this.runningSince !== null && (now - this.runningSince) % EXPOSURE_CYCLE_MS < EXPOSURE_MS;
  }

  private startSlew(goal: MountGoal, to: readonly [number, number], now: number) {
    const distance = Math.max(Math.abs(to[0] - this.ra), Math.abs(to[1] - this.dec));
    this.hand = null;
    this.atHome = false;
    this.slew = { goal, from: [this.ra, this.dec], to, start: now, end: now + Math.max(3, distance / SLEW_DEG_PER_S) * 1000 };
  }

  /** Runs `apply` unless the device is missing or a simulated failure gets in the way. */
  private command(operation: string, needs: ObservatoryDeviceKind | null, apply: (now: number) => string | Error): SimResult {
    const now = this.advance();
    if (needs && !this.connected(needs)) return { ok: false, detail: `The ${needs} is not connected.` };
    const roll = this.random();
    if (roll < this.failRate / 2) return { ok: false, detail: `Simulated failure: the rig refused to ${operation}.` };
    if (roll < this.failRate) return { ok: true, message: "Accepted." };
    const out = apply(now);
    return out instanceof Error ? { ok: false, detail: out.message } : { ok: true, message: out };
  }

  status(rig: { readonly id: string; readonly name: string }): ObservatoryStatus {
    const now = this.advance();
    const lst = localSiderealDeg(now);
    const { altitudeDeg, azimuthDeg } = horizon(lst, this.ra, this.dec);
    const camOn = this.connected("camera");
    const floor = AMBIENT_C - MAX_COOLING_DELTA_C;
    const wheelOn = this.connected("filterWheel");
    const running = this.runningSince !== null;
    return {
      rigId: rig.id,
      rigName: rig.name,
      provider: "simulator",
      rigs: [{ id: rig.id, name: rig.name, provider: "simulator" }],
      capabilities: { manualControl: true, sequencing: true, guiding: true, imaging: false, profiles: false, launch: false },
      control: { state: "online", driver: "Simulator" },
      devices: [
        ...this.devices.map((d) => ({ kind: d.kind, connected: d.connected, name: d.name, configured: true })),
        { kind: "dome" as const, connected: false, name: "", configured: false },
        { kind: "weather" as const, connected: false, name: "", configured: false },
      ],
      ...(this.connected("mount")
        ? {
            mount: {
              altitudeDeg,
              azimuthDeg,
              parked: this.parked,
              tracking: this.tracking,
              slewing: this.slew !== null || this.hand !== null,
              atHome: this.atHome,
            },
          }
        : {}),
      ...(camOn
        ? {
            camera: {
              temperatureC: Math.round(this.tempC * 10) / 10,
              targetTemperatureC: this.warming ? AMBIENT_C : this.setpointC,
              coolerOn: this.coolerOn,
              canSetTemperature: true,
              ...(this.coolerOn
                ? {
                    coolerPowerPct:
                      this.setpointC <= floor && !this.warming
                        ? 100
                        : Math.round(Math.max(0, Math.min(100, ((AMBIENT_C - this.tempC) / MAX_COOLING_DELTA_C) * 90 + 5))),
                  }
                : {}),
              exposing: this.exposing(now),
            },
          }
        : {}),
      filters: [...SIM_FILTERS],
      ...(wheelOn ? { currentFilter: SIM_FILTERS[this.filter], filterMoving: this.filterTo !== null } : {}),
      ...(this.connected("flatPanel")
        ? {
            flatPanel: {
              coverState: this.coverTo ? "moving" : this.coverOpen ? "open" : "closed",
              lightOn: this.lightOn,
              brightness: this.brightness,
              minBrightness: 0,
              maxBrightness: 100,
              supportsOpenClose: true,
              supportsOnOff: true,
            },
          }
        : {}),
      ...(this.connected("focuser")
        ? {
            focuser: {
              position: Math.round(this.focusPos),
              moving: Math.abs(this.focusPos - this.focusTarget) > 0.5 || this.autofocus !== null,
              stepSizes: { fine: 10, coarse: 100 },
            },
          }
        : {}),
      ...(this.connected("rotator")
        ? { rotator: { mechanicalPositionDeg: Math.round(this.rotPos * 10) / 10, moving: Math.abs(this.rotPos - this.rotTarget) > 0.05 } }
        : {}),
      ...(this.connected("safetyMonitor") ? { safe: true } : {}),
      sequence: {
        running,
        runningPath: running ? ["Simulated session", this.loaded ?? "M42", `${SIM_FILTERS[this.filter]} exposures`] : [],
        ...(this.loaded
          ? {
              loadedName: this.loaded,
              steps: simSteps(this.loaded, SIM_FILTERS[this.filter] ?? "L", this.runningSince === null ? null : now - this.runningSince),
            }
          : {}),
      },
      recentImages: [],
      pierCamera: { state: "notConfigured" },
      optics: { widthPx: 6248, heightPx: 4176, pixelSizeUm: 3.76, focalLengthMm: 540 },
    };
  }

  guiding(): ObservatoryGuiding | undefined {
    this.advance();
    if (!this.connected("guider")) return undefined;
    const ra = rms(this.guideSteps.map((s) => s.raArcsec));
    const dec = rms(this.guideSteps.map((s) => s.decArcsec));
    return {
      state: this.guide.kind === "idle" ? "Idle" : this.guide.kind === "calibrating" ? "Calibrating" : "Guiding",
      pixelScale: 1.44,
      steps: [...this.guideSteps],
      rmsArcsec: { ra, dec, total: Math.sqrt(ra * ra + dec * dec) },
    };
  }

  mount(action: "home" | "park" | "unpark" | "stop" | { readonly raDeg: number; readonly decDeg: number }): SimResult {
    const operation = typeof action === "string" ? `${action} the mount` : "slew the mount";
    return this.command(operation, "mount", (now) => {
      if (action === "stop") {
        this.slew = null;
        this.hand = null;
        return "Stopped.";
      }
      if (this.parked && action !== "unpark" && action !== "park") return new Error("The mount is parked. Unpark it first.");
      const lst = localSiderealDeg(now);
      if (action === "park" || action === "home") this.startSlew(action, [lst, 89.9], now);
      else if (action === "unpark") this.slew = { goal: "unpark", from: [this.ra, this.dec], to: [this.ra, this.dec], start: now, end: now + UNPARK_MS };
      else this.startSlew("slew", [action.raDeg, action.decDeg], now);
      return "Started.";
    });
  }

  equipment(command: ObservatoryEquipmentCommand): SimResult {
    switch (command.target) {
      case "device": {
        const to = command.action === "connect";
        return this.command(`${command.action} the ${command.kind}`, null, (now) => {
          const d = this.devices.find((x) => x.kind === command.kind);
          if (!d) return new Error(`The simulator has no ${command.kind}.`);
          d.changing = { to, at: now + CONNECT_MS };
          return to ? "Connecting." : "Disconnecting.";
        });
      }
      case "mount":
        if (command.action === "trackingOn" || command.action === "trackingOff") {
          const on = command.action === "trackingOn";
          return this.command("change tracking", "mount", () => {
            if (this.parked) return new Error("The mount is parked.");
            this.tracking = on;
            return on ? "Tracking enabled." : "Tracking stopped.";
          });
        }
        return this.mount(command.action);
      case "mountMove":
        return this.handMove(command.direction);
      case "camera":
        return this.command("control the camera", "camera", (now) => {
          switch (command.action) {
            case "capture":
              this.captureUntil = now + command.durationSec * 1000;
              return "Exposing.";
            case "abort":
              this.captureUntil = null;
              return "Aborted.";
            case "cool":
              this.setpointC = command.temperatureC;
              this.coolerOn = true;
              this.warming = false;
              return "Cooling.";
            case "warm":
              this.warming = true;
              return "Warming.";
            case "coolerOff":
              this.coolerOn = false;
              this.warming = false;
              return "Cooler off.";
          }
        });
      case "filterWheel":
        return this.command("change filter", "filterWheel", (now) => {
          const index = SIM_FILTERS.findIndex((f) => f.toLowerCase() === command.filter.toLowerCase());
          if (index < 0) return new Error(`No filter is named ${command.filter}.`);
          if (index !== this.filter) this.filterTo = { index, at: now + FILTER_MOVE_MS };
          return "Moving.";
        });
      case "flatPanel":
        return this.command("control the flat panel", "flatPanel", (now) => {
          switch (command.action) {
            case "openCover":
            case "closeCover": {
              const open = command.action === "openCover";
              if (open !== this.coverOpen || this.coverTo) this.coverTo = { open, at: now + COVER_MOVE_MS };
              return open ? "Opening." : "Closing.";
            }
            case "lightOn":
              this.lightOn = true;
              return "Light on.";
            case "lightOff":
              this.lightOn = false;
              return "Light off.";
            case "setBrightness":
              this.brightness = Math.max(0, Math.min(100, command.brightness));
              return "Brightness set.";
          }
        });
      case "focuser":
        return this.command("move the focuser", "focuser", (now) => {
          switch (command.action) {
            case "move":
              if (this.autofocus) return new Error("Autofocus is running.");
              this.focusTarget = Math.max(0, Math.min(60_000, command.position));
              return "Moving.";
            case "stop":
            case "cancelAutofocus":
              this.autofocus = null;
              this.focusTarget = Math.round(this.focusPos);
              return "Stopped.";
            case "autofocus":
              this.autofocus = { start: now, base: Math.round(this.focusPos) };
              return "Autofocus started.";
          }
        });
      case "guider":
        return this.command("control the guider", "guider", (now) => {
          if (command.action === "stop") {
            this.guide = { kind: "idle" };
            this.guideSteps = [];
            return "Stopped.";
          }
          if (this.parked) return new Error("The mount is parked, so there are no stars to guide on.");
          this.guide = command.calibrate ? { kind: "calibrating", until: now + CALIBRATION_MS } : { kind: "guiding" };
          return "Guiding.";
        });
      case "rotator":
        return this.command("move the rotator", "rotator", () => {
          if (command.action === "stop") {
            this.rotTarget = this.rotPos;
            return "Stopped.";
          }
          this.rotTarget = mod(command.mechanicalDeg, 360);
          return "Rotating.";
        });
      case "dome":
        return { ok: false, detail: "The simulator has no dome." };
    }
  }

  /** Hold-to-move heartbeat; no direction stops now. Stops by itself when heartbeats stop. */
  private handMove(direction: MountMoveDirection | undefined): SimResult {
    const now = this.advance();
    if (!direction) {
      this.hand = null;
      return { ok: true };
    }
    if (!this.connected("mount")) return { ok: false, detail: "The mount is not connected." };
    if (this.parked) return { ok: false, detail: "Mount parked" };
    this.hand = { direction, heartbeat: now };
    return { ok: true };
  }

  loadSequence(targetName: string): void {
    this.loaded = targetName;
  }

  runSequence(action: "start" | "stop"): SimResult {
    return this.command(`${action} the sequence`, null, (now) => {
      if (action === "start") this.runningSince ??= now;
      else this.runningSince = null;
      return "";
    });
  }
}
