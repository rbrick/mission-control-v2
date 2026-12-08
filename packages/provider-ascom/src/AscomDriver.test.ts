import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";

import * as AscomDriver from "./AscomDriver.ts";

interface MockAlpacaState {
  mountConnected: boolean;
  cameraConnected: boolean;
  wheelConnected: boolean;
  focuserConnected: boolean;
  coverConnected: boolean;
  safetyConnected: boolean;
  safe: boolean;
  tracking: boolean;
  parked: boolean;
  filterPos: number;
  focuserPos: number;
  coolerOn: boolean;
  targetTemp: number;
  brightness: number;
  commands: Array<{ path: string; body: Record<string, string> }>;
}

async function startMockAlpaca(): Promise<{
  readonly url: string;
  readonly state: MockAlpacaState;
  readonly close: () => Promise<void>;
}> {
  const state: MockAlpacaState = {
    mountConnected: true,
    cameraConnected: true,
    wheelConnected: true,
    focuserConnected: true,
    coverConnected: true,
    safetyConnected: true,
    safe: true,
    tracking: true,
    parked: false,
    filterPos: 1,
    focuserPos: 12500,
    coolerOn: true,
    targetTemp: -10,
    brightness: 120,
    commands: [],
  };

  const server = NodeHttp.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = (req.method ?? "GET").toUpperCase();
    const ok = (Value: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          Value,
          ClientTransactionID: 1,
          ServerTransactionID: 1,
          ErrorNumber: 0,
          ErrorMessage: "",
        }),
      );
    };
    const alpacaErr = (ErrorNumber: number, ErrorMessage: string) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Value: null, ErrorNumber, ErrorMessage }));
    };

    if (method === "GET" && url.pathname === "/management/apiversions") {
      return ok([1]);
    }
    if (method === "GET" && url.pathname === "/management/v1/configureddevices") {
      return ok([
        { DeviceName: "EQ6-R Pro", DeviceType: "Telescope", DeviceNumber: 0, UniqueID: "t0" },
        { DeviceName: "ASI2600MM", DeviceType: "Camera", DeviceNumber: 0, UniqueID: "c0" },
        { DeviceName: "EFW", DeviceType: "FilterWheel", DeviceNumber: 0, UniqueID: "fw0" },
        { DeviceName: "EAF", DeviceType: "Focuser", DeviceNumber: 0, UniqueID: "f0" },
        { DeviceName: "FlipFlat", DeviceType: "CoverCalibrator", DeviceNumber: 0, UniqueID: "cc0" },
        { DeviceName: "CloudWatcher", DeviceType: "SafetyMonitor", DeviceNumber: 0, UniqueID: "s0" },
      ]);
    }

    if (method === "GET") {
      switch (url.pathname) {
        case "/api/v1/telescope/0/connected":
          return ok(state.mountConnected);
        case "/api/v1/telescope/0/rightascension":
          return ok(5.5);
        case "/api/v1/telescope/0/declination":
          return ok(-5.391);
        case "/api/v1/telescope/0/altitude":
          return ok(45.2);
        case "/api/v1/telescope/0/azimuth":
          return ok(182.5);
        case "/api/v1/telescope/0/sideofpier":
          return ok(0);
        case "/api/v1/telescope/0/atpark":
          return ok(state.parked);
        case "/api/v1/telescope/0/tracking":
          return ok(state.tracking);
        case "/api/v1/telescope/0/slewing":
          return ok(false);
        case "/api/v1/telescope/0/sitelatitude":
          return ok(31.5);
        case "/api/v1/telescope/0/sitelongitude":
          return ok(-97.1);
        case "/api/v1/telescope/0/siteelevation":
          return ok(200);
        case "/api/v1/telescope/0/focallength":
          return ok(0.448); // 448 mm in meters
        case "/api/v1/camera/0/connected":
          return ok(state.cameraConnected);
        case "/api/v1/camera/0/cameraxsize":
          return ok(6248);
        case "/api/v1/camera/0/cameraysize":
          return ok(4176);
        case "/api/v1/camera/0/pixelsizex":
          return ok(3.76);
        case "/api/v1/camera/0/ccdtemperature":
          return ok(-9.9);
        case "/api/v1/camera/0/setccdtemperature":
          return ok(state.targetTemp);
        case "/api/v1/camera/0/cooleron":
          return ok(state.coolerOn);
        case "/api/v1/camera/0/cansetccdtemperature":
          return ok(true);
        case "/api/v1/camera/0/camerastate":
          return ok(0);
        case "/api/v1/filterwheel/0/connected":
          return ok(state.wheelConnected);
        case "/api/v1/filterwheel/0/names":
          return ok(["L", "Ha", "OIII"]);
        case "/api/v1/filterwheel/0/position":
          return ok(state.filterPos);
        case "/api/v1/focuser/0/connected":
          return ok(state.focuserConnected);
        case "/api/v1/focuser/0/position":
          return ok(state.focuserPos);
        case "/api/v1/focuser/0/ismoving":
          return ok(false);
        case "/api/v1/covercalibrator/0/connected":
          return ok(state.coverConnected);
        case "/api/v1/covercalibrator/0/coverstate":
          return ok(3);
        case "/api/v1/covercalibrator/0/calibratorstate":
          return ok(3);
        case "/api/v1/covercalibrator/0/brightness":
          return ok(state.brightness);
        case "/api/v1/covercalibrator/0/maxbrightness":
          return ok(255);
        case "/api/v1/safetymonitor/0/connected":
          return ok(state.safetyConnected);
        case "/api/v1/safetymonitor/0/issafe":
          return ok(state.safe);
        default:
          return alpacaErr(1024, `Property not implemented: ${url.pathname}`);
      }
    }

    if (method === "PUT") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
      state.commands.push({ path: url.pathname, body });

      if (url.pathname === "/api/v1/telescope/0/slewtocoordinatesasync" && state.parked) {
        return alpacaErr(1032, "Telescope is parked");
      }
      if (url.pathname === "/api/v1/telescope/0/park") state.parked = true;
      if (url.pathname === "/api/v1/telescope/0/unpark") state.parked = false;
      if (url.pathname === "/api/v1/telescope/0/tracking") {
        state.tracking = body["Tracking"] === "true";
      }
      if (url.pathname === "/api/v1/filterwheel/0/position") {
        state.filterPos = Number(body["Position"]);
      }
      if (url.pathname === "/api/v1/focuser/0/move") {
        state.focuserPos = Number(body["Position"]);
      }
      if (url.pathname === "/api/v1/camera/0/setccdtemperature") {
        state.targetTemp = Number(body["SetCCDTemperature"]);
      }
      if (url.pathname === "/api/v1/covercalibrator/0/calibratoron") {
        state.brightness = Number(body["Brightness"]);
      }
      return ok(null);
    }

    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as NodeNet.AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    state,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("AscomDriver", () => {
  it("discovers devices, reads telemetry with Alpaca unit conversions, and sends commands", async () => {
    const alpaca = await startMockAlpaca();
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const driver = yield* AscomDriver.make({ baseUrl: alpaca.url });
          yield* driver.ping;

          const status = yield* driver.status;
          expect(status.driver).toBe("ASCOM Alpaca");
          expect(status.capabilities).toEqual({
            manualControl: true,
            sequencing: false,
            guiding: false,
            imaging: false,
            profiles: false,
            launch: false,
          });
          expect(status.mount).toMatchObject({
            connected: true,
            raDeg: 82.5,
            decDeg: -5.391,
            sideOfPier: "east",
            parked: false,
            tracking: true,
          });
          expect(status.site).toEqual({
            latitudeDeg: 31.5,
            longitudeDeg: -97.1,
            elevationM: 200,
          });
          expect(status.optics).toEqual({
            widthPx: 6248,
            heightPx: 4176,
            pixelSizeUm: 3.76,
            focalLengthMm: 448,
          });
          expect(status.filters).toEqual(["L", "Ha", "OIII"]);
          expect(status.currentFilter).toBe("Ha");
          expect(status.focuser).toEqual({ position: 12500, moving: false });
          expect(status.flatPanel).toMatchObject({
            coverState: "open",
            lightOn: true,
            brightness: 120,
            maxBrightness: 255,
          });
          expect(status.safe).toBe(true);

          yield* driver.mount({
            action: "slew",
            target: { name: "M42", raDeg: 83.82, decDeg: -5.39 },
            center: false,
          });
          const slewCmd = alpaca.state.commands.at(-1)!;
          expect(slewCmd.path).toBe("/api/v1/telescope/0/slewtocoordinatesasync");
          expect(Number(slewCmd.body["RightAscension"])).toBeCloseTo(83.82 / 15, 4);

          yield* driver.equipment({ target: "filterWheel", action: "select", filter: "OIII" });
          expect(alpaca.state.filterPos).toBe(2);

          yield* driver.equipment({ target: "focuser", action: "move", position: 13000 });
          expect(alpaca.state.focuserPos).toBe(13000);

          yield* driver.equipment({ target: "camera", action: "capture", durationSec: 5, gain: 100 });
          expect(
            alpaca.state.commands.slice(-2).map((entry) => entry.path),
          ).toEqual(["/api/v1/camera/0/gain", "/api/v1/camera/0/startexposure"]);

          // Park mount and verify Alpaca ErrorNumber != 0 maps to refused error.
          yield* driver.mount({ action: "park" });
          const slewWhileParked = yield* driver
            .mount({
              action: "slew",
              target: { name: "M31", raDeg: 10.68, decDeg: 41.27 },
              center: false,
            })
            .pipe(Effect.flip);
          expect(slewWhileParked.reason).toBe("refused");
          expect(slewWhileParked.detail).toContain("parked");
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      );
    } finally {
      await alpaca.close();
    }
  });
});
