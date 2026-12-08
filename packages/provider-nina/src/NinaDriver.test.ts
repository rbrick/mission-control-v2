import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as NinaDriver from "./NinaDriver.ts";

const ok = (Response: unknown) => ({ Response, Error: "", StatusCode: 200, Success: true });

const fakeNina = (routes: Record<string, { status?: number; body: unknown }>) => {
  const requests: Array<URL> = [];
  const bodies: Array<string> = [];
  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      requests.push(url);
      if (request.body._tag === "Uint8Array")
        bodies.push(new TextDecoder().decode(request.body.body));
      const route = routes[url.pathname.replace("/v2/api", "")];
      return HttpClientResponse.fromWeb(
        request,
        route === undefined
          ? new Response("not found", { status: 404 })
          : new Response(JSON.stringify(route.body), { status: route.status ?? 200 }),
      );
    }),
  );
  return { client, requests, bodies };
};

const driverWith = (routes: Parameters<typeof fakeNina>[0]) => {
  const nina = fakeNina(routes);
  return {
    requests: nina.requests,
    bodies: nina.bodies,
    driver: NinaDriver.make("http://imaging-pc:1888/").pipe(
      Effect.provideService(HttpClient.HttpClient, nina.client),
    ),
  };
};

const device = { Connected: true, Name: "device" };

