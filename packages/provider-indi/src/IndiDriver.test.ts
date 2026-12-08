import * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as IndiDriver from "./IndiDriver.ts";

const INITIAL_XML = [
  '<defSwitchVector device="EQMod Mount" name="CONNECTION" state="Ok"><defSwitch name="CONNECT">On</defSwitch><defSwitch name="DISCONNECT">Off</defSwitch></defSwitchVector>',
  '<defNumberVector device="EQMod Mount" name="EQUATORIAL_EOD_COORD" state="Ok"><defNumber name="RA">5.5</defNumber><defNumber name="DEC">-5.39</defNumber></defNumberVector>',
  '<defNumberVector device="EQMod Mount" name="HORIZONTAL_COORD" state="Ok"><defNumber name="ALT">51.2</defNumber><defNumber name="AZ">190.4</defNumber></defNumberVector>',
  '<defSwitchVector device="EQMod Mount" name="TELESCOPE_PARK" state="Ok"><defSwitch name="PARK">Off</defSwitch><defSwitch name="UNPARK">On</defSwitch></defSwitchVector>',
  '<defSwitchVector device="EQMod Mount" name="TELESCOPE_TRACK_STATE" state="Ok"><defSwitch name="TRACK_ON">On</defSwitch><defSwitch name="TRACK_OFF">Off</defSwitch></defSwitchVector>',
  '<defNumberVector device="EQMod Mount" name="GEOGRAPHIC_COORD" state="Ok"><defNumber name="LAT">31.5</defNumber><defNumber name="LONG">-97.1</defNumber><defNumber name="ELEV">200</defNumber></defNumberVector>',
  '<defNumberVector device="EQMod Mount" name="TELESCOPE_INFO" state="Ok"><defNumber name="TELESCOPE_APERTURE">91</defNumber><defNumber name="TELESCOPE_FOCAL_LENGTH">448</defNumber></defNumberVector>',
  '<defSwitchVector device="EQMod Mount" name="ON_COORD_SET" state="Ok"><defSwitch name="TRACK">On</defSwitch><defSwitch name="SLEW">Off</defSwitch></defSwitchVector>',
  '<defSwitchVector device="ZWO CCD" name="CONNECTION" state="Ok"><defSwitch name="CONNECT">On</defSwitch><defSwitch name="DISCONNECT">Off</defSwitch></defSwitchVector>',
  '<defNumberVector device="ZWO CCD" name="CCD_EXPOSURE" state="Idle"><defNumber name="CCD_EXPOSURE_VALUE">0</defNumber></defNumberVector>',
  '<defNumberVector device="ZWO CCD" name="CCD_TEMPERATURE" state="Ok"><defNumber name="CCD_TEMPERATURE_VALUE">-10.2</defNumber></defNumberVector>',
  '<defSwitchVector device="ZWO CCD" name="CCD_COOLER" state="Ok"><defSwitch name="COOLER_ON">On</defSwitch><defSwitch name="COOLER_OFF">Off</defSwitch></defSwitchVector>',
  '<defNumberVector device="ZWO CCD" name="CCD_INFO" state="Ok"><defNumber name="CCD_MAX_X">6248</defNumber><defNumber name="CCD_MAX_Y">4176</defNumber><defNumber name="CCD_PIXEL_SIZE">3.76</defNumber></defNumberVector>',
  '<defSwitchVector device="ZWO EFW" name="CONNECTION" state="Ok"><defSwitch name="CONNECT">On</defSwitch><defSwitch name="DISCONNECT">Off</defSwitch></defSwitchVector>',
  '<defNumberVector device="ZWO EFW" name="FILTER_SLOT" state="Ok"><defNumber name="FILTER_SLOT_VALUE">2</defNumber></defNumberVector>',
  '<defTextVector device="ZWO EFW" name="FILTER_NAME" state="Ok"><defText name="FILTER_SLOT_NAME_1">L</defText><defText name="FILTER_SLOT_NAME_2">Ha</defText><defText name="FILTER_SLOT_NAME_3">OIII</defText></defTextVector>',
  '<defSwitchVector device="ZWO EAF" name="CONNECTION" state="Ok"><defSwitch name="CONNECT">On</defSwitch><defSwitch name="DISCONNECT">Off</defSwitch></defSwitchVector>',
  '<defNumberVector device="ZWO EAF" name="ABS_FOCUS_POSITION" state="Ok"><defNumber name="FOCUS_ABSOLUTE_POSITION">9450</defNumber></defNumberVector>',
  '<defSwitchVector device="Safety Monitor" name="CONNECTION" state="Ok"><defSwitch name="CONNECT">On</defSwitch><defSwitch name="DISCONNECT">Off</defSwitch></defSwitchVector>',
  '<defSwitchVector device="Safety Monitor" name="SAFETY" state="Ok"><defSwitch name="SAFE">On</defSwitch></defSwitchVector>',
].join("\n");

