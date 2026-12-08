import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const TrimmedString = Schema.Trim;
const TrimmedNonEmptyString = Schema.Trim.check(Schema.isMinLength(1));

export const NINA_DEFAULT_API_PORT = 1888;
export const INDI_DEFAULT_PORT = 7624;

export const ObservatorySessionStep = Schema.Literals([
  "connectSafetyMonitor",
  "waitUntilSafe",
  "connectAll",
  "disconnectAll",
  "connectFlatPanel",
  "disconnectFlatPanel",
  "openCover",
  "closeCover",
  "findHome",
  "unpark",
  "park",
  "cool",
  "warm",
  "stopGuiding",
  "stopTracking",
  "waitForDawn",
]);
export type ObservatorySessionStep = typeof ObservatorySessionStep.Type;

/** A reusable imaging plan for one target, which a sequencing provider converts into its native format. */
export const ObservatorySequence = Schema.Struct({
  name: TrimmedNonEmptyString,
  target: Schema.Struct({
    name: TrimmedNonEmptyString,
    raDeg: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 360 })),
    decDeg: Schema.Number.check(Schema.isBetween({ minimum: -90, maximum: 90 })),
    positionAngleDeg: Schema.optionalKey(
      Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 360 })),
    ),
  }),
  exposures: Schema.Array(
    Schema.Struct({
      filter: Schema.optionalKey(TrimmedNonEmptyString),
      exposureSec: Schema.Number.check(Schema.isGreaterThan(0)),
      count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      gain: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      binning: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 }))),
    }),
  ).check(Schema.isMinLength(1)),
  coolToC: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: -50, maximum: 30 }))),
  autofocus: Schema.Boolean,
  center: Schema.Boolean,
  ditherEvery: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  park: Schema.Boolean,
  guide: Schema.optionalKey(Schema.Boolean),
  minAltitudeDeg: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 90 })),
  ),
  dawnOffsetMin: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: -240, maximum: 240 })),
  ),
  waitForDusk: Schema.optionalKey(Schema.Boolean),
  startup: Schema.optionalKey(Schema.Array(ObservatorySessionStep)),
  onUnsafe: Schema.optionalKey(Schema.Array(ObservatorySessionStep)),
  teardown: Schema.optionalKey(Schema.Array(ObservatorySessionStep)),
  rigId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ObservatorySequence = typeof ObservatorySequence.Type;

export const AscomDeviceMap = Schema.Struct({
  telescope: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  camera: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  filterWheel: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  focuser: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  rotator: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  dome: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  coverCalibrator: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  safetyMonitor: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  switch: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  observingConditions: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type AscomDeviceMap = typeof AscomDeviceMap.Type;

export const IndiDeviceMap = Schema.Struct({
  mount: Schema.optionalKey(TrimmedNonEmptyString),
  camera: Schema.optionalKey(TrimmedNonEmptyString),
  filterWheel: Schema.optionalKey(TrimmedNonEmptyString),
  focuser: Schema.optionalKey(TrimmedNonEmptyString),
  rotator: Schema.optionalKey(TrimmedNonEmptyString),
  dome: Schema.optionalKey(TrimmedNonEmptyString),
  flatPanel: Schema.optionalKey(TrimmedNonEmptyString),
  weather: Schema.optionalKey(TrimmedNonEmptyString),
  safetyMonitor: Schema.optionalKey(TrimmedNonEmptyString),
});
export type IndiDeviceMap = typeof IndiDeviceMap.Type;

export const NinaRigConfig = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  provider: Schema.Literal("nina"),
  host: TrimmedNonEmptyString.pipe(Schema.withDecodingDefaultKey(Effect.succeed("127.0.0.1"))),
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(NINA_DEFAULT_API_PORT)),
  ),
  executablePath: TrimmedString.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  profileId: TrimmedString.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  autoStart: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
});
export type NinaRigConfig = typeof NinaRigConfig.Type;

export const AscomRigConfig = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  provider: Schema.Literal("ascom"),
  baseUrl: TrimmedNonEmptyString,
  devices: Schema.optionalKey(AscomDeviceMap),
});
export type AscomRigConfig = typeof AscomRigConfig.Type;

export const IndiRigConfig = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  provider: Schema.Literal("indi"),
  host: TrimmedNonEmptyString,
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(INDI_DEFAULT_PORT)),
  ),
  devices: Schema.optionalKey(IndiDeviceMap),
});
export type IndiRigConfig = typeof IndiRigConfig.Type;

export const RigConfig = Schema.Union([NinaRigConfig, AscomRigConfig, IndiRigConfig]);
export type RigConfig = typeof RigConfig.Type;

export const CameraServerConfig = Schema.Struct({
  executablePath: TrimmedString.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("astrocam-rtsp")),
  ),
  camera: Schema.Literals(["zwo", "test-pattern", "usb"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("zwo" as const)),
  ),
  sdkPath: TrimmedString.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  deviceId: TrimmedString.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  autoWhiteBalance: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
});
export type CameraServerConfig = typeof CameraServerConfig.Type;

export const ObservatorySettings = Schema.Struct({
  rigs: Schema.Array(RigConfig).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  defaultRigId: Schema.optionalKey(TrimmedNonEmptyString),
  pierCameraRtspUrl: TrimmedString.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  cameraServer: CameraServerConfig.pipe(
    Schema.withDecodingDefaultKey(
      Effect.succeed({
        executablePath: "astrocam-rtsp",
        camera: "zwo" as const,
        sdkPath: "",
        deviceId: "",
        autoWhiteBalance: true,
      }),
    ),
  ),
  sequences: Schema.Array(ObservatorySequence).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
});
export type ObservatorySettings = typeof ObservatorySettings.Type;

export const DEFAULT_OBSERVATORY_SETTINGS: ObservatorySettings = {
  rigs: [],
  pierCameraRtspUrl: "",
  cameraServer: {
    executablePath: "astrocam-rtsp",
    camera: "zwo",
    sdkPath: "",
    deviceId: "",
    autoWhiteBalance: true,
  },
  sequences: [],
};
