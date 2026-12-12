import * as Schema from "effect/Schema";

import { ObservatorySettings, RigConfig } from "./settings.ts";

export const OBSERVATORY_CAMERA_STREAM_PATH = "/ws/observatory/camera";
export const OBSERVATORY_CAMERA_TIMESCALE = 90_000;

export const ObservatoryProviderKind = Schema.Literals(["nina", "ascom", "indi", "simulator"]);
export type ObservatoryProviderKind = typeof ObservatoryProviderKind.Type;

export const ObservatoryCapabilities = Schema.Struct({
  manualControl: Schema.Boolean,
  sequencing: Schema.Boolean,
  guiding: Schema.Boolean,
  imaging: Schema.Boolean,
  profiles: Schema.Boolean,
  launch: Schema.Boolean,
});
export type ObservatoryCapabilities = typeof ObservatoryCapabilities.Type;

export const ObservatoryCameraStreamReady = Schema.Struct({
  type: Schema.Literal("ready"),
  version: Schema.Literal(1),
  codec: Schema.optionalKey(Schema.String),
  timescale: Schema.Literal(OBSERVATORY_CAMERA_TIMESCALE),
});
export type ObservatoryCameraStreamReady = typeof ObservatoryCameraStreamReady.Type;

export const ObservatoryDeviceKind = Schema.Literals([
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
]);
export type ObservatoryDeviceKind = typeof ObservatoryDeviceKind.Type;

export const ObservatoryPierCameraState = Schema.Struct({
  state: Schema.Literals(["notConfigured", "online", "offline"]),
  codec: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
});

export const ObservatoryImagePreviewState = Schema.Literals([
  "idle",
  "queued",
  "processing",
  "ready",
  "failed",
]);
export type ObservatoryImagePreviewState = typeof ObservatoryImagePreviewState.Type;

export const ObservatoryImageResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    jpegBase64: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literals(["queued", "processing"]),
    queuePosition: Schema.Int,
    queueLength: Schema.Int,
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    detail: Schema.String,
  }),
]);
export type ObservatoryImageResult = typeof ObservatoryImageResult.Type;

export const ObservatoryRigSummary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  provider: ObservatoryProviderKind,
});
export type ObservatoryRigSummary = typeof ObservatoryRigSummary.Type;

/** The rig as its provider driver reports it; `control` explains why the rest may be missing. */
export const ObservatorySequenceStepState = Schema.Literals(["pending", "running", "done", "failed", "skipped"]);
export type ObservatorySequenceStepState = typeof ObservatorySequenceStepState.Type;

/** One step of the loaded sequence, named for people ("Cool camera to −10 °C"). */
export const ObservatorySequenceStep = Schema.Struct({
  name: Schema.String,
  state: ObservatorySequenceStepState,
  /** The part of the night the step belongs to: "Start", "Targets" or "End" for NINA. */
  area: Schema.optionalKey(Schema.String),
  /** Frames taken so far, for a capture step. */
  completed: Schema.optionalKey(Schema.Int),
  /** Frames the capture step will take. */
  total: Schema.optionalKey(Schema.Int),
});
export type ObservatorySequenceStep = typeof ObservatorySequenceStep.Type;

