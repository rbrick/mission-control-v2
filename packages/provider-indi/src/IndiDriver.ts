// @effect-diagnostics nodeBuiltinImport:off -- INDI speaks XML directly over raw TCP sockets.
import * as NodeNet from "node:net";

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

import {
  createIndiParser,
  encodeEnableBlobNever,
  encodeGetProperties,
  encodeNewNumberVector,
  encodeNewSwitchVector,
  type IndiEvent,
  type IndiVector,
} from "./indiXml.ts";

export interface IndiDeviceMap {
  readonly mount?: string | undefined;
  readonly camera?: string | undefined;
  readonly filterWheel?: string | undefined;
  readonly focuser?: string | undefined;
  readonly rotator?: string | undefined;
  readonly dome?: string | undefined;
  readonly flatPanel?: string | undefined;
  readonly weather?: string | undefined;
  readonly safetyMonitor?: string | undefined;
}

export interface IndiDriverOptions {
  readonly host: string;
  readonly port?: number | undefined;
  readonly devices?: IndiDeviceMap | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly settleMs?: number | undefined;
}

const INDI_CAPABILITIES: ObservatoryCapabilities = {
  manualControl: true,
  sequencing: false,
  guiding: false,
  imaging: false,
  profiles: false,
  launch: false,
};

const KIND_TO_MAP_KEY: Partial<Record<DeviceKind, keyof IndiDeviceMap>> = {
  mount: "mount",
  camera: "camera",
  filterWheel: "filterWheel",
  focuser: "focuser",
  rotator: "rotator",
  dome: "dome",
  flatPanel: "flatPanel",
  weather: "weather",
  safetyMonitor: "safetyMonitor",
};

const matchesDeviceKind = (kind: DeviceKind, props: ReadonlyMap<string, IndiVector>): boolean => {
  switch (kind) {
    case "mount":
      return (
        props.has("EQUATORIAL_EOD_COORD") ||
        props.has("EQUATORIAL_COORD") ||
        props.has("TELESCOPE_PARK")
      );
    case "camera":
      return props.has("CCD_EXPOSURE") || props.has("CCD_TEMPERATURE");
    case "filterWheel":
      return props.has("FILTER_SLOT");
    case "focuser":
      return props.has("ABS_FOCUS_POSITION");
    case "rotator":
      return props.has("ABS_ROTATOR_ANGLE");
    case "dome":
      return props.has("DOME_SHUTTER") || props.has("DOME_PARK");
    case "flatPanel":
      return props.has("CAP_PARK") || props.has("FLAT_LIGHT_CONTROL");
    case "weather":
      return props.has("WEATHER_STATUS");
    case "safetyMonitor":
      return props.has("SAFETY") || props.has("WEATHER_STATUS");
    default:
      return false;
  }
};

