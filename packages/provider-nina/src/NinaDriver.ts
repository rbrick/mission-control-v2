import {
  type DeviceKind,
  type DeviceState,
  type EquipmentAction,
  type MountAction,
  ObservatoryDriver,
  ObservatoryDriverError,
  type ObservatoryCapabilities,
  type ObservatoryStatus,
} from "@mission-control/core/driver";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { guidingHistory, imageSummary, sequenceActivity } from "./NinaActivity.ts";
import { toNinaSequenceJson } from "./NinaSequence.ts";

/** Enough frames to see focus drift and browse session history without reading a whole night's list into status. */
const RECENT_IMAGES = 24;
const NINA_CAPABILITIES: ObservatoryCapabilities = {
  manualControl: true,
  sequencing: true,
  guiding: true,
  imaging: true,
  profiles: true,
  launch: true,
};

const PREVIEW_TARGET_WIDTH_PX = 800;

/** Scales full-frame astrophotography previews down near 800 px wide for fast NINA rendering. */
export function previewScaleForSensorWidth(widthPx: number | undefined): number {
  if (widthPx === undefined || !Number.isFinite(widthPx) || widthPx <= 0) return 0.15;
  return Math.min(
    0.5,
    Math.max(0.1, Math.round((PREVIEW_TARGET_WIDTH_PX / widthPx) * 1000) / 1000),
  );
}

/** Every Advanced API v2 response, success or not, comes in this envelope. */
const Envelope = Schema.Struct({
  Response: Schema.Unknown,
  Error: Schema.optional(Schema.String),
  Success: Schema.Boolean,
});

const Device = { Connected: Schema.Boolean, Name: Schema.optional(Schema.String) };

// Drivers that cannot compute a value leave it null or "NaN" (seen for Altitude); read those as 0.
const Reading = Schema.optional(Schema.Unknown);
const MountInfo = Schema.Struct({
  ...Device,
  // ASCOM's ITelescope units, which NINA passes through: RA in hours, the rest in degrees.
  RightAscension: Reading,
  Declination: Reading,
  Altitude: Reading,
  Azimuth: Reading,
  SiteLatitude: Reading,
  SiteLongitude: Reading,
  SiteElevation: Reading,
  SideOfPier: Schema.optional(Schema.NullOr(Schema.String)),
  AtPark: Reading,
  TrackingEnabled: Reading,
  Slewing: Reading,
});

const optionalReading = (value: unknown): number | undefined => {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
};

const reading = (value: unknown): number => optionalReading(value) ?? 0;

const CameraInfo = Schema.Struct({
  ...Device,
  XSize: Schema.optional(Schema.Number),
  YSize: Schema.optional(Schema.Number),
  PixelSize: Schema.optional(Schema.Number),
  Temperature: Schema.optional(Schema.Number),
  TargetTemp: Reading,
  CoolerOn: Schema.optional(Schema.Boolean),
  CanSetTemperature: Schema.optional(Schema.Boolean),
  IsExposing: Schema.optional(Schema.Boolean),
});

const FilterWheelInfo = Schema.Struct({
  ...Device,
  SelectedFilter: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        Name: Schema.optional(Schema.NullOr(Schema.String)),
        Id: Schema.optional(Schema.NullOr(Schema.Int)),
      }),
    ),
  ),
  AvailableFilters: Schema.optional(
    Schema.Array(
      Schema.Struct({
        Name: Schema.String,
        Id: Schema.optional(Schema.Int),
      }),
    ),
  ),
});

