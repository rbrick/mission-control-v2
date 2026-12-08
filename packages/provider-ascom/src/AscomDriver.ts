import {
  DEVICE_KINDS,
  type DeviceKind,
  type DeviceState,
  type EquipmentAction,
  type MountAction,
  type ObservatoryCapabilities,
  ObservatoryDriver,
  ObservatoryDriverError,
  type ObservatoryStatus,
} from "@mission-control/core/driver";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export interface AscomDeviceMap {
  readonly telescope?: number | undefined;
  readonly camera?: number | undefined;
  readonly filterWheel?: number | undefined;
  readonly focuser?: number | undefined;
  readonly rotator?: number | undefined;
  readonly dome?: number | undefined;
  readonly coverCalibrator?: number | undefined;
  readonly safetyMonitor?: number | undefined;
  readonly switch?: number | undefined;
  readonly observingConditions?: number | undefined;
}

export interface AscomDriverOptions {
  readonly baseUrl: string;
  readonly devices?: AscomDeviceMap | undefined;
  readonly clientId?: number | undefined;
}

const ASCOM_CAPABILITIES: ObservatoryCapabilities = {
  manualControl: true,
  sequencing: false,
  guiding: false,
  imaging: false,
  profiles: false,
  launch: false,
};

const AlpacaEnvelope = Schema.Struct({
  Value: Schema.optional(Schema.Unknown),
  ErrorNumber: Schema.optional(Schema.Number),
  ErrorMessage: Schema.optional(Schema.String),
});

const ConfiguredDevice = Schema.Struct({
  DeviceName: Schema.optional(Schema.String),
  DeviceType: Schema.String,
  DeviceNumber: Schema.Int,
  UniqueID: Schema.optional(Schema.String),
});

interface ResolvedDevice {
  readonly kind: DeviceKind;
  readonly routeType: string;
  readonly deviceNumber: number;
  readonly name: string;
}

const KIND_TO_ALPACA: Readonly<
  Record<
    DeviceKind,
    { readonly alpacaType: string; readonly routeType: string; readonly mapKey?: keyof AscomDeviceMap }
  >
> = {
  mount: { alpacaType: "telescope", routeType: "telescope", mapKey: "telescope" },
  camera: { alpacaType: "camera", routeType: "camera", mapKey: "camera" },
  filterWheel: { alpacaType: "filterwheel", routeType: "filterwheel", mapKey: "filterWheel" },
  focuser: { alpacaType: "focuser", routeType: "focuser", mapKey: "focuser" },
  rotator: { alpacaType: "rotator", routeType: "rotator", mapKey: "rotator" },
  guider: { alpacaType: "guider", routeType: "guider" },
  dome: { alpacaType: "dome", routeType: "dome", mapKey: "dome" },
  flatPanel: {
    alpacaType: "covercalibrator",
    routeType: "covercalibrator",
    mapKey: "coverCalibrator",
  },
  switch: { alpacaType: "switch", routeType: "switch", mapKey: "switch" },
  weather: {
    alpacaType: "observingconditions",
    routeType: "observingconditions",
    mapKey: "observingConditions",
  },
  safetyMonitor: {
    alpacaType: "safetymonitor",
    routeType: "safetymonitor",
    mapKey: "safetyMonitor",
  },
};

const isDriverError = Schema.is(ObservatoryDriverError);

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const asBoolean = (value: unknown): boolean => value === true;