export const make = Effect.fn("IndiDriver.make")(function* (options: IndiDriverOptions) {
  const host = options.host.trim() || "127.0.0.1";
  const port = options.port ?? 7624;
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  const settleMs = options.settleMs ?? 120;

  const registry = new Map<string, Map<string, IndiVector>>();
  let socket: NodeNet.Socket | undefined;
  let connectPromise: Promise<NodeNet.Socket> | undefined;

  const applyEvent = (event: IndiEvent) => {
    if (event._tag === "DeleteProperty") {
      if (event.name === undefined) {
        registry.delete(event.device);
      } else {
        registry.get(event.device)?.delete(event.name);
      }
      return;
    }

    const { vector } = event;
    let props = registry.get(vector.device);
    if (props === undefined) {
      props = new Map<string, IndiVector>();
      registry.set(vector.device, props);
    }

    const existing = props.get(vector.name);
    if (event.isDef || existing === undefined || existing.kind !== vector.kind) {
      props.set(vector.name, vector);
      return;
    }

    // Merge `<set*Vector>` updates into `<def*Vector>` so item labels/min/max remain intact.
    if (existing.kind === "Switch" && vector.kind === "Switch") {
      const updates = new Map(vector.items.map((item) => [item.name, item.value]));
      props.set(vector.name, {
        ...existing,
        state: vector.state,
        items: existing.items.map((item) => {
          const nextValue = updates.get(item.name);
          return nextValue === undefined ? item : { ...item, value: nextValue };
        }),
      });
    } else if (existing.kind === "Number" && vector.kind === "Number") {
      const updates = new Map(vector.items.map((item) => [item.name, item.value]));
      props.set(vector.name, {
        ...existing,
        state: vector.state,
        items: existing.items.map((item) => {
          const nextValue = updates.get(item.name);
          return nextValue === undefined ? item : { ...item, value: nextValue };
        }),
      });
    } else if (existing.kind === "Text" && vector.kind === "Text") {
      const updates = new Map(vector.items.map((item) => [item.name, item.value]));
      props.set(vector.name, {
        ...existing,
        state: vector.state,
        items: existing.items.map((item) => {
          const nextValue = updates.get(item.name);
          return nextValue === undefined ? item : { ...item, value: nextValue };
        }),
      });
    } else if (existing.kind === "Light" && vector.kind === "Light") {
      const updates = new Map(vector.items.map((item) => [item.name, item.value]));
      props.set(vector.name, {
        ...existing,
        state: vector.state,
        items: existing.items.map((item) => {
          const nextValue = updates.get(item.name);
          return nextValue === undefined ? item : { ...item, value: nextValue };
        }),
      });
    }
  };

  const resetConnection = () => {
    if (socket !== undefined) {
      try {
        socket.destroy();
      } catch {
        // Ignore socket cleanup errors.
      }
      socket = undefined;
    }
    connectPromise = undefined;
  };

  const ensureConnectedAsync = async (operation: string): Promise<NodeNet.Socket> => {
    if (socket !== undefined && !socket.destroyed && socket.writable) {
      return socket;
    }
    if (connectPromise !== undefined) {
      return connectPromise;
    }

    connectPromise = new Promise<NodeNet.Socket>((resolve, reject) => {
      const parser = createIndiParser();
      const conn = NodeNet.createConnection({ host, port });
      conn.setEncoding("utf8");

      let settled = false;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;

      const clearTimers = () => {
        if (connectTimer !== undefined) clearTimeout(connectTimer);
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        if (maxWaitTimer !== undefined) clearTimeout(maxWaitTimer);
      };

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimers();
        socket = conn;
        connectPromise = undefined;
        resolve(conn);
      };

      const fail = (detail: string) => {
        if (settled) return;
        settled = true;
        clearTimers();
        connectPromise = undefined;
        try {
          conn.destroy();
        } catch {
          // Ignore destroy failure.
        }
        reject(
          new ObservatoryDriverError({
            operation,
            reason: "unreachable",
            detail,
          }),
        );
      };

      connectTimer = setTimeout(() => {
        fail(`INDI server at ${host}:${port} timed out.`);
      }, connectTimeoutMs);

      conn.once("connect", () => {
        if (connectTimer !== undefined) clearTimeout(connectTimer);
        conn.write(encodeGetProperties());
        conn.write(encodeEnableBlobNever());
        idleTimer = setTimeout(finish, settleMs);
        maxWaitTimer = setTimeout(finish, Math.max(settleMs * 6, 1_200));
      });

      conn.on("data", (chunk: string) => {
        for (const event of parser.push(chunk)) {
          applyEvent(event);
        }
        if (!settled) {
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          idleTimer = setTimeout(finish, settleMs);
        }
      });

      conn.on("error", (error) => {
        if (!settled) {
          fail(`INDI server at ${host}:${port} is unreachable (${error.message}).`);
        } else {
          resetConnection();
        }
      });

      conn.on("close", () => {
        if (!settled) {
          fail(`INDI server at ${host}:${port} closed the connection.`);
        } else {
          resetConnection();
        }
      });
    });

    return connectPromise;
  };

  const ensureConnected = (operation: string) =>
    Effect.tryPromise({
      try: () => ensureConnectedAsync(operation),
      catch: (error) =>
        error instanceof ObservatoryDriverError
          ? error
          : new ObservatoryDriverError({
              operation,
              reason: "unreachable",
              detail: String(error),
            }),
    });

  const sendXml = Effect.fn("IndiDriver.sendXml")(function* (operation: string, xml: string) {
    const conn = yield* ensureConnected(operation);
    yield* Effect.tryPromise({
      try: () =>
        new Promise<void>((resolve, reject) => {
          conn.write(xml, "utf8", (error) => (error ? reject(error) : resolve()));
        }),
      catch: (error) => {
        resetConnection();
        return new ObservatoryDriverError({
          operation,
          reason: "unreachable",
          detail: `Failed sending command to INDI (${String(error)})`,
        });
      },
    });
  });

  const resolveDevices = (): ReadonlyMap<DeviceKind, string> => {
    const mapped = new Map<DeviceKind, string>();
    for (const kind of DEVICE_KINDS) {
      const mapKey = KIND_TO_MAP_KEY[kind];
      const override = mapKey ? options.devices?.[mapKey]?.trim() : undefined;
      if (override) {
        mapped.set(kind, override);
        continue;
      }
      for (const [deviceName, props] of registry.entries()) {
        if (matchesDeviceKind(kind, props)) {
          mapped.set(kind, deviceName);
          break;
        }
      }
    }
    return mapped;
  };

  const getVector = (device: string | undefined, propName: string): IndiVector | undefined =>
    device === undefined ? undefined : registry.get(device)?.get(propName);

  const getSwitch = (device: string | undefined, propName: string, itemName: string): boolean => {
    const vec = getVector(device, propName);
    if (vec?.kind !== "Switch") return false;
    return vec.items.some((item) => item.name === itemName && item.value === "On");
  };

  const getNumber = (
    device: string | undefined,
    propName: string,
    itemName: string,
  ): { readonly value: number; readonly min?: number; readonly max?: number } | undefined => {
    const vec = getVector(device, propName);
    if (vec?.kind !== "Number") return undefined;
    const found = vec.items.find((item) => item.name === itemName);
    return found === undefined
      ? undefined
      : {
          value: found.value,
          ...(found.min === undefined ? {} : { min: found.min }),
          ...(found.max === undefined ? {} : { max: found.max }),
        };
  };

  const requireMappedDevice = (kind: DeviceKind, operation: string) =>
    Effect.suspend(() => {
      const device = resolveDevices().get(kind);
      if (device === undefined || !registry.has(device)) {
        return Effect.fail(
          new ObservatoryDriverError({
            operation,
            reason: "notConfigured",
            detail: `No INDI ${kind} device is present.`,
          }),
        );
      }
      return Effect.succeed(device);
    });

  const requireVector = (device: string, propName: string, operation: string) =>
    Effect.suspend(() => {
      const vec = getVector(device, propName);
      if (vec === undefined) {
        return Effect.fail(
          new ObservatoryDriverError({
            operation,
            reason: "refused",
            detail: `INDI device "${device}" does not expose ${propName}.`,
          }),
        );
      }
      return Effect.succeed(vec);
    });

  const ping = ensureConnected("ping INDI").pipe(Effect.asVoid);

  const status: Effect.Effect<ObservatoryStatus, ObservatoryDriverError> = Effect.gen(
    function* () {
      yield* ensureConnected("status");
      const mapped = resolveDevices();

      const deviceStates: DeviceState[] = DEVICE_KINDS.map((kind) => {
        const deviceName = mapped.get(kind);
        if (deviceName === undefined || !registry.has(deviceName)) {
          return { kind, connected: false, name: "" };
        }
        return {
          kind,
          connected: getSwitch(deviceName, "CONNECTION", "CONNECT"),
          name: deviceName,
        };
      });

      const isConnected = (kind: DeviceKind) =>
        deviceStates.some((state) => state.kind === kind && state.connected);

      const mountDev = mapped.get("mount");
      const mountConnected = isConnected("mount");
      const eqVec =
        getVector(mountDev, "EQUATORIAL_EOD_COORD") ?? getVector(mountDev, "EQUATORIAL_COORD");
      const raHours =
        getNumber(mountDev, "EQUATORIAL_EOD_COORD", "RA")?.value ??
        getNumber(mountDev, "EQUATORIAL_COORD", "RA")?.value ??
        0;
      const decDeg =
        getNumber(mountDev, "EQUATORIAL_EOD_COORD", "DEC")?.value ??
        getNumber(mountDev, "EQUATORIAL_COORD", "DEC")?.value ??
        0;
      const altDeg = getNumber(mountDev, "HORIZONTAL_COORD", "ALT")?.value ?? 0;
      const azDeg = getNumber(mountDev, "HORIZONTAL_COORD", "AZ")?.value ?? 0;
      const sideOfPier: ObservatoryStatus["mount"]["sideOfPier"] = getSwitch(
        mountDev,
        "TELESCOPE_PIER_SIDE",
        "PIER_EAST",
      )
        ? "east"
        : getSwitch(mountDev, "TELESCOPE_PIER_SIDE", "PIER_WEST")
          ? "west"
          : "unknown";
      const lat = getNumber(mountDev, "GEOGRAPHIC_COORD", "LAT")?.value;
      const lon = getNumber(mountDev, "GEOGRAPHIC_COORD", "LONG")?.value;
      const elev = getNumber(mountDev, "GEOGRAPHIC_COORD", "ELEV")?.value ?? 0;
      const site =
        mountConnected && lat !== undefined && lon !== undefined && (lat !== 0 || lon !== 0)
          ? { latitudeDeg: lat, longitudeDeg: lon, elevationM: elev }
          : undefined;

      const cameraDev = mapped.get("camera");
      const cameraConnected = isConnected("camera");
      const expVec = getVector(cameraDev, "CCD_EXPOSURE");
      const tempVal = getNumber(cameraDev, "CCD_TEMPERATURE", "CCD_TEMPERATURE_VALUE")?.value;
      const coolerVec = getVector(cameraDev, "CCD_COOLER");
      const coolerOn =
        coolerVec?.kind === "Switch" ? getSwitch(cameraDev, "CCD_COOLER", "COOLER_ON") : undefined;
      const ccdWidth = getNumber(cameraDev, "CCD_INFO", "CCD_MAX_X")?.value;
      const ccdHeight = getNumber(cameraDev, "CCD_INFO", "CCD_MAX_Y")?.value;
      const ccdPixel =
        getNumber(cameraDev, "CCD_INFO", "CCD_PIXEL_SIZE")?.value ??
        getNumber(cameraDev, "CCD_INFO", "CCD_PIXEL_SIZE_X")?.value;
      const focalLengthMm = getNumber(mountDev, "TELESCOPE_INFO", "TELESCOPE_FOCAL_LENGTH")?.value;

      const wheelDev = mapped.get("filterWheel");
      const wheelConnected = isConnected("filterWheel");
      const filterNamesVec = getVector(wheelDev, "FILTER_NAME");
      const filters =
        wheelConnected && filterNamesVec?.kind === "Text"
          ? filterNamesVec.items.map((item) => item.value)
          : [];
      const filterSlot = getNumber(wheelDev, "FILTER_SLOT", "FILTER_SLOT_VALUE")?.value;
      const currentFilter =
        wheelConnected &&
        filterSlot !== undefined &&
        filterSlot >= 1 &&
        filterSlot <= filters.length
          ? filters[Math.round(filterSlot) - 1]
          : undefined;

      const focuserDev = mapped.get("focuser");
      const focuserConnected = isConnected("focuser");
      const focuserPos = getNumber(focuserDev, "ABS_FOCUS_POSITION", "FOCUS_ABSOLUTE_POSITION");
      const focuserVec = getVector(focuserDev, "ABS_FOCUS_POSITION");

      const flatDev = mapped.get("flatPanel");
      const flatConnected = isConnected("flatPanel");
      const capVec = getVector(flatDev, "CAP_PARK");
      const flatLightVec = getVector(flatDev, "FLAT_LIGHT_CONTROL");
      const flatIntensity = getNumber(
        flatDev,
        "FLAT_LIGHT_INTENSITY",
        "FLAT_LIGHT_INTENSITY_VALUE",
      );

      const safetyDev = mapped.get("safetyMonitor");
      const safetyConnected = isConnected("safetyMonitor");
      const safetyVec = getVector(safetyDev, "SAFETY");
      const weatherVec = getVector(safetyDev, "WEATHER_STATUS");
      const safe = !safetyConnected
        ? undefined
        : safetyVec?.kind === "Switch"
          ? getSwitch(safetyDev, "SAFETY", "SAFE")
          : safetyVec !== undefined
            ? safetyVec.state === "Ok"
            : weatherVec !== undefined
              ? weatherVec.state !== "Alert"
              : undefined;

      return {
        driver: "INDI",
        capabilities: INDI_CAPABILITIES,
        devices: deviceStates,
        site,
        mount: {
          connected: mountConnected,
          raDeg: raHours * 15,
          decDeg,
          altitudeDeg: altDeg,
          azimuthDeg: azDeg,
          sideOfPier,
          parked: getSwitch(mountDev, "TELESCOPE_PARK", "PARK"),
          tracking: getSwitch(mountDev, "TELESCOPE_TRACK_STATE", "TRACK_ON"),
          slewing: eqVec?.state === "Busy",
        },
        camera: {
          connected: cameraConnected,
          name: cameraDev ?? "",
          temperatureC: tempVal,
          ...(coolerOn === undefined ? {} : { coolerOn }),
          canSetTemperature: getVector(cameraDev, "CCD_TEMPERATURE") !== undefined,
          exposing: expVec?.state === "Busy",
        },
        filters,
        ...(currentFilter === undefined ? {} : { currentFilter }),
        ...(flatConnected && (capVec !== undefined || flatLightVec !== undefined)
          ? {
              flatPanel: {
                coverState: getSwitch(flatDev, "CAP_PARK", "UNPARK")
                  ? ("open" as const)
                  : getSwitch(flatDev, "CAP_PARK", "PARK")
                    ? ("closed" as const)
                    : ("unknown" as const),
                lightOn: getSwitch(flatDev, "FLAT_LIGHT_CONTROL", "FLAT_LIGHT_ON"),
                brightness: flatIntensity?.value ?? 0,
                minBrightness: flatIntensity?.min ?? 0,
                maxBrightness: flatIntensity?.max ?? 255,
                supportsOpenClose: capVec !== undefined,
                supportsOnOff: flatLightVec !== undefined,
              },
            }
          : {}),
        ...(focuserConnected && focuserPos !== undefined
          ? {
              focuser: {
                position: Math.round(focuserPos.value),
                moving: focuserVec?.state === "Busy",
              },
            }
          : {}),
        safe,
        sequence: undefined,
        recentImages: [],
        optics:
          cameraConnected &&
          ccdWidth !== undefined &&
          ccdWidth > 0 &&
          ccdHeight !== undefined &&
          ccdHeight > 0 &&
          ccdPixel !== undefined &&
          ccdPixel > 0 &&
          focalLengthMm !== undefined &&
          focalLengthMm > 0
            ? {
                widthPx: ccdWidth,
                heightPx: ccdHeight,
                pixelSizeUm: ccdPixel,
                focalLengthMm,
              }
            : undefined,
      } satisfies ObservatoryStatus;
    },
  );

  const mount = Effect.fn("IndiDriver.mount")(function* (action: MountAction) {
    yield* ensureConnected(`mount ${action.action}`);
    const device = yield* requireMappedDevice("mount", `mount ${action.action}`);
    switch (action.action) {
      case "home":
        yield* requireVector(device, "TELESCOPE_HOME", "home mount");
        yield* sendXml(
          "home mount",
          encodeNewSwitchVector(device, "TELESCOPE_HOME", { FIND: "On" }),
        );
        return "Mount homing.";
      case "park":
        yield* requireVector(device, "TELESCOPE_PARK", "park mount");
        yield* sendXml(
          "park mount",
          encodeNewSwitchVector(device, "TELESCOPE_PARK", { PARK: "On", UNPARK: "Off" }),
        );
        return "Mount parked.";
      case "unpark":
        yield* requireVector(device, "TELESCOPE_PARK", "unpark mount");
        yield* sendXml(
          "unpark mount",
          encodeNewSwitchVector(device, "TELESCOPE_PARK", { PARK: "Off", UNPARK: "On" }),
        );
        return "Mount unparked.";
      case "stop":
        yield* requireVector(device, "TELESCOPE_ABORT_MOTION", "stop mount");
        yield* sendXml(
          "stop mount",
          encodeNewSwitchVector(device, "TELESCOPE_ABORT_MOTION", { ABORT: "On" }),
        );
        return "Mount stopped.";
      case "slew": {
        const coordProp = getVector(device, "EQUATORIAL_EOD_COORD")
          ? "EQUATORIAL_EOD_COORD"
          : "EQUATORIAL_COORD";
        yield* requireVector(device, coordProp, "slew mount");
        if (getVector(device, "ON_COORD_SET") !== undefined) {
          yield* sendXml(
            "set slew mode",
            encodeNewSwitchVector(device, "ON_COORD_SET", { TRACK: "On" }),
          );
        }
        yield* sendXml(
          "slew mount",
          encodeNewNumberVector(device, coordProp, {
            RA: (action.target.raDeg % 360) / 15,
            DEC: action.target.decDeg,
          }),
        );
        return `Slewing to ${action.target.name}.`;
      }
    }
  });

  const equipment = Effect.fn("IndiDriver.equipment")(function* (action: EquipmentAction) {
    yield* ensureConnected(`equipment ${action.target}`);
    switch (action.target) {
      case "device": {
        const device = yield* requireMappedDevice(action.kind, `${action.action} ${action.kind}`);
        const switches: Record<string, "On" | "Off"> =
          action.action === "connect"
            ? { CONNECT: "On", DISCONNECT: "Off" }
            : { CONNECT: "Off", DISCONNECT: "On" };
        yield* sendXml(
          `${action.action} ${action.kind}`,
          encodeNewSwitchVector(device, "CONNECTION", switches),
        );
        return action.action === "connect" ? "Connected." : "Disconnected.";
      }
      case "mount": {
        const device = yield* requireMappedDevice("mount", `mount ${action.action}`);
        if (action.action === "trackingOn" || action.action === "trackingOff") {
          yield* requireVector(device, "TELESCOPE_TRACK_STATE", "set tracking");
          yield* sendXml(
            "set tracking",
            encodeNewSwitchVector(
              device,
              "TELESCOPE_TRACK_STATE",
              action.action === "trackingOn"
                ? { TRACK_ON: "On", TRACK_OFF: "Off" }
                : { TRACK_ON: "Off", TRACK_OFF: "On" },
            ),
          );
          return action.action === "trackingOn" ? "Tracking enabled." : "Tracking stopped.";
        }
        return yield* mount({ action: action.action });
      }
      case "camera": {
        const device = yield* requireMappedDevice("camera", `camera ${action.action}`);
        switch (action.action) {
          case "capture":
            if (action.gain !== undefined && getVector(device, "CCD_GAIN") !== undefined) {
              yield* sendXml(
                "set camera gain",
                encodeNewNumberVector(device, "CCD_GAIN", { GAIN: action.gain }),
              );
            }
            yield* requireVector(device, "CCD_EXPOSURE", "start exposure");
            yield* sendXml(
              "start exposure",
              encodeNewNumberVector(device, "CCD_EXPOSURE", {
                CCD_EXPOSURE_VALUE: action.durationSec,
              }),
            );
            return `Started ${action.durationSec}s exposure.`;
          case "abort":
            yield* requireVector(device, "CCD_ABORT_EXPOSURE", "abort exposure");
            yield* sendXml(
              "abort exposure",
              encodeNewSwitchVector(device, "CCD_ABORT_EXPOSURE", { ABORT: "On" }),
            );
            return "Exposure aborted.";
          case "cool":
            if (getVector(device, "CCD_COOLER") !== undefined) {
              yield* sendXml(
                "enable cooler",
                encodeNewSwitchVector(device, "CCD_COOLER", { COOLER_ON: "On", COOLER_OFF: "Off" }),
              );
            }
            yield* requireVector(device, "CCD_TEMPERATURE", "cool camera");
            yield* sendXml(
              "cool camera",
              encodeNewNumberVector(device, "CCD_TEMPERATURE", {
                CCD_TEMPERATURE_VALUE: action.temperatureC,
              }),
            );
            return `Cooling camera to ${action.temperatureC}°C.`;
          case "warm":
            yield* requireVector(device, "CCD_COOLER", "warm camera");
            yield* sendXml(
              "warm camera",
              encodeNewSwitchVector(device, "CCD_COOLER", { COOLER_ON: "Off", COOLER_OFF: "On" }),
            );
            return "Camera cooler disabled.";
        }
      }
      case "filterWheel": {
        const device = yield* requireMappedDevice("filterWheel", "select filter");
        yield* requireVector(device, "FILTER_SLOT", "select filter");
        const namesVec = getVector(device, "FILTER_NAME");
        const names = namesVec?.kind === "Text" ? namesVec.items.map((item) => item.value) : [];
        const slotIndex = names.indexOf(action.filter);
        if (slotIndex === -1) {
          return yield* new ObservatoryDriverError({
            operation: "change filter",
            reason: "refused",
            detail: `INDI filter wheel has no "${action.filter}". Available: ${names.join(", ") || "none"}.`,
          });
        }
        yield* sendXml(
          "change filter",
          encodeNewNumberVector(device, "FILTER_SLOT", { FILTER_SLOT_VALUE: slotIndex + 1 }),
        );
        return `Selected filter ${action.filter}.`;
      }
      case "focuser": {
        const device = yield* requireMappedDevice("focuser", `focuser ${action.action}`);
        if (action.action === "move") {
          yield* requireVector(device, "ABS_FOCUS_POSITION", "move focuser");
          yield* sendXml(
            "move focuser",
            encodeNewNumberVector(device, "ABS_FOCUS_POSITION", {
              FOCUS_ABSOLUTE_POSITION: action.position,
            }),
          );
          return `Moving focuser to ${action.position}.`;
        }
        if (action.action === "stop") {
          yield* requireVector(device, "FOCUS_ABORT_MOTION", "stop focuser");
          yield* sendXml(
            "stop focuser",
            encodeNewSwitchVector(device, "FOCUS_ABORT_MOTION", { ABORT: "On" }),
          );
          return "Focuser stopped.";
        }
        return yield* new ObservatoryDriverError({
          operation: action.action,
          reason: "refused",
          detail: "INDI focusers expose manual moves only; autofocus requires a sequencer.",
        });
      }
      case "flatPanel": {
        const device = yield* requireMappedDevice("flatPanel", `flat panel ${action.action}`);
        switch (action.action) {
          case "openCover":
            yield* requireVector(device, "CAP_PARK", "open cover");
            yield* sendXml(
              "open cover",
              encodeNewSwitchVector(device, "CAP_PARK", { UNPARK: "On", PARK: "Off" }),
            );
            return "Opening flat cover.";
          case "closeCover":
            yield* requireVector(device, "CAP_PARK", "close cover");
            yield* sendXml(
              "close cover",
              encodeNewSwitchVector(device, "CAP_PARK", { UNPARK: "Off", PARK: "On" }),
            );
            return "Closing flat cover.";
          case "lightOn":
            yield* requireVector(device, "FLAT_LIGHT_CONTROL", "flat light on");
            yield* sendXml(
              "flat light on",
              encodeNewSwitchVector(device, "FLAT_LIGHT_CONTROL", {
                FLAT_LIGHT_ON: "On",
                FLAT_LIGHT_OFF: "Off",
              }),
            );
            return "Flat light on.";
          case "lightOff":
            yield* requireVector(device, "FLAT_LIGHT_CONTROL", "flat light off");
            yield* sendXml(
              "flat light off",
              encodeNewSwitchVector(device, "FLAT_LIGHT_CONTROL", {
                FLAT_LIGHT_ON: "Off",
                FLAT_LIGHT_OFF: "On",
              }),
            );
            return "Flat light off.";
          case "setBrightness":
            yield* requireVector(device, "FLAT_LIGHT_INTENSITY", "set brightness");
            yield* sendXml(
              "set brightness",
              encodeNewNumberVector(device, "FLAT_LIGHT_INTENSITY", {
                FLAT_LIGHT_INTENSITY_VALUE: action.brightness,
              }),
            );
            return `Flat brightness set to ${action.brightness}.`;
        }
      }
      case "dome": {
        const device = yield* requireMappedDevice("dome", `dome ${action.action}`);
        switch (action.action) {
          case "open":
            yield* requireVector(device, "DOME_SHUTTER", "open dome");
            yield* sendXml(
              "open dome",
              encodeNewSwitchVector(device, "DOME_SHUTTER", {
                SHUTTER_OPEN: "On",
                SHUTTER_CLOSE: "Off",
              }),
            );
            return "Opening dome.";
          case "close":
            yield* requireVector(device, "DOME_SHUTTER", "close dome");
            yield* sendXml(
              "close dome",
              encodeNewSwitchVector(device, "DOME_SHUTTER", {
                SHUTTER_OPEN: "Off",
                SHUTTER_CLOSE: "On",
              }),
            );
            return "Closing dome.";
          case "park":
            yield* requireVector(device, "DOME_PARK", "park dome");
            yield* sendXml(
              "park dome",
              encodeNewSwitchVector(device, "DOME_PARK", { PARK: "On", UNPARK: "Off" }),
            );
            return "Parking dome.";
          case "stop":
            yield* requireVector(device, "DOME_ABORT_MOTION", "stop dome");
            yield* sendXml(
              "stop dome",
              encodeNewSwitchVector(device, "DOME_ABORT_MOTION", { ABORT: "On" }),
            );
            return "Dome stopped.";
          case "home":
            return yield* new ObservatoryDriverError({
              operation: "home dome",
              reason: "refused",
              detail: "INDI dome drivers do not expose a standard home switch.",
            });
        }
      }
      case "guider":
        return yield* new ObservatoryDriverError({
          operation: `guider ${action.action}`,
          reason: "refused",
          detail: "INDI does not control an external guider directly.",
        });
    }
  });

  const unsupportedOperation = (operation: string) =>
    Effect.fail(
      new ObservatoryDriverError({
        operation,
        reason: "refused",
        detail: `INDI does not support ${operation}.`,
      }),
    );

  return ObservatoryDriver.of({
    name: "INDI",
    capabilities: INDI_CAPABILITIES,
    ping,
    status,
    mount,
    equipment,
    readSequence: unsupportedOperation("reading sequences"),
    loadSequence: () => unsupportedOperation("loading sequences"),
    image: () => unsupportedOperation("reading image previews"),
    guiding: Effect.succeed(undefined),
    runSequence: (action) => unsupportedOperation(`${action}ing sequences`),
    dispose: Effect.sync(() => resetConnection()),
  });
});