describe("NinaDriver", () => {
  it.effect("reads status, converting the mount's RA from hours", () =>
    Effect.gen(function* () {
      const { driver } = driverWith({
        "/equipment/mount/info": {
          body: ok({
            ...device,
            RightAscension: 5.5,
            Declination: -5.4,
            Altitude: 40,
            Azimuth: 180,
            SiteLatitude: 40,
            SiteLongitude: -75,
            SiteElevation: 50,
            SideOfPier: "pierWest",
            AtPark: false,
            TrackingEnabled: true,
            Slewing: false,
          }),
        },
        "/equipment/camera/info": { body: ok({ ...device, Temperature: -10, IsExposing: true }) },
        "/equipment/filterwheel/info": {
          body: ok({ ...device, AvailableFilters: [{ Name: "R" }, { Name: "G" }, { Name: "B" }] }),
        },
        "/equipment/safetymonitor/info": { body: ok({ Connected: false }) },
        "/equipment/focuser/info": { body: ok({ Connected: true, Name: "EAF" }) },
      });
      const status = yield* (yield* driver).status;
      // Devices whose route this plugin version lacks read as not connected, not as a failure.
      expect(status.devices.find((entry) => entry.kind === "focuser")).toEqual({
        kind: "focuser",
        connected: true,
        name: "EAF",
      });
      expect(status.devices.find((entry) => entry.kind === "dome")?.connected).toBe(false);
      expect(status.devices.map((entry) => entry.kind)).toHaveLength(11);
      expect(status.mount.raDeg).toBe(82.5);
      expect(status.mount.sideOfPier).toBe("west");
      expect(status.site).toEqual({ latitudeDeg: 40, longitudeDeg: -75, elevationM: 50 });
      expect(status.filters).toEqual(["R", "G", "B"]);
      expect(status.safe).toBeUndefined();
    }),
  );

  it.effect("reads a mount whose driver cannot report some values", () =>
    Effect.gen(function* () {
      const { driver } = driverWith({
        "/equipment/mount/info": {
          body: ok({
            ...device,
            RightAscension: 5.5,
            Declination: null,
            Altitude: "NaN",
            Azimuth: null,
            AtPark: true,
          }),
        },
        "/equipment/camera/info": { body: ok(device) },
        "/equipment/filterwheel/info": { body: ok(device) },
        "/equipment/safetymonitor/info": { body: ok({ Connected: false }) },
      });
      const status = yield* (yield* driver).status;
      expect(status.mount).toMatchObject({ raDeg: 82.5, altitudeDeg: 0, parked: true });
      expect(status.site).toBeUndefined();
    }),
  );

  it.effect("takes the site from the profile while the mount is disconnected", () =>
    Effect.gen(function* () {
      const routes = (astrometry: unknown) => ({
        "/equipment/mount/info": { body: ok({ Connected: false }) },
        "/equipment/camera/info": { body: ok({ Connected: false }) },
        "/equipment/filterwheel/info": { body: ok({ Connected: false }) },
        "/equipment/safetymonitor/info": { body: ok({ Connected: false }) },
        "/profile/show": { body: ok({ AstrometrySettings: astrometry }) },
      });
      const located = driverWith(routes({ Latitude: 31.5, Longitude: -97.1, Elevation: 210 }));
      expect((yield* (yield* located.driver).status).site).toEqual({
        latitudeDeg: 31.5,
        longitudeDeg: -97.1,
        elevationM: 210,
      });
      // A fresh NINA profile leaves the location at 0, 0.
      const unset = driverWith(routes({ Latitude: 0, Longitude: 0, Elevation: 0 }));
      expect((yield* (yield* unset.driver).status).site).toBeUndefined();
    }),
  );

  it.effect("reads the guide graph with the guider's state, and nothing without a guider", () =>
    Effect.gen(function* () {
      const guided = driverWith({
        "/equipment/guider/info": { body: ok({ Connected: true, State: "Guiding" }) },
        "/equipment/guider/graph": {
          body: ok({ PixelScale: 1.5, GuideSteps: [{ RADistanceRaw: 1, DECDistanceRaw: 0 }] }),
        },
      });
      expect(yield* (yield* guided.driver).guiding).toMatchObject({
        state: "Guiding",
        steps: [{ raArcsec: 1.5, decArcsec: 0 }],
      });
      const unguided = driverWith({ "/equipment/guider/info": { body: ok({ Connected: false }) } });
      expect(yield* (yield* unguided.driver).guiding).toBeUndefined();
      expect(unguided.requests.map((url) => url.pathname)).toEqual([
        "/v2/api/equipment/guider/info",
      ]);
    }),
  );

  it.effect("pings the Advanced API's version route", () =>
    Effect.gen(function* () {
      const { driver, requests } = driverWith({ "/version": { body: ok("2.2.15.0") } });
      yield* (yield* driver).ping;
      expect(requests.map((url) => url.pathname)).toEqual(["/v2/api/version"]);
    }),
  );

  it.effect("reports NINA's own refusal message", () =>
    Effect.gen(function* () {
      const { driver } = driverWith({
        "/equipment/mount/slew": {
          status: 409,
          body: { Response: "", Error: "Mount parked", StatusCode: 409, Success: false },
        },
      });
      const error = yield* (yield* driver)
        .mount({ action: "slew", target: { name: "M42", raDeg: 83.8, decDeg: -5.4 }, center: true })
        .pipe(Effect.flip);
      expect(error.reason).toBe("refused");
      expect(error.detail).toBe("Mount parked");
    }),
  );

  const sequence = {
    name: "M42 RGB",
    target: { name: "M42", raDeg: 83.8221, decDeg: -5.3911 },
    exposures: [{ filter: "R", exposureSec: 120, count: 10 }],
    autofocus: true,
    center: true,
    park: true,
  };
  const wheel = {
    "/equipment/filterwheel/info": {
      body: ok({ Connected: true, AvailableFilters: [{ Name: "L" }, { Name: "R" }] }),
    },
  };

  it.effect("loads a generated sequence with the filter wheel's own positions", () =>
    Effect.gen(function* () {
      const { driver, requests, bodies } = driverWith({
        ...wheel,
        "/sequence/load": { body: ok("Sequence loaded") },
      });
      yield* (yield* driver).loadSequence(sequence);
      expect(requests.map((url) => url.pathname)).toEqual([
        "/v2/api/equipment/filterwheel/info",
        "/v2/api/sequence/load",
      ]);
      expect(bodies[0]).toContain('"_name": "R"');
      expect(bodies[0]).toContain('"_position": 1');
    }),
  );

  it.effect("refuses a sequence naming a filter NINA does not have", () =>
    Effect.gen(function* () {
      const { driver, requests } = driverWith(wheel);
      const error = yield* (yield* driver)
        .loadSequence({ ...sequence, exposures: [{ filter: "Ha", exposureSec: 300, count: 4 }] })
        .pipe(Effect.flip);
      expect(error.reason).toBe("refused");
      expect(error.message).toContain("no Ha");
      expect(error.message).toContain("L, R");
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect("tells the user when the Advanced API plugin is missing", () =>
    Effect.gen(function* () {
      const { driver } = driverWith({});
      const error = yield* (yield* driver).status.pipe(Effect.flip);
      expect(error.reason).toBe("unreachable");
      expect(error.detail).toContain("Advanced API");
    }),
  );

  it.effect("reads current filter, camera cooler, flat panel, and focuser status", () =>
    Effect.gen(function* () {
      const { driver } = driverWith({
        "/equipment/mount/info": { body: ok({ ...device }) },
        "/equipment/camera/info": {
          body: ok({
            ...device,
            Temperature: -9.8,
            TargetTemp: -10,
            CoolerOn: true,
            CanSetTemperature: true,
            IsExposing: false,
          }),
        },
        "/equipment/filterwheel/info": {
          body: ok({
            ...device,
            SelectedFilter: { Name: "Ha", Id: 1 },
            AvailableFilters: [
              { Name: "L", Id: 0 },
              { Name: "Ha", Id: 1 },
            ],
          }),
        },
        "/equipment/flatdevice/info": {
          body: ok({
            ...device,
            CoverState: "Closed",
            LightOn: true,
            Brightness: 128,
            MinBrightness: 0,
            MaxBrightness: 255,
            SupportsOpenClose: true,
            SupportsOnOff: true,
          }),
        },
        "/equipment/focuser/info": {
          body: ok({ ...device, Position: 14250, IsMoving: true }),
        },
        "/equipment/safetymonitor/info": { body: ok({ Connected: false }) },
      });
      const status = yield* (yield* driver).status;
      expect(status.currentFilter).toBe("Ha");
      expect(status.camera).toMatchObject({
        targetTemperatureC: -10,
        coolerOn: true,
        canSetTemperature: true,
      });
      expect(status.flatPanel).toEqual({
        coverState: "closed",
        lightOn: true,
        brightness: 128,
        minBrightness: 0,
        maxBrightness: 255,
        supportsOpenClose: true,
        supportsOnOff: true,
      });
      expect(status.focuser).toEqual({ position: 14250, moving: true });
    }),
  );

  it.effect("dispatches manual equipment controls to NINA v2 endpoints", () =>
    Effect.gen(function* () {
      const { driver, requests } = driverWith({
        "/equipment/mount/home": { body: ok("Mount homed") },
        "/equipment/mount/tracking": { body: ok("Tracking set") },
        "/equipment/camera/capture": { body: ok("Capture started") },
        "/equipment/camera/abort-exposure": { body: ok("Exposure aborted") },
        "/equipment/camera/cool": { body: ok("Cooling started") },
        "/equipment/camera/warm": { body: ok("Warming started") },
        "/equipment/filterwheel/info": {
          body: ok({
            ...device,
            AvailableFilters: [
              { Name: "L", Id: 0 },
              { Name: "Ha", Id: 3 },
            ],
          }),
        },
        "/equipment/filterwheel/change-filter": { body: ok("Filter changed") },
        "/equipment/flatdevice/set-cover": { body: ok("Cover set") },
        "/equipment/flatdevice/set-light": { body: ok("Light set") },
        "/equipment/flatdevice/set-brightness": { body: ok("Brightness set") },
        "/equipment/focuser/auto-focus": { body: ok("AF started") },
        "/equipment/focuser/move": { body: ok("Move started") },
        "/equipment/guider/start": { body: ok("Guiding started") },
        "/equipment/dome/open": { body: ok("Dome opened") },
        "/equipment/flatdevice/connect": { body: ok("Connected") },
      });
      const api = yield* driver;

      expect(yield* api.equipment({ target: "mount", action: "home" })).toBe("Mount homed");
      expect(yield* api.equipment({ target: "mount", action: "trackingOff" })).toBe("Tracking set");
      expect(
        yield* api.equipment({
          target: "camera",
          action: "capture",
          durationSec: 5,
          gain: 100,
          save: false,
        }),
      ).toBe("Capture started");
      expect(yield* api.equipment({ target: "camera", action: "abort" })).toBe("Exposure aborted");
      expect(yield* api.equipment({ target: "camera", action: "cool", temperatureC: -10 })).toBe(
        "Cooling started",
      );
      expect(yield* api.equipment({ target: "camera", action: "warm" })).toBe("Warming started");
      expect(yield* api.equipment({ target: "filterWheel", action: "select", filter: "Ha" })).toBe(
        "Filter changed",
      );
      expect(yield* api.equipment({ target: "flatPanel", action: "openCover" })).toBe("Cover set");
      expect(
        yield* api.equipment({ target: "flatPanel", action: "setBrightness", brightness: 120 }),
      ).toBe("Brightness set");
      expect(yield* api.equipment({ target: "focuser", action: "autofocus" })).toBe("AF started");
      expect(yield* api.equipment({ target: "focuser", action: "move", position: 15000 })).toBe(
        "Move started",
      );
      expect(yield* api.equipment({ target: "guider", action: "start", calibrate: false })).toBe(
        "Guiding started",
      );
      expect(yield* api.equipment({ target: "dome", action: "open" })).toBe("Dome opened");
      expect(yield* api.equipment({ target: "device", kind: "flatPanel", action: "connect" })).toBe(
        "Connected",
      );

      expect(requests[1]?.searchParams.get("mode")).toBe("4");
      expect(requests[2]?.pathname).toBe("/v2/api/equipment/camera/capture");
      expect(requests[2]?.searchParams.get("duration")).toBe("5");
      expect(requests[2]?.searchParams.get("gain")).toBe("100");
      expect(requests[2]?.searchParams.get("save")).toBe("false");
      expect(requests[2]?.searchParams.get("omitImage")).toBe("true");
      expect(requests[2]?.searchParams.get("waitForResult")).toBe("false");
      expect(requests[4]?.searchParams.get("temperature")).toBe("-10");
      expect(requests[4]?.searchParams.get("minutes")).toBe("-1");
      expect(requests[7]?.pathname).toBe("/v2/api/equipment/filterwheel/change-filter");
      expect(requests[7]?.searchParams.get("filterId")).toBe("3");
      expect(requests[8]?.searchParams.get("closed")).toBe("false");
      expect(requests[14]?.pathname).toBe("/v2/api/equipment/flatdevice/connect");

      const missingFilter = yield* api
        .equipment({ target: "filterWheel", action: "select", filter: "OIII" })
        .pipe(Effect.flip);
      expect(missingFilter.reason).toBe("refused");
      expect(missingFilter.detail).toContain("no OIII");
    }),
  );

  it("computes adaptive preview scales near 800 px width", () => {
    expect(NinaDriver.previewScaleForSensorWidth(undefined)).toBe(0.15);
    expect(NinaDriver.previewScaleForSensorWidth(0)).toBe(0.15);
    expect(NinaDriver.previewScaleForSensorWidth(6248)).toBe(0.128);
    expect(NinaDriver.previewScaleForSensorWidth(9576)).toBe(0.1);
    expect(NinaDriver.previewScaleForSensorWidth(1200)).toBe(0.5);
  });

  it.effect("uses default and sensor-calibrated scale when fetching previews and maps errors", () =>
    Effect.gen(function* () {
      const requests: Array<URL> = [];
      let xSize: number | undefined;
      let imageStatus = 200;
      const jpegBytes = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);
      const client = HttpClient.make((request, url) =>
        Effect.sync(() => {
          requests.push(url);
          const path = url.pathname.replace("/v2/api", "");
          if (path === "/image/0") {
            return HttpClientResponse.fromWeb(
              request,
              imageStatus === 200
                ? new Response(jpegBytes, { status: 200 })
                : new Response("missing", { status: imageStatus }),
            );
          }
          const body =
            path === "/equipment/camera/info"
              ? ok({ ...device, ...(xSize === undefined ? {} : { XSize: xSize }) })
              : path === "/equipment/mount/info"
                ? ok({ ...device })
                : path === "/equipment/filterwheel/info"
                  ? ok({ ...device })
                  : path === "/equipment/safetymonitor/info"
                    ? ok({ Connected: false })
                    : { Response: "", Success: false };
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), { status: 200 }),
          );
        }),
      );
      const driver = yield* NinaDriver.make("http://imaging-pc:1888/").pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );

      const first = yield* driver.image(0);
      expect(Array.from(first)).toEqual([0xff, 0xd8, 0xff, 0xe0]);
      expect(requests[0]?.searchParams.get("scale")).toBe("0.15");
      expect(requests[0]?.searchParams.get("quality")).toBe("68");
      expect(requests[0]?.searchParams.get("stream")).toBe("true");
      expect(requests[0]?.searchParams.get("resize")).toBe("true");
      expect(requests[0]?.searchParams.get("autoPrepare")).toBe("true");

      xSize = 6248;
      yield* driver.status;
      yield* driver.image(0);
      const secondImageReq = requests.filter((url) => url.pathname === "/v2/api/image/0")[1];
      expect(secondImageReq?.searchParams.get("scale")).toBe("0.128");
      expect(secondImageReq?.searchParams.get("quality")).toBe("68");

      imageStatus = 404;
      const err = yield* driver.image(0).pipe(Effect.flip);
      expect(err.reason).toBe("refused");
      expect(err.detail).toContain("HTTP 404");
    }),
  );
});
