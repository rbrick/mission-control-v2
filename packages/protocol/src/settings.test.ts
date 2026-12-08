import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ObservatorySettings } from "./settings.ts";

describe("observatory multi-provider settings", () => {
  const decodeSettings = Schema.decodeUnknownSync(ObservatorySettings);

  it("decodes empty default settings cleanly", () => {
    const decoded = decodeSettings({});
    expect(decoded.rigs).toEqual([]);
    expect(decoded.sequences).toEqual([]);
    expect(decoded.cameraServer.camera).toBe("zwo");
  });

  it("decodes NINA, ASCOM Alpaca, and INDI rigs together", () => {
    const decoded = decodeSettings({
      defaultRigId: "ascom-1",
      rigs: [
        { id: "nina-1", name: "RedCat NINA", provider: "nina", port: 1888 },
        {
          id: "ascom-1",
          name: "Backyard Alpaca",
          provider: "ascom",
          baseUrl: "http://127.0.0.1:11111",
          devices: { telescope: 0, camera: 1 },
        },
        {
          id: "indi-1",
          name: "RPi INDI",
          provider: "indi",
          host: "100.64.0.10",
          devices: { mount: "EQMod Mount" },
        },
      ],
    });

    expect(decoded.rigs).toHaveLength(3);
    expect(decoded.rigs[0]).toMatchObject({ provider: "nina", host: "127.0.0.1", port: 1888 });
    expect(decoded.rigs[1]).toMatchObject({
      provider: "ascom",
      baseUrl: "http://127.0.0.1:11111",
      devices: { telescope: 0, camera: 1 },
    });
    expect(decoded.rigs[2]).toMatchObject({
      provider: "indi",
      host: "100.64.0.10",
      port: 7624,
      devices: { mount: "EQMod Mount" },
    });
  });
});
