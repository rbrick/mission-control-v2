import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { Optics } from "./framing.ts";
import type { Site } from "./planner.ts";
import type { Target } from "./target.ts";

export class ObservatoryDriverError extends Schema.TaggedError<
  ObservatoryDriverError,
  { readonly brand: unique symbol }
>()("ObservatoryDriverError", {
  operation: Schema.String,
  detail: Schema.String,
  /** Unreachable means the control software is off or the network is down, not a refusal. */
  reason: Schema.Literals(["unreachable", "refused", "notConfigured"]),
}) {
  override get message(): string {
    return `${this.operation}: ${this.detail}`;
  }
}

export interface ObservatoryCapabilities {
  readonly manualControl: boolean;
  readonly sequencing: boolean;
  readonly guiding: boolean;
  readonly imaging: boolean;
  readonly profiles: boolean;
  readonly launch: boolean;
}

export const DEVICE_KINDS = [
  "mount",
  "camera",
  "filterWheel",
  "focuser",
  "rotator",
  "guider",
  "dome",
  "flatPanel",
  "switch",
  "weather",
  "safetyMonitor",
] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

export interface DeviceState {
  readonly kind: DeviceKind;
  readonly connected: boolean;
  /** Empty when the control software has no device of this kind chosen. */
  readonly name: string;
}

export interface ObservatoryStatus {
  readonly driver: string;
  readonly capabilities?: ObservatoryCapabilities | undefined;
  readonly devices: ReadonlyArray<DeviceState>;
  readonly site: Site | undefined;
  readonly mount: {
    readonly connected: boolean;
    readonly raDeg: number;
    readonly decDeg: number;
    readonly altitudeDeg: number;
    readonly azimuthDeg: number;
    readonly sideOfPier: "east" | "west" | "unknown";
    readonly parked: boolean;
    readonly tracking: boolean;
    readonly slewing: boolean;
  };
  readonly camera: {
    readonly connected: boolean;
    readonly name: string;
    readonly temperatureC: number | undefined;
    readonly targetTemperatureC?: number | undefined;
    readonly coolerOn?: boolean | undefined;
    readonly canSetTemperature?: boolean | undefined;
    readonly exposing: boolean;
  };
  readonly filters: ReadonlyArray<string>;
  readonly currentFilter?: string | undefined;
  readonly flatPanel?:
    | {
        readonly coverState: "open" | "closed" | "unknown";
        readonly lightOn: boolean;
        readonly brightness: number;
        readonly minBrightness: number;
        readonly maxBrightness: number;
        readonly supportsOpenClose: boolean;
        readonly supportsOnOff: boolean;
      }
    | undefined;
  readonly focuser?:
    | {
        readonly position: number;
        readonly moving: boolean;
      }
    | undefined;
  /** Undefined when no safety monitor is connected; unattended runs should then be refused. */
  readonly safe: boolean | undefined;
  /** Undefined when the sequencer could not be read or is unsupported. */
  readonly sequence: SequenceActivity | undefined;
  /** This session's last frames, oldest first. */
  readonly recentImages: ReadonlyArray<ImageSummary>;
  /** The imaging camera and scope, for framing; undefined until both are known. */
  readonly optics: Optics | undefined;
}

export interface SequenceActivity {
  readonly running: boolean;
  /** Names from the outermost running container down to the running instruction. */
  readonly runningPath: ReadonlyArray<string>;
  /** Target container names present in the sequencer's Targets area, in sequence order. */
  readonly loadedTargets?: ReadonlyArray<string> | undefined;
}

/** Recent guide corrections, oldest first, in arcseconds on the sky. */
export interface GuidingHistory {
  readonly pixelScale: number;
  readonly steps: ReadonlyArray<{
    readonly raArcsec: number;
    readonly decArcsec: number;
    readonly dither: boolean;
  }>;
  readonly rmsArcsec: { readonly ra: number; readonly dec: number; readonly total: number };
}

export interface ImageSummary {
  /** Pass to `image` to fetch the frame. */
  readonly index: number;
  readonly imageType: string;
  readonly takenAt: string;
  readonly targetName: string;
  readonly filter: string;
  readonly exposureSec: number;
  readonly hfr: number | undefined;
  readonly stars: number | undefined;
}

export type MountAction =
  | { readonly action: "home" }
  | { readonly action: "park" }
  | { readonly action: "unpark" }
  | { readonly action: "stop" }
  | { readonly action: "slew"; readonly target: Target; readonly center: boolean };