export const ObservatoryStatus = Schema.Struct({
  rigId: Schema.optionalKey(Schema.String),
  rigName: Schema.optionalKey(Schema.String),
  provider: Schema.optionalKey(ObservatoryProviderKind),
  rigs: Schema.optionalKey(Schema.Array(ObservatoryRigSummary)),
  capabilities: Schema.optionalKey(ObservatoryCapabilities),
  control: Schema.Union([
    Schema.Struct({ state: Schema.Literal("notConfigured") }),
    Schema.Struct({ state: Schema.Literal("offline"), detail: Schema.String }),
    Schema.Struct({ state: Schema.Literal("online"), driver: Schema.String }),
  ]),
  devices: Schema.Array(
    Schema.Struct({
      kind: ObservatoryDeviceKind,
      connected: Schema.Boolean,
      name: Schema.String,
      configured: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  mount: Schema.optionalKey(
    Schema.Struct({
      altitudeDeg: Schema.Number,
      azimuthDeg: Schema.Number,
      parked: Schema.Boolean,
      tracking: Schema.Boolean,
      slewing: Schema.Boolean,
      atHome: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  camera: Schema.optionalKey(
    Schema.Struct({
      temperatureC: Schema.optionalKey(Schema.Number),
      targetTemperatureC: Schema.optionalKey(Schema.Number),
      coolerOn: Schema.optionalKey(Schema.Boolean),
      canSetTemperature: Schema.optionalKey(Schema.Boolean),
      coolerPowerPct: Schema.optionalKey(Schema.Number),
      exposing: Schema.Boolean,
    }),
  ),
  filters: Schema.optionalKey(Schema.Array(Schema.String)),
  currentFilter: Schema.optionalKey(Schema.String),
  flatPanel: Schema.optionalKey(
    Schema.Struct({
      coverState: Schema.Literals(["open", "closed", "moving", "error", "unknown"]),
      lightOn: Schema.Boolean,
      brightness: Schema.Number,
      minBrightness: Schema.Number,
      maxBrightness: Schema.Number,
      supportsOpenClose: Schema.Boolean,
      supportsOnOff: Schema.Boolean,
    }),
  ),
  focuser: Schema.optionalKey(
    Schema.Struct({
      position: Schema.Int,
      moving: Schema.Boolean,
      stepSizes: Schema.optionalKey(Schema.Struct({ fine: Schema.Int, coarse: Schema.Int })),
    }),
  ),
  filterMoving: Schema.optionalKey(Schema.Boolean),
  /** Mechanical angle: what the rotator reports without a plate solve. */
  rotator: Schema.optionalKey(
    Schema.Struct({
      mechanicalPositionDeg: Schema.Number,
      moving: Schema.Boolean,
    }),
  ),
  safe: Schema.optionalKey(Schema.Boolean),
  sequence: Schema.optionalKey(
    Schema.Struct({
      running: Schema.Boolean,
      runningPath: Schema.Array(Schema.String),
      loadedName: Schema.optionalKey(Schema.String),
      /** The loaded sequence as a flat list of steps, in run order. */
      steps: Schema.optionalKey(Schema.Array(ObservatorySequenceStep)),
    }),
  ),
  /** This session's last frames, oldest first. */
  recentImages: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        index: Schema.Int,
        imageType: Schema.String,
        takenAt: Schema.String,
        targetName: Schema.String,
        filter: Schema.String,
        exposureSec: Schema.Number,
        hfr: Schema.optionalKey(Schema.Number),
        stars: Schema.optionalKey(Schema.Number),
        previewState: Schema.optionalKey(ObservatoryImagePreviewState),
      }),
    ),
  ),
  imageQueue: Schema.optionalKey(
    Schema.Struct({
      processingIndex: Schema.optionalKey(Schema.Int),
      queuedIndices: Schema.Array(Schema.Int),
      readyCount: Schema.Int,
      failedCount: Schema.Int,
    }),
  ),
  pierCamera: ObservatoryPierCameraState,
  /** The imaging camera and scope, for framing. */
  optics: Schema.optionalKey(
    Schema.Struct({
      widthPx: Schema.Number,
      heightPx: Schema.Number,
      pixelSizeUm: Schema.Number,
      focalLengthMm: Schema.Number,
    }),
  ),
});
export type ObservatoryStatus = typeof ObservatoryStatus.Type;

export const ObservatoryCameraDevice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  driver: Schema.optionalKey(Schema.Literals(["usb", "zwo"])),
});
export type ObservatoryCameraDevice = typeof ObservatoryCameraDevice.Type;

export const ObservatoryCameraServerAction = Schema.Literals([
  "status",
  "start",
  "stop",
  "download",
  "devices",
]);
export type ObservatoryCameraServerAction = typeof ObservatoryCameraServerAction.Type;

/** Recent guide corrections in arcseconds, oldest first. */
export const ObservatoryGuiding = Schema.Struct({
  state: Schema.optionalKey(Schema.String),
  pixelScale: Schema.Number,
  steps: Schema.Array(
    Schema.Struct({ raArcsec: Schema.Number, decArcsec: Schema.Number, dither: Schema.Boolean }),
  ),
  rmsArcsec: Schema.Struct({ ra: Schema.Number, dec: Schema.Number, total: Schema.Number }),
});
export type ObservatoryGuiding = typeof ObservatoryGuiding.Type;

export const ObservatoryCameraServerStatus = Schema.Struct({
  running: Schema.Boolean,
  detail: Schema.optionalKey(Schema.String),
  installed: Schema.optionalKey(Schema.Boolean),
  devices: Schema.optionalKey(Schema.Array(ObservatoryCameraDevice)),
});
export type ObservatoryCameraServerStatus = typeof ObservatoryCameraServerStatus.Type;

/** Sequence control actions triggered by the user. */
export const ObservatorySequenceCommand = Schema.Union([
  Schema.Struct({ action: Schema.Literal("load"), name: Schema.String }),
  Schema.Struct({ action: Schema.Literals(["start", "stop"]) }),
  /** Opens the control software itself (e.g. NINA), even with auto-start off. */
  Schema.Struct({ action: Schema.Literal("launch"), profileId: Schema.optionalKey(Schema.String) }),
]);
export type ObservatorySequenceCommand = typeof ObservatorySequenceCommand.Type;

/** East/west turn the RA axis, north/south the Dec axis. */
export const MountMoveDirection = Schema.Literals(["north", "south", "east", "west"]);
export type MountMoveDirection = typeof MountMoveDirection.Type;