async function startMockIndi(): Promise<{
  readonly port: number;
  readonly received: string[];
  readonly waitForReceived: (substring: string) => Promise<void>;
  readonly close: () => Promise<void>;
}> {
  const received: string[] = [];
  const waiters = new Set<() => void>();
  const sockets = new Set<NodeNet.Socket>();

  const server = NodeNet.createServer((sock) => {
    sockets.add(sock);
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      received.push(chunk);
      for (const notify of waiters) notify();
      if (chunk.includes("<getProperties")) {
        // Send fragmented chunks to verify streaming reassembly.
        const mid = Math.floor(INITIAL_XML.length / 2);
        sock.write(INITIAL_XML.slice(0, mid));
        setTimeout(() => {
          if (!sock.destroyed) sock.write(`${INITIAL_XML.slice(mid)}\n`);
        }, 10);
      }
    });
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as NodeNet.AddressInfo;
  return {
    port: addr.port,
    received,
    waitForReceived: (substring: string) => {
      if (received.join("").includes(substring)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`Timed out waiting for INDI payload containing: ${substring}`));
        }, 2_000);
        const check = () => {
          if (received.join("").includes(substring)) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve();
          }
        };
        waiters.add(check);
      });
    },
    close: async () => {
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("IndiDriver", () => {
  it("hydrates registry over TCP, maps devices, reads status, and sends XML commands", async () => {
    const indi = await startMockIndi();
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const driver = yield* IndiDriver.make({
            host: "127.0.0.1",
            port: indi.port,
            settleMs: 40,
          });
          try {
            yield* driver.ping;
            const status = yield* driver.status;

            expect(status.driver).toBe("INDI");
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
              decDeg: -5.39,
              altitudeDeg: 51.2,
              azimuthDeg: 190.4,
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
            expect(status.focuser).toEqual({ position: 9450, moving: false });
            expect(status.safe).toBe(true);

            yield* driver.mount({
              action: "slew",
              target: { name: "M31", raDeg: 15, decDeg: 41.27 },
              center: false,
            });
            yield* driver.equipment({ target: "filterWheel", action: "select", filter: "OIII" });
            yield* driver.equipment({ target: "focuser", action: "move", position: 9800 });

            yield* Effect.promise(() =>
              indi.waitForReceived('<oneNumber name="FOCUS_ABSOLUTE_POSITION">9800</oneNumber>'),
            );
            const allSent = indi.received.join("");
            expect(allSent).toContain("<enableBLOB>Never</enableBLOB>");
            expect(allSent).toContain('device="EQMod Mount" name="EQUATORIAL_EOD_COORD"');
            expect(allSent).toContain('<oneNumber name="RA">1</oneNumber>');
            expect(allSent).toContain('<oneNumber name="FILTER_SLOT_VALUE">3</oneNumber>');
            expect(allSent).toContain('<oneNumber name="FOCUS_ABSOLUTE_POSITION">9800</oneNumber>');
          } finally {
            if (driver.dispose) yield* driver.dispose;
          }
        }),
      );
    } finally {
      await indi.close();
    }
  });
});
