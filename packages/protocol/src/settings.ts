import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const TrimmedString = Schema.Trim;
const TrimmedNonEmptyString = Schema.Trim.check(Schema.isMinLength(1));

export const NINA_DEFAULT_API_PORT = 1888;
export const INDI_DEFAULT_PORT = 7624;

export const FilterRole = Schema.Literals([
  "luminance",
  "red",
  "green",
  "blue",
  "ha",
  "oiii",
  "sii",
  "dualBand",
  "broadband",
  "dark",
  "other",
]);
export type FilterRole = typeof FilterRole.Type;

export const MountPosition = Schema.Literals(["home", "park", "none"]);
export type MountPosition = typeof MountPosition.Type;

/**
 * How a rig runs every night, independent of the target. Sequences built for the rig always
 * start, wait and tear down this way; the node drops steps for equipment the rig doesn't have.
 */
export const RigSessionConfig = Schema.Struct({
  startPosition: MountPosition.pipe(Schema.withDecodingDefaultKey(Effect.succeed("home" as const))),
  endPosition: MountPosition.pipe(Schema.withDecodingDefaultKey(Effect.succeed("park" as const))),
  coolToC: Schema.optionalKey(
    Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: -50, maximum: 30 }))),
  ),
  warmAtEnd: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  disconnectAtEnd: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  waitForDark: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  waitForTarget: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  minAltitudeDeg: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 90 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(30)),
  ),
  guide: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  ditherEvery: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(3)),
  ),
  autofocus: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  center: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  exposureSec: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(300)),
  ),
  /** Roles for filters whose names don't say what they are, keyed by filter name. */
  filterRoles: Schema.optionalKey(Schema.Record(Schema.String, FilterRole)),
  /** Last-known filter names in wheel slot order; updated whenever the wheel reports filters. */
  knownFilters: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type RigSessionConfig = typeof RigSessionConfig.Type;

/** What the node uses when a rig has no session settings saved. */
export const DEFAULT_RIG_SESSION: RigSessionConfig = {
  startPosition: "home",
  endPosition: "park",
  coolToC: -10,
  warmAtEnd: true,
  disconnectAtEnd: true,
  waitForDark: true,
  waitForTarget: true,
  minAltitudeDeg: 30,
  guide: true,
  ditherEvery: 3,
  autofocus: true,
  center: true,
  exposureSec: 300,
};

/**
 * What to image: target, framing and exposures. The rest of the night comes from the rig's
 * session settings, so the same target always runs the same way on the same rig.
 */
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
  /** Overrides the rig's dither interval; 0 turns dithering off. */
  ditherEvery: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Overrides the rig's minimum altitude. */
  minAltitudeDeg: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 90 })),
  ),
  rigId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ObservatorySequence = typeof ObservatorySequence.Type;

/** The night a loaded sequence will run, in plain words. */
export interface SessionOutline {
  readonly startup: ReadonlyArray<string>;
  readonly target: ReadonlyArray<string>;
  readonly onUnsafe: ReadonlyArray<string>;
  readonly teardown: ReadonlyArray<string>;
}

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
  session: Schema.optionalKey(RigSessionConfig),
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
  session: Schema.optionalKey(RigSessionConfig),
});
export type IndiRigConfig = typeof IndiRigConfig.Type;

/** A pretend rig inside the node, for trying the app without hardware. */
export const SimulatorRigConfig = Schema.Struct({
  id: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  provider: Schema.Literal("simulator"),
  /** Share of commands that go wrong on purpose, 0 to 100. */
  failPercent: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(0)),
  ),
});
export type SimulatorRigConfig = typeof SimulatorRigConfig.Type;

export const RigConfig = Schema.Union([NinaRigConfig, AscomRigConfig, IndiRigConfig, SimulatorRigConfig]);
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
  /** ZWO gain in the vendor's units. */
  gain: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(100))),
  /** The longest exposure auto-exposure may reach at night, or the fixed exposure when autoExposure is off. */
  maxExposureMs: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(5000))),
  /** When false, pins astrocam-rtsp to maxExposureMs instead of auto-exposing from 1 ms. */
  autoExposure: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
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
        gain: 100,
        maxExposureMs: 5000,
        autoExposure: true,
      }),
    ),
  ),
  sequences: Schema.Array(ObservatorySequence).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /** The rig PC installs new node releases on its own, never while a rig is imaging. */
  autoUpdate: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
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
    gain: 100,
    maxExposureMs: 5000,
    autoExposure: true,
  },
  sequences: [],
  autoUpdate: true,
};

/** The session settings sequences on `rig` are built from; used by NINA and Ekos. */
export function rigSession(rig: RigConfig | undefined): RigSessionConfig {
  return (rig?.provider === "nina" || rig?.provider === "indi") && rig.session !== undefined
    ? { ...DEFAULT_RIG_SESSION, ...rig.session }
    : DEFAULT_RIG_SESSION;
}