const FlatPanelInfo = Schema.Struct({
  ...Device,
  CoverState: Schema.optional(Schema.NullOr(Schema.String)),
  LightOn: Schema.optional(Schema.NullOr(Schema.Boolean)),
  Brightness: Reading,
  MinBrightness: Reading,
  MaxBrightness: Reading,
  SupportsOpenClose: Schema.optional(Schema.NullOr(Schema.Boolean)),
  SupportsOnOff: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const FocuserInfo = Schema.Struct({
  ...Device,
  Position: Reading,
  IsMoving: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

const SafetyMonitorInfo = Schema.Struct({ ...Device, IsSafe: Schema.optional(Schema.Boolean) });
const DeviceInfo = Schema.Struct(Device);
const isObservatoryDriverError = Schema.is(ObservatoryDriverError);

const DEVICE_ROUTE_SLUGS: Record<DeviceKind, string> = {
  mount: "mount",
  camera: "camera",
  filterWheel: "filterwheel",
  focuser: "focuser",
  rotator: "rotator",
  guider: "guider",
  dome: "dome",
  flatPanel: "flatdevice",
  switch: "switch",
  weather: "weather",
  safetyMonitor: "safetymonitor",
};

/** Devices read only for their connection state, by Advanced API equipment path. */
const OTHER_DEVICES: ReadonlyArray<readonly [DeviceKind, string]> = [
  ["rotator", "rotator"],
  ["guider", "guider"],
  ["dome", "dome"],
  ["switch", "switch"],
  ["weather", "weather"],
];

export const make = Effect.fn("NinaDriver.make")(function* (baseUrl: string) {
  const http = yield* HttpClient.HttpClient;
  const root = `${baseUrl.replace(/\/+$/, "")}/v2/api`;
  let sensorWidthPx: number | undefined;

  const send = (operation: string, request: HttpClientRequest.HttpClientRequest) =>
    http.execute(request).pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError(
        (error) =>
          new ObservatoryDriverError({
            operation,
            reason: "unreachable",
            detail: `NINA did not answer at ${baseUrl} (${String(error)})`,
          }),
      ),
      // NINA reports refusals (mount parked, sequence running) as 4xx with an envelope.
      Effect.flatMap((response) =>
        HttpClientResponse.schemaBodyJson(Envelope)(response).pipe(
          Effect.mapError(
            () =>
              new ObservatoryDriverError({
                operation,
                reason: "unreachable",
                detail: `NINA answered HTTP ${response.status} without an Advanced API body. Is the Advanced API plugin installed and on v2?`,
              }),
          ),
        ),
      ),
      Effect.flatMap((envelope) =>
        envelope.Success
          ? Effect.succeed(envelope.Response)
          : Effect.fail(
              new ObservatoryDriverError({
                operation,
                reason: "refused",
                detail: envelope.Error || "NINA refused the request",
              }),
            ),
      ),
    );

  const call = (
    operation: string,
    path: string,
    params: Record<string, string | number | boolean> = {},
  ) =>
    send(
      operation,
      HttpClientRequest.get(`${root}${path}`).pipe(HttpClientRequest.setUrlParams(params)),
    );

  const read = <A, I>(operation: string, path: string, schema: Schema.Codec<A, I>) =>
    call(operation, path).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(schema)),
      Effect.mapError((error) =>
        isObservatoryDriverError(error)
          ? error
          : new ObservatoryDriverError({
              operation,
              reason: "unreachable",
              detail: `Unexpected response shape from ${path}: ${String(error)}`,
            }),
      ),
    );

  // An older plugin without a secondary equipment route should not hide the devices it does report.
  const readOptional = <A, I>(path: string, schema: Schema.Codec<A, I>, fallback: A) =>
    read("status", path, schema).pipe(
      Effect.catchTags({
        ObservatoryDriverError: (error) =>
          error.reason === "unreachable" && error.detail.startsWith("NINA did not answer")
            ? Effect.fail(error)
            : Effect.succeed(fallback),
      }),
    );

  const recentImages = call("read images", "/image-history", { all: true }).pipe(
    Effect.map((history) =>
      Array.isArray(history)
        ? history.flatMap((entry, index) => imageSummary(index, entry) ?? []).slice(-RECENT_IMAGES)
        : [],
    ),
  );

  /**
   * From the active profile: the telescope's focal length (the camera reports its sensor) and
   * the observatory's location, which stands in for the mount's while it is disconnected.
   */
  const profileFacts = call("read profile", "/profile/show", { active: true }).pipe(
    Effect.map((profile) => {
      const section = (name: string): Record<string, unknown> => {
        const value =
          typeof profile === "object" && profile !== null
            ? (profile as Record<string, unknown>)[name]
            : undefined;
        return typeof value === "object" && value !== null
          ? (value as Record<string, unknown>)
          : {};
      };
      const number = (value: unknown) =>
        typeof value === "number" && Number.isFinite(value) ? value : undefined;
      const focalLengthMm = number(section("TelescopeSettings")["FocalLength"]);
      const astrometry = section("AstrometrySettings");
      const latitudeDeg = number(astrometry["Latitude"]);
      const longitudeDeg = number(astrometry["Longitude"]);
      return {
        focalLengthMm: focalLengthMm !== undefined && focalLengthMm > 0 ? focalLengthMm : undefined,
        // NINA's default profile leaves both at 0, which is no real site.
        site:
          latitudeDeg !== undefined &&
          longitudeDeg !== undefined &&
          (latitudeDeg !== 0 || longitudeDeg !== 0)
            ? {
                latitudeDeg,
                longitudeDeg,
                elevationM: number(astrometry["Elevation"]) ?? 0,
              }
            : undefined,
      };
    }),
  );

  const status = Effect.all(
    {
      mount: read("status", "/equipment/mount/info", MountInfo),
      camera: read("status", "/equipment/camera/info", CameraInfo),
      filterWheel: read("status", "/equipment/filterwheel/info", FilterWheelInfo),
      focuser: readOptional("/equipment/focuser/info", FocuserInfo, { Connected: false }),
      flatPanel: readOptional("/equipment/flatdevice/info", FlatPanelInfo, { Connected: false }),
      safety: read("status", "/equipment/safetymonitor/info", SafetyMonitorInfo),
      others: Effect.forEach(
        OTHER_DEVICES,
        ([kind, path]) =>
          readOptional(`/equipment/${path}/info`, DeviceInfo, { Connected: false }).pipe(
            Effect.map((info): DeviceState => ({
              kind,
              connected: info.Connected,
              name: info.Name ?? "",
            })),
          ),
        { concurrency: "unbounded" },
      ),
      // Neither is worth failing status over: the sequencer may be uninitialized or no frame taken.
      sequence: call("read sequence", "/sequence/json").pipe(
        Effect.map(sequenceActivity),
        Effect.orElseSucceed(() => undefined),
      ),
      recentImages: recentImages.pipe(Effect.orElseSucceed(() => [])),
      profile: profileFacts.pipe(
        Effect.orElseSucceed(() => ({ focalLengthMm: undefined, site: undefined })),
      ),
    },
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map(
      ({
        mount,
        camera,
        filterWheel,
        focuser,
        flatPanel,
        safety,
        others,
        sequence,
        recentImages,
        profile,
      }): ObservatoryStatus => {
        const focalLengthMm = profile.focalLengthMm;
        if (camera.Connected && camera.XSize !== undefined && camera.XSize > 0) {
          sensorWidthPx = camera.XSize;
        }
        const targetTemperatureC = optionalReading(camera.TargetTemp);
        const currentFilter = filterWheel.Connected
          ? (filterWheel.SelectedFilter?.Name ?? undefined) || undefined
          : undefined;
        const focuserPosition = focuser.Connected ? optionalReading(focuser.Position) : undefined;
        return {
          driver: "NINA",
          capabilities: NINA_CAPABILITIES,
          devices: [
            { kind: "mount", connected: mount.Connected, name: mount.Name ?? "" },
            { kind: "camera", connected: camera.Connected, name: camera.Name ?? "" },
            {
              kind: "filterWheel",
              connected: filterWheel.Connected,
              name: filterWheel.Name ?? "",
            },
            { kind: "focuser", connected: focuser.Connected, name: focuser.Name ?? "" },
            { kind: "flatPanel", connected: flatPanel.Connected, name: flatPanel.Name ?? "" },
            ...others,
            { kind: "safetyMonitor", connected: safety.Connected, name: safety.Name ?? "" },
          ],
          site:
            mount.Connected && mount.SiteLatitude != null && mount.SiteLongitude != null
              ? {
                  latitudeDeg: reading(mount.SiteLatitude),
                  longitudeDeg: reading(mount.SiteLongitude),
                  elevationM: reading(mount.SiteElevation),
                }
              : profile.site,
          mount: {
            connected: mount.Connected,
            raDeg: reading(mount.RightAscension) * 15,
            decDeg: reading(mount.Declination),
            altitudeDeg: reading(mount.Altitude),
            azimuthDeg: reading(mount.Azimuth),
            sideOfPier:
              mount.SideOfPier === "pierEast"
                ? "east"
                : mount.SideOfPier === "pierWest"
                  ? "west"
                  : "unknown",
            parked: mount.AtPark === true,
            tracking: mount.TrackingEnabled === true,
            slewing: mount.Slewing === true,
          },
          camera: {
            connected: camera.Connected,
            name: camera.Name ?? "",
            temperatureC: camera.Temperature,
            ...(targetTemperatureC === undefined ? {} : { targetTemperatureC }),
            ...(camera.CoolerOn === undefined ? {} : { coolerOn: camera.CoolerOn }),
            ...(camera.CanSetTemperature === undefined
              ? {}
              : { canSetTemperature: camera.CanSetTemperature }),
            exposing: camera.IsExposing ?? false,
          },
          filters: filterWheel.Connected
            ? (filterWheel.AvailableFilters ?? []).map((filter) => filter.Name)
            : [],
          ...(currentFilter === undefined ? {} : { currentFilter }),
          ...(flatPanel.Connected
            ? {
                flatPanel: {
                  coverState:
                    flatPanel.CoverState === "Open"
                      ? ("open" as const)
                      : flatPanel.CoverState === "Closed"
                        ? ("closed" as const)
                        : ("unknown" as const),
                  lightOn: flatPanel.LightOn === true,
                  brightness: reading(flatPanel.Brightness),
                  minBrightness: reading(flatPanel.MinBrightness),
                  maxBrightness: reading(flatPanel.MaxBrightness),
                  supportsOpenClose: flatPanel.SupportsOpenClose !== false,
                  supportsOnOff: flatPanel.SupportsOnOff !== false,
                },
              }
            : {}),
          ...(focuserPosition === undefined
            ? {}
            : {
                focuser: {
                  position: Math.round(focuserPosition),
                  moving: focuser.IsMoving === true,
                },
              }),
          safe: safety.Connected ? safety.IsSafe : undefined,
          sequence,
          recentImages,
          optics:
            camera.Connected &&
            camera.XSize !== undefined &&
            camera.YSize !== undefined &&
            camera.PixelSize !== undefined &&
            camera.PixelSize > 0 &&
            focalLengthMm !== undefined
              ? {
                  widthPx: camera.XSize,
                  heightPx: camera.YSize,
                  pixelSizeUm: camera.PixelSize,
                  focalLengthMm,
                }
              : undefined,
        };
      },
    ),
    Effect.withSpan("NinaDriver.status"),
  );

  const mount = (action: MountAction) => {
    switch (action.action) {
      case "home":
        return call("home mount", "/equipment/mount/home");
      case "park":
        return call("park", "/equipment/mount/park");
      case "unpark":
        return call("unpark", "/equipment/mount/unpark");
      case "stop":
        return call("stop slew", "/equipment/mount/slew/stop");
      case "slew":
        return call("slew", "/equipment/mount/slew", {
          ra: action.target.raDeg,
          dec: action.target.decDeg,
          center: action.center,
          waitForResult: false,
        });
    }
  };

  const runEquipment = Effect.fn("ObservatoryDriver.equipment")(function* (
    action: EquipmentAction,
  ) {
    switch (action.target) {
      case "device":
        return String(
          yield* call(
            `${action.action} ${action.kind}`,
            `/equipment/${DEVICE_ROUTE_SLUGS[action.kind]}/${action.action}`,
          ),
        );
      case "mount":
        if (action.action === "trackingOn") {
          return String(yield* call("enable tracking", "/equipment/mount/tracking", { mode: 0 }));
        }
        if (action.action === "trackingOff") {
          return String(yield* call("disable tracking", "/equipment/mount/tracking", { mode: 4 }));
        }
        return String(yield* mount({ action: action.action }));
      case "camera":
        switch (action.action) {
          case "capture":
            return String(
              yield* call("capture image", "/equipment/camera/capture", {
                duration: action.durationSec,
                waitForResult: false,
                omitImage: true,
                save: action.save ?? true,
                solve: action.solve ?? false,
                ...(action.gain === undefined ? {} : { gain: action.gain }),
              }),
            );
          case "abort":
            return String(yield* call("abort exposure", "/equipment/camera/abort-exposure"));
          case "cool":
            return String(
              yield* call("cool camera", "/equipment/camera/cool", {
                temperature: action.temperatureC,
                cancel: false,
                minutes: -1,
              }),
            );
          case "warm":
            return String(
              yield* call("warm camera", "/equipment/camera/warm", {
                cancel: false,
                minutes: -1,
              }),
            );
        }
      case "filterWheel": {
        const wheel = yield* read("read filters", "/equipment/filterwheel/info", FilterWheelInfo);
        const filters = (wheel.AvailableFilters ?? []).map((filter, index) => ({
          name: filter.Name,
          id: filter.Id ?? index,
        }));
        const slot = filters.find((candidate) => candidate.name === action.filter);
        if (slot === undefined) {
          return yield* new ObservatoryDriverError({
            operation: "change filter",
            reason: "refused",
            detail: `NINA's filter wheel has no ${action.filter}. Its filters: ${filters.map((candidate) => candidate.name).join(", ") || "none"}.`,
          });
        }
        return String(
          yield* call("change filter", "/equipment/filterwheel/change-filter", {
            filterId: slot.id,
          }),
        );
      }
      case "flatPanel":
        switch (action.action) {
          case "openCover":
            return String(
              yield* call("open flat panel cover", "/equipment/flatdevice/set-cover", {
                closed: false,
              }),
            );
          case "closeCover":
            return String(
              yield* call("close flat panel cover", "/equipment/flatdevice/set-cover", {
                closed: true,
              }),
            );
          case "lightOn":
            return String(
              yield* call("turn flat panel light on", "/equipment/flatdevice/set-light", {
                on: true,
              }),
            );
          case "lightOff":
            return String(
              yield* call("turn flat panel light off", "/equipment/flatdevice/set-light", {
                on: false,
              }),
            );
          case "setBrightness":
            return String(
              yield* call("set flat panel brightness", "/equipment/flatdevice/set-brightness", {
                brightness: action.brightness,
              }),
            );
        }
      case "focuser":
        switch (action.action) {
          case "autofocus":
            return String(
              yield* call("autofocus", "/equipment/focuser/auto-focus", { cancel: false }),
            );
          case "cancelAutofocus":
            return String(
              yield* call("cancel autofocus", "/equipment/focuser/auto-focus", { cancel: true }),
            );
          case "stop":
            return String(yield* call("stop focuser", "/equipment/focuser/stop-move"));
          case "move":
            return String(
              yield* call("move focuser", "/equipment/focuser/move", { position: action.position }),
            );
        }
      case "guider":
        return action.action === "start"
          ? String(
              yield* call("start guiding", "/equipment/guider/start", {
                calibrate: action.calibrate ?? false,
              }),
            )
          : String(yield* call("stop guiding", "/equipment/guider/stop"));
      case "dome":
        return String(yield* call(`${action.action} dome`, `/equipment/dome/${action.action}`));
    }
  });

  return ObservatoryDriver.of({
    name: "NINA",
    capabilities: NINA_CAPABILITIES,
    ping: read("ping", "/version", Schema.String).pipe(Effect.asVoid),
    status,
    mount: Effect.fn("ObservatoryDriver.mount")((action) => mount(action).pipe(Effect.map(String))),
    equipment: runEquipment,
    readSequence: call("read sequence", "/sequence/state"),
    guiding: read(
      "read guider",
      "/equipment/guider/info",
      Schema.Struct({ ...Device, State: Schema.optional(Schema.NullOr(Schema.String)) }),
    ).pipe(
      Effect.flatMap((info) =>
        info.Connected
          ? call("read guide graph", "/equipment/guider/graph").pipe(
              Effect.map((graph) => {
                const history = guidingHistory(graph);
                return history === undefined
                  ? undefined
                  : { ...history, state: info.State ?? undefined };
              }),
            )
          : Effect.undefined,
      ),
      Effect.withSpan("NinaDriver.guiding"),
    ),
    image: Effect.fn("ObservatoryDriver.image")(function* (index) {
      const response = yield* http
        .execute(
          HttpClientRequest.get(`${root}/image/${index}`).pipe(
            HttpClientRequest.setUrlParams({
              stream: true,
              resize: true,
              scale: previewScaleForSensorWidth(sensorWidthPx),
              quality: 68,
              autoPrepare: true,
            }),
          ),
        )
        .pipe(
          Effect.timeout("60 seconds"),
          Effect.mapError(
            (error) =>
              new ObservatoryDriverError({
                operation: "read image",
                reason: "unreachable",
                detail: `NINA did not answer at ${baseUrl} (${String(error)})`,
              }),
          ),
        );
      if (response.status !== 200) {
        return yield* new ObservatoryDriverError({
          operation: "read image",
          reason: "refused",
          detail: `NINA has no image ${index} (HTTP ${response.status}).`,
        });
      }
      return new Uint8Array(
        yield* response.arrayBuffer.pipe(
          Effect.mapError(
            () =>
              new ObservatoryDriverError({
                operation: "read image",
                reason: "unreachable",
                detail: "NINA's image download was cut off.",
              }),
          ),
        ),
      );
    }),
    loadSequence: Effect.fn("ObservatoryDriver.loadSequence")(function* (sequence) {
      const wheel = yield* read("read filters", "/equipment/filterwheel/info", FilterWheelInfo);
      const filters = (wheel.AvailableFilters ?? []).map((filter, position) => ({
        name: filter.Name,
        position,
      }));
      const missing = sequence.exposures.flatMap((row) =>
        row.filter !== undefined && !filters.some((filter) => filter.name === row.filter)
          ? [row.filter]
          : [],
      );
      if (missing.length > 0) {
        return yield* new ObservatoryDriverError({
          operation: "load sequence",
          reason: "refused",
          detail: `NINA's filter wheel has no ${missing.join(", ")}. Its filters: ${filters.map((filter) => filter.name).join(", ") || "none"}.`,
        });
      }
      yield* send(
        "load sequence",
        HttpClientRequest.post(`${root}/sequence/load`).pipe(
          HttpClientRequest.bodyText(toNinaSequenceJson(sequence, filters), "application/json"),
        ),
      );
    }),
    runSequence: Effect.fn("ObservatoryDriver.runSequence")((action) =>
      call(`${action} sequence`, `/sequence/${action}`).pipe(Effect.asVoid),
    ),
  });
});