const asStringArray = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export const make = Effect.fn("AscomDriver.make")(function* (options: AscomDriverOptions) {
  const http = yield* HttpClient.HttpClient;
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const clientId = options.clientId ?? 4201;
  let txCounter = 0;
  let cachedDevices: Map<DeviceKind, ResolvedDevice> | undefined;

  const nextParams = (extra: Record<string, string | number | boolean> = {}) => {
    const out: Record<string, string> = {
      ClientID: String(clientId),
      ClientTransactionID: String(++txCounter),
    };
    for (const [key, value] of Object.entries(extra)) {
      out[key] = String(value);
    }
    return out;
  };

  const execute = (operation: string, request: HttpClientRequest.HttpClientRequest) =>
    http.execute(request).pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(
        (error) =>
          new ObservatoryDriverError({
            operation,
            reason: "unreachable",
            detail: `ASCOM Alpaca did not answer at ${baseUrl} (${String(error)})`,
          }),
      ),
      Effect.flatMap((response) =>
        response.status >= 500
          ? Effect.fail(
              new ObservatoryDriverError({
                operation,
                reason: "unreachable",
                detail: `ASCOM Alpaca answered HTTP ${response.status} on ${operation}.`,
              }),
            )
          : HttpClientResponse.schemaBodyJson(AlpacaEnvelope)(response).pipe(
              Effect.mapError(
                () =>
                  new ObservatoryDriverError({
                    operation,
                    reason: "unreachable",
                    detail: `ASCOM Alpaca returned non-JSON response (HTTP ${response.status}).`,
                  }),
              ),
            ),
      ),
      Effect.flatMap((envelope) => {
        const errorNumber = envelope.ErrorNumber ?? 0;
        if (errorNumber !== 0) {
          return Effect.fail(
            new ObservatoryDriverError({
              operation,
              reason: "refused",
              detail:
                envelope.ErrorMessage?.trim() ||
                `ASCOM Alpaca error ${errorNumber} during ${operation}`,
            }),
          );
        }
        return Effect.succeed(envelope.Value);
      }),
    );

  const get = (operation: string, path: string) =>
    execute(
      operation,
      HttpClientRequest.get(`${baseUrl}${path}`).pipe(HttpClientRequest.setUrlParams(nextParams())),
    );

  const put = (
    operation: string,
    path: string,
    params: Record<string, string | number | boolean> = {},
  ) =>
    execute(
      operation,
      HttpClientRequest.put(`${baseUrl}${path}`).pipe(
        HttpClientRequest.bodyText(
          new URLSearchParams(nextParams(params)).toString(),
          "application/x-www-form-urlencoded",
        ),
      ),
    );

  const getOptional = (path: string): Effect.Effect<unknown | undefined, ObservatoryDriverError> =>
    get(`read ${path}`, path).pipe(
      Effect.catchTags({
        ObservatoryDriverError: (error) =>
          error.reason === "unreachable" && error.detail.startsWith("ASCOM Alpaca did not answer")
            ? Effect.fail(error)
            : Effect.succeed(undefined),
      }),
    );

  const discoverDevices = Effect.fn("AscomDriver.discoverDevices")(function* (force = false) {
    if (!force && cachedDevices !== undefined) return cachedDevices;
    const rawList = yield* get("discover ASCOM devices", "/management/v1/configureddevices").pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ConfiguredDevice))),
      Effect.catchTags({
        ObservatoryDriverError: () => Effect.succeed([]),
      }),
      Effect.catch(() => Effect.succeed([])),
    );

    const resolved = new Map<DeviceKind, ResolvedDevice>();
    for (const kind of DEVICE_KINDS) {
      const mapping = KIND_TO_ALPACA[kind];
      const overrideNumber = mapping.mapKey ? options.devices?.[mapping.mapKey] : undefined;
      const matches = rawList.filter(
        (entry) => entry.DeviceType.toLowerCase() === mapping.alpacaType,
      );
      const chosen =
        overrideNumber !== undefined
          ? (matches.find((entry) => entry.DeviceNumber === overrideNumber) ?? {
              DeviceName: `${mapping.alpacaType} #${overrideNumber}`,
              DeviceType: mapping.alpacaType,
              DeviceNumber: overrideNumber,
            })
          : matches[0];
      if (chosen !== undefined) {
        resolved.set(kind, {
          kind,
          routeType: mapping.routeType,
          deviceNumber: chosen.DeviceNumber,
          name: chosen.DeviceName ?? `${mapping.alpacaType} #${chosen.DeviceNumber}`,
        });
      }
    }
    cachedDevices = resolved;
    return resolved;
  });

  const requireDevice = (kind: DeviceKind, operation: string) =>
    discoverDevices(false).pipe(
      Effect.flatMap((map) => {
        const entry = map.get(kind);
        if (entry === undefined) {
          return Effect.fail(
            new ObservatoryDriverError({
              operation,
              reason: "notConfigured",
              detail: `No ASCOM Alpaca ${kind} device is configured.`,
            }),
          );
        }
        return Effect.succeed(entry);
      }),
    );

  const devicePath = (entry: ResolvedDevice, property: string) =>
    `/api/v1/${entry.routeType}/${entry.deviceNumber}/${property}`;

  const ping = get("ping ASCOM Alpaca", "/management/apiversions").pipe(
    Effect.flatMap((value) =>
      Array.isArray(value) && value.includes(1)
        ? Effect.void
        : Effect.fail(
            new ObservatoryDriverError({
              operation: "ping",
              reason: "unreachable",
              detail: `ASCOM Alpaca server at ${baseUrl} does not report API v1.`,
            }),
          ),
    ),
  );

  const status: Effect.Effect<ObservatoryStatus, ObservatoryDriverError> = Effect.gen(
    function* () {
      yield* ping;
      const devicesMap = yield* discoverDevices(true);

      const deviceStates = yield* Effect.forEach(
        DEVICE_KINDS,
        (kind): Effect.Effect<DeviceState, ObservatoryDriverError> => {
          const entry = devicesMap.get(kind);
          if (entry === undefined) {
            return Effect.succeed({ kind, connected: false, name: "" });
          }
          return getOptional(devicePath(entry, "connected")).pipe(
            Effect.map((connected) => ({
              kind,
              connected: asBoolean(connected),
              name: entry.name,
            })),
          );
        },
        { concurrency: "unbounded" },
      );

      const isConnected = (kind: DeviceKind) =>
        deviceStates.some((state) => state.kind === kind && state.connected);

      const mountEntry = devicesMap.get("mount");
      const mountConnected = mountEntry !== undefined && isConnected("mount");
      const mountProps = mountConnected
        ? yield* Effect.all(
            {
              ra: getOptional(devicePath(mountEntry, "rightascension")),
              dec: getOptional(devicePath(mountEntry, "declination")),
              alt: getOptional(devicePath(mountEntry, "altitude")),
              az: getOptional(devicePath(mountEntry, "azimuth")),
              pier: getOptional(devicePath(mountEntry, "sideofpier")),
              parked: getOptional(devicePath(mountEntry, "atpark")),
              tracking: getOptional(devicePath(mountEntry, "tracking")),
              slewing: getOptional(devicePath(mountEntry, "slewing")),
              lat: getOptional(devicePath(mountEntry, "sitelatitude")),
              lon: getOptional(devicePath(mountEntry, "sitelongitude")),
              elev: getOptional(devicePath(mountEntry, "siteelevation")),
              focalLengthM: getOptional(devicePath(mountEntry, "focallength")),
            },
            { concurrency: "unbounded" },
          )
        : undefined;

      const cameraEntry = devicesMap.get("camera");
      const cameraConnected = cameraEntry !== undefined && isConnected("camera");
      const cameraProps = cameraConnected
        ? yield* Effect.all(
            {
              xSize: getOptional(devicePath(cameraEntry, "cameraxsize")),
              ySize: getOptional(devicePath(cameraEntry, "cameraysize")),
              pixelSize: getOptional(devicePath(cameraEntry, "pixelsizex")),
              temp: getOptional(devicePath(cameraEntry, "ccdtemperature")),
              targetTemp: getOptional(devicePath(cameraEntry, "setccdtemperature")),
              coolerOn: getOptional(devicePath(cameraEntry, "cooleron")),
              canSetTemp: getOptional(devicePath(cameraEntry, "cansetccdtemperature")),
              cameraState: getOptional(devicePath(cameraEntry, "camerastate")),
            },
            { concurrency: "unbounded" },
          )
        : undefined;

      const wheelEntry = devicesMap.get("filterWheel");
      const wheelConnected = wheelEntry !== undefined && isConnected("filterWheel");
      const wheelProps = wheelConnected
        ? yield* Effect.all(
            {
              names: getOptional(devicePath(wheelEntry, "names")),
              position: getOptional(devicePath(wheelEntry, "position")),
            },
            { concurrency: "unbounded" },
          )
        : undefined;

      const focuserEntry = devicesMap.get("focuser");
      const focuserConnected = focuserEntry !== undefined && isConnected("focuser");
      const focuserProps = focuserConnected
        ? yield* Effect.all(
            {
              position: getOptional(devicePath(focuserEntry, "position")),
              moving: getOptional(devicePath(focuserEntry, "ismoving")),
            },
            { concurrency: "unbounded" },
          )
        : undefined;

      const flatEntry = devicesMap.get("flatPanel");
      const flatConnected = flatEntry !== undefined && isConnected("flatPanel");
      const flatProps = flatConnected
        ? yield* Effect.all(
            {
              coverState: getOptional(devicePath(flatEntry, "coverstate")),
              calibratorState: getOptional(devicePath(flatEntry, "calibratorstate")),
              brightness: getOptional(devicePath(flatEntry, "brightness")),
              maxBrightness: getOptional(devicePath(flatEntry, "maxbrightness")),
            },
            { concurrency: "unbounded" },
          )
        : undefined;

      const safetyEntry = devicesMap.get("safetyMonitor");
      const safetyConnected = safetyEntry !== undefined && isConnected("safetyMonitor");
      const safetyRaw = safetyConnected
        ? yield* getOptional(devicePath(safetyEntry, "issafe"))
        : undefined;

      const lat = finiteNumber(mountProps?.lat);
      const lon = finiteNumber(mountProps?.lon);
      const site =
        lat !== undefined && lon !== undefined && (lat !== 0 || lon !== 0)
          ? {
              latitudeDeg: lat,
              longitudeDeg: lon,
              elevationM: finiteNumber(mountProps?.elev) ?? 0,
            }
          : undefined;

      const pierNum = finiteNumber(mountProps?.pier);
      const sideOfPier: ObservatoryStatus["mount"]["sideOfPier"] =
        pierNum === 0 ? "east" : pierNum === 1 ? "west" : "unknown";

      const focalLengthM = finiteNumber(mountProps?.focalLengthM);
      const focalLengthMm =
        focalLengthM !== undefined && focalLengthM > 0 ? focalLengthM * 1000 : undefined;
      const xSize = finiteNumber(cameraProps?.xSize);
      const ySize = finiteNumber(cameraProps?.ySize);
      const pixelSize = finiteNumber(cameraProps?.pixelSize);

      const filters = wheelConnected ? asStringArray(wheelProps?.names) : [];
      const wheelPos = finiteNumber(wheelProps?.position);
      const currentFilter =
        wheelConnected && wheelPos !== undefined && wheelPos >= 0 && wheelPos < filters.length
          ? filters[wheelPos]
          : undefined;

      const cameraState = finiteNumber(cameraProps?.cameraState);
      const exposing = cameraState === 2 || cameraState === 3 || cameraState === 4;

      const coverStateNum = finiteNumber(flatProps?.coverState);
      const calibratorStateNum = finiteNumber(flatProps?.calibratorState);

      const focuserPos = finiteNumber(focuserProps?.position);

      return {
        driver: "ASCOM Alpaca",
        capabilities: ASCOM_CAPABILITIES,
        devices: deviceStates,
        site,
        mount: {
          connected: mountConnected,
          raDeg: (finiteNumber(mountProps?.ra) ?? 0) * 15,
          decDeg: finiteNumber(mountProps?.dec) ?? 0,
          altitudeDeg: finiteNumber(mountProps?.alt) ?? 0,
          azimuthDeg: finiteNumber(mountProps?.az) ?? 0,
          sideOfPier,
          parked: asBoolean(mountProps?.parked),
          tracking: asBoolean(mountProps?.tracking),
          slewing: asBoolean(mountProps?.slewing),
        },
        camera: {
          connected: cameraConnected,
          name: cameraEntry?.name ?? "",
          temperatureC: finiteNumber(cameraProps?.temp),
          targetTemperatureC: finiteNumber(cameraProps?.targetTemp),
          coolerOn:
            typeof cameraProps?.coolerOn === "boolean" ? cameraProps.coolerOn : undefined,
          canSetTemperature:
            typeof cameraProps?.canSetTemp === "boolean" ? cameraProps.canSetTemp : undefined,
          exposing,
        },
        filters,
        ...(currentFilter === undefined ? {} : { currentFilter }),
        ...(flatConnected && flatProps !== undefined
          ? {
              flatPanel: {
                coverState:
                  coverStateNum === 3
                    ? ("open" as const)
                    : coverStateNum === 1
                      ? ("closed" as const)
                      : ("unknown" as const),
                lightOn: calibratorStateNum === 2 || calibratorStateNum === 3,
                brightness: finiteNumber(flatProps.brightness) ?? 0,
                minBrightness: 0,
                maxBrightness: finiteNumber(flatProps.maxBrightness) ?? 100,
                supportsOpenClose: coverStateNum !== undefined && coverStateNum !== 0,
                supportsOnOff: calibratorStateNum !== undefined && calibratorStateNum !== 0,
              },
            }
          : {}),
        ...(focuserConnected && focuserPos !== undefined
          ? {
              focuser: {
                position: Math.round(focuserPos),
                moving: asBoolean(focuserProps?.moving),
              },
            }
          : {}),
        safe: safetyConnected && typeof safetyRaw === "boolean" ? safetyRaw : undefined,
        sequence: undefined,
        recentImages: [],
        optics:
          cameraConnected &&
          xSize !== undefined &&
          xSize > 0 &&
          ySize !== undefined &&
          ySize > 0 &&
          pixelSize !== undefined &&
          pixelSize > 0 &&
          focalLengthMm !== undefined
            ? {
                widthPx: xSize,
                heightPx: ySize,
                pixelSizeUm: pixelSize,
                focalLengthMm,
              }
            : undefined,
      } satisfies ObservatoryStatus;
    },
  );

  const mount = Effect.fn("AscomDriver.mount")(function* (action: MountAction) {
    const entry = yield* requireDevice("mount", `mount ${action.action}`);
    switch (action.action) {
      case "home":
        yield* put("home mount", devicePath(entry, "findhome"));
        return "Mount homing.";
      case "park":
        yield* put("park mount", devicePath(entry, "park"));
        return "Mount parked.";
      case "unpark":
        yield* put("unpark mount", devicePath(entry, "unpark"));
        return "Mount unparked.";
      case "stop":
        yield* put("abort mount slew", devicePath(entry, "abortslew"));
        return "Mount stopped.";
      case "slew":
        yield* put("slew mount", devicePath(entry, "slewtocoordinatesasync"), {
          RightAscension: (action.target.raDeg % 360) / 15,
          Declination: action.target.decDeg,
        });
        return `Slewing to ${action.target.name}.`;
    }
  });

  const equipment = Effect.fn("AscomDriver.equipment")(function* (action: EquipmentAction) {
    switch (action.target) {
      case "device": {
        const entry = yield* requireDevice(action.kind, `${action.action} ${action.kind}`);
        yield* put(`${action.action} ${action.kind}`, devicePath(entry, "connected"), {
          Connected: action.action === "connect",
        });
        return action.action === "connect" ? "Connected." : "Disconnected.";
      }
      case "mount": {
        const entry = yield* requireDevice("mount", `mount ${action.action}`);
        if (action.action === "trackingOn") {
          yield* put("enable tracking", devicePath(entry, "tracking"), { Tracking: true });
          return "Tracking enabled.";
        }
        if (action.action === "trackingOff") {
          yield* put("disable tracking", devicePath(entry, "tracking"), { Tracking: false });
          return "Tracking stopped.";
        }
        return yield* mount({ action: action.action });
      }
      case "camera": {
        const entry = yield* requireDevice("camera", `camera ${action.action}`);
        switch (action.action) {
          case "capture":
            if (action.gain !== undefined) {
              yield* put("set camera gain", devicePath(entry, "gain"), { Gain: action.gain });
            }
            yield* put("start exposure", devicePath(entry, "startexposure"), {
              Duration: action.durationSec,
              Light: true,
            });
            return `Started ${action.durationSec}s exposure.`;
          case "abort":
            yield* put("abort exposure", devicePath(entry, "abortexposure"));
            return "Exposure aborted.";
          case "cool":
            yield* put("enable cooler", devicePath(entry, "cooleron"), { CoolerOn: true });
            yield* put("set target temperature", devicePath(entry, "setccdtemperature"), {
              SetCCDTemperature: action.temperatureC,
            });
            return `Cooling camera to ${action.temperatureC}°C.`;
          case "warm":
            yield* put("disable cooler", devicePath(entry, "cooleron"), { CoolerOn: false });
            return "Camera cooler disabled.";
        }
      }
      case "filterWheel": {
        const entry = yield* requireDevice("filterWheel", "select filter");
        const names = asStringArray(yield* get("read filters", devicePath(entry, "names")));
        const index = names.indexOf(action.filter);
        if (index === -1) {
          return yield* new ObservatoryDriverError({
            operation: "change filter",
            reason: "refused",
            detail: `ASCOM filter wheel has no "${action.filter}". Available: ${names.join(", ") || "none"}.`,
          });
        }
        yield* put("change filter", devicePath(entry, "position"), { Position: index });
        return `Selected filter ${action.filter}.`;
      }
      case "focuser": {
        const entry = yield* requireDevice("focuser", `focuser ${action.action}`);
        if (action.action === "move") {
          yield* put("move focuser", devicePath(entry, "move"), { Position: action.position });
          return `Moving focuser to ${action.position}.`;
        }
        if (action.action === "stop") {
          yield* put("halt focuser", devicePath(entry, "halt"));
          return "Focuser halted.";
        }
        return yield* new ObservatoryDriverError({
          operation: action.action,
          reason: "refused",
          detail: "ASCOM Alpaca focusers expose manual moves only; autofocus requires a sequencer.",
        });
      }
      case "flatPanel": {
        const entry = yield* requireDevice("flatPanel", `flat panel ${action.action}`);
        switch (action.action) {
          case "openCover":
            yield* put("open flat cover", devicePath(entry, "opencover"));
            return "Opening flat cover.";
          case "closeCover":
            yield* put("close flat cover", devicePath(entry, "closecover"));
            return "Closing flat cover.";
          case "lightOn": {
            const currentBrightness = finiteNumber(
              yield* getOptional(devicePath(entry, "brightness")),
            );
            const maxBrightness = finiteNumber(
              yield* getOptional(devicePath(entry, "maxbrightness")),
            );
            const targetBrightness =
              currentBrightness !== undefined && currentBrightness > 0
                ? currentBrightness
                : (maxBrightness ?? 100);
            yield* put("turn flat light on", devicePath(entry, "calibratoron"), {
              Brightness: targetBrightness,
            });
            return "Flat light on.";
          }
          case "lightOff":
            yield* put("turn flat light off", devicePath(entry, "calibratoroff"));
            return "Flat light off.";
          case "setBrightness":
            yield* put("set flat brightness", devicePath(entry, "calibratoron"), {
              Brightness: action.brightness,
            });
            return `Flat brightness set to ${action.brightness}.`;
        }
      }
      case "dome": {
        const entry = yield* requireDevice("dome", `dome ${action.action}`);
        switch (action.action) {
          case "open":
            yield* put("open dome", devicePath(entry, "openshutter"));
            return "Opening dome.";
          case "close":
            yield* put("close dome", devicePath(entry, "closeshutter"));
            return "Closing dome.";
          case "park":
            yield* put("park dome", devicePath(entry, "park"));
            return "Parking dome.";
          case "home":
            yield* put("home dome", devicePath(entry, "findhome"));
            return "Homing dome.";
          case "stop":
            yield* put("stop dome", devicePath(entry, "abortslew"));
            return "Dome stopped.";
        }
      }
      case "guider":
        return yield* new ObservatoryDriverError({
          operation: `guider ${action.action}`,
          reason: "refused",
          detail: "ASCOM Alpaca does not control an external guider.",
        });
    }
  });

  const unsupportedOperation = (operation: string) =>
    Effect.fail(
      new ObservatoryDriverError({
        operation,
        reason: "refused",
        detail: `ASCOM Alpaca does not support ${operation}.`,
      }),
    );

  return ObservatoryDriver.of({
    name: "ASCOM Alpaca",
    capabilities: ASCOM_CAPABILITIES,
    ping,
    status: status.pipe(
      Effect.mapError((error) =>
        isDriverError(error)
          ? error
          : new ObservatoryDriverError({
              operation: "status",
              reason: "unreachable",
              detail: String(error),
            }),
      ),
    ),
    mount,
    equipment,
    readSequence: unsupportedOperation("reading sequences"),
    loadSequence: () => unsupportedOperation("loading sequences"),
    image: () => unsupportedOperation("reading image previews"),
    guiding: Effect.succeed(undefined),
    runSequence: (action) => unsupportedOperation(`${action}ing sequences`),
  });
});