/** Direct manual device controls triggered from a client outside an autonomous sequence. */
export const ObservatoryEquipmentCommand = Schema.Union([
  Schema.Struct({
    target: Schema.Literal("device"),
    kind: ObservatoryDeviceKind,
    action: Schema.Literals(["connect", "disconnect"]),
  }),
  Schema.Struct({
    target: Schema.Literal("mount"),
    action: Schema.Literals(["home", "park", "unpark", "stop", "trackingOn", "trackingOff"]),
  }),
  /**
   * Hold-to-move heartbeat: resend about every 400 ms while the button is held. The node stops
   * the mount when they stop arriving. No direction stops the move now.
   */
  Schema.Struct({
    target: Schema.Literal("mountMove"),
    direction: Schema.optionalKey(MountMoveDirection),
  }),
  Schema.Struct({
    target: Schema.Literal("camera"),
    action: Schema.Literal("capture"),
    durationSec: Schema.Number.check(Schema.isGreaterThan(0)),
    gain: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    solve: Schema.optionalKey(Schema.Boolean),
    save: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ target: Schema.Literal("camera"), action: Schema.Literal("abort") }),
  Schema.Struct({
    target: Schema.Literal("camera"),
    action: Schema.Literal("cool"),
    temperatureC: Schema.Number.check(Schema.isBetween({ minimum: -50, maximum: 30 })),
  }),
  Schema.Struct({ target: Schema.Literal("camera"), action: Schema.Literal("warm") }),
  Schema.Struct({ target: Schema.Literal("camera"), action: Schema.Literal("coolerOff") }),
  Schema.Struct({
    target: Schema.Literal("filterWheel"),
    action: Schema.Literal("select"),
    filter: Schema.String.check(Schema.isMinLength(1)),
  }),
  Schema.Struct({
    target: Schema.Literal("flatPanel"),
    action: Schema.Literals(["openCover", "closeCover", "lightOn", "lightOff"]),
  }),
  Schema.Struct({
    target: Schema.Literal("flatPanel"),
    action: Schema.Literal("setBrightness"),
    brightness: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    target: Schema.Literal("focuser"),
    action: Schema.Literals(["autofocus", "cancelAutofocus", "stop"]),
  }),
  Schema.Struct({
    target: Schema.Literal("focuser"),
    action: Schema.Literal("move"),
    position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    target: Schema.Literal("guider"),
    action: Schema.Literal("start"),
    calibrate: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ target: Schema.Literal("guider"), action: Schema.Literal("stop") }),
  Schema.Struct({
    target: Schema.Literal("rotator"),
    action: Schema.Literal("move"),
    mechanicalDeg: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 360 })),
  }),
  Schema.Struct({ target: Schema.Literal("rotator"), action: Schema.Literal("stop") }),
  Schema.Struct({
    target: Schema.Literal("dome"),
    action: Schema.Literals(["open", "close", "park", "home", "stop"]),
  }),
]);
export type ObservatoryEquipmentCommand = typeof ObservatoryEquipmentCommand.Type;

export const ObservatoryDiscoveredRig = Schema.Struct({
  rig: RigConfig,
  status: Schema.Literals(["online", "installed"]),
  detail: Schema.String,
  alreadyConfigured: Schema.Boolean,
});
export type ObservatoryDiscoveredRig = typeof ObservatoryDiscoveredRig.Type;

export const ObservatoryNinaDetection = Schema.Struct({
  executables: Schema.Array(Schema.String),
  profiles: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  pluginInstalled: Schema.Boolean,
  runningPorts: Schema.Array(Schema.Int),
  configuredPorts: Schema.Array(Schema.Int),
});
export type ObservatoryNinaDetection = typeof ObservatoryNinaDetection.Type;

export const ObservatoryDiscoveryReport = Schema.Struct({
  rigs: Schema.Array(ObservatoryDiscoveredRig),
  nina: ObservatoryNinaDetection,
  warnings: Schema.Array(Schema.String),
});
export type ObservatoryDiscoveryReport = typeof ObservatoryDiscoveryReport.Type;

export const ObservatoryAutoSetupResult = Schema.Struct({
  observatory: ObservatorySettings,
  added: Schema.Array(RigConfig),
  discovery: ObservatoryDiscoveryReport,
});
export type ObservatoryAutoSetupResult = typeof ObservatoryAutoSetupResult.Type;

export interface ObservatoryCameraFrame {
  readonly timestamp: number;
  readonly keyframe: boolean;
  readonly data: Uint8Array;
}

const FRAME_HEADER_BYTES = 5;

export const encodeObservatoryCameraFrame = (frame: ObservatoryCameraFrame): Uint8Array => {
  const encoded = new Uint8Array(FRAME_HEADER_BYTES + frame.data.byteLength);
  const view = new DataView(encoded.buffer);
  encoded[0] = frame.keyframe ? 1 : 0;
  view.setUint32(1, frame.timestamp);
  encoded.set(frame.data, FRAME_HEADER_BYTES);
  return encoded;
};

export const decodeObservatoryCameraFrame = (
  encoded: Uint8Array,
): ObservatoryCameraFrame | undefined => {
  if (encoded.byteLength <= FRAME_HEADER_BYTES) return undefined;
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  const flags = encoded[0]!;
  if ((flags & ~1) !== 0) return undefined;
  return {
    timestamp: view.getUint32(1),
    keyframe: (flags & 1) !== 0,
    data: encoded.subarray(FRAME_HEADER_BYTES),
  };
};