/** Direct manual equipment control outside an autonomous sequence. */
export type EquipmentAction =
  | {
      readonly target: "device";
      readonly kind: DeviceKind;
      readonly action: "connect" | "disconnect";
    }
  | {
      readonly target: "mount";
      readonly action: "home" | "park" | "unpark" | "stop" | "trackingOn" | "trackingOff";
    }
  | {
      readonly target: "camera";
      readonly action: "capture";
      readonly durationSec: number;
      readonly gain?: number | undefined;
      readonly solve?: boolean | undefined;
      readonly save?: boolean | undefined;
    }
  | { readonly target: "camera"; readonly action: "abort" }
  | { readonly target: "camera"; readonly action: "cool"; readonly temperatureC: number }
  | { readonly target: "camera"; readonly action: "warm" }
  | { readonly target: "filterWheel"; readonly action: "select"; readonly filter: string }
  | {
      readonly target: "flatPanel";
      readonly action: "openCover" | "closeCover" | "lightOn" | "lightOff";
    }
  | { readonly target: "flatPanel"; readonly action: "setBrightness"; readonly brightness: number }
  | { readonly target: "focuser"; readonly action: "autofocus" | "cancelAutofocus" | "stop" }
  | { readonly target: "focuser"; readonly action: "move"; readonly position: number }
  | {
      readonly target: "guider";
      readonly action: "start";
      readonly calibrate?: boolean | undefined;
    }
  | { readonly target: "guider"; readonly action: "stop" }
  | { readonly target: "dome"; readonly action: "open" | "close" | "park" | "home" | "stop" };

/** One step of a session's startup or teardown, outside the imaging itself. */
export type SessionStep =
  | "connectSafetyMonitor"
  | "waitUntilSafe"
  | "connectAll"
  | "disconnectAll"
  | "connectFlatPanel"
  | "disconnectFlatPanel"
  | "openCover"
  | "closeCover"
  | "findHome"
  | "unpark"
  | "park"
  | "cool"
  | "warm"
  | "stopGuiding"
  | "stopTracking"
  | "waitForDawn";

/** One target's imaging run, independent of any control program's sequence format. */
export interface ImagingSequence {
  readonly name: string;
  readonly target: Target & { readonly positionAngleDeg?: number };
  readonly exposures: ReadonlyArray<{
    readonly filter?: string;
    readonly exposureSec: number;
    readonly count: number;
    readonly gain?: number;
    readonly binning?: number;
  }>;
  readonly coolToC?: number;
  readonly autofocus: boolean;
  readonly center: boolean;
  readonly ditherEvery?: number;
  readonly park: boolean;
  /** Start guiding after focusing on the target. */
  readonly guide?: boolean;
  /** Wait until the target climbs above this altitude before imaging. */
  readonly minAltitudeDeg?: number;
  /** Minutes after nautical dawn (negative: before) for the `waitForDawn` step. */
  readonly dawnOffsetMin?: number;
  /** Wait for astronomical dusk before imaging. */
  readonly waitForDusk?: boolean;
  /** Replaces the default start: unpark, then cool. */
  readonly startup?: ReadonlyArray<SessionStep>;
  /** Run when the safety monitor turns unsafe while imaging; needs Sequencer Powerups. */
  readonly onUnsafe?: ReadonlyArray<SessionStep>;
  /** Replaces the default end: warm, then find home. */
  readonly teardown?: ReadonlyArray<SessionStep>;
}

/** One control backend (NINA, ASCOM Alpaca, or INDI). */
export class ObservatoryDriver extends Context.Service<
  ObservatoryDriver,
  {
    readonly name: string;
    readonly capabilities: ObservatoryCapabilities;
    /** Succeeds once the control software answers; fails `unreachable` while it is down. */
    readonly ping: Effect.Effect<void, ObservatoryDriverError>;
    readonly status: Effect.Effect<ObservatoryStatus, ObservatoryDriverError>;
    readonly mount: (action: MountAction) => Effect.Effect<string, ObservatoryDriverError>;
    readonly equipment: (action: EquipmentAction) => Effect.Effect<string, ObservatoryDriverError>;
    readonly readSequence: Effect.Effect<unknown, ObservatoryDriverError>;
    /** Replaces the loaded sequence with `sequence`, built in the backend's own format. Does not start it. */
    readonly loadSequence: (
      sequence: ImagingSequence,
    ) => Effect.Effect<void, ObservatoryDriverError>;
    /** A stretched, downscaled JPEG of a frame from `recentImages`. */
    readonly image: (index: number) => Effect.Effect<Uint8Array, ObservatoryDriverError>;
    /** Undefined without a connected guider; `state` is the guider's own, such as "Guiding". */
    readonly guiding: Effect.Effect<
      (GuidingHistory & { readonly state: string | undefined }) | undefined,
      ObservatoryDriverError
    >;
    readonly runSequence: (action: "start" | "stop") => Effect.Effect<void, ObservatoryDriverError>;
    readonly dispose?: Effect.Effect<void> | undefined;
  }
>()("@mission-control/core/driver/ObservatoryDriver") {}
