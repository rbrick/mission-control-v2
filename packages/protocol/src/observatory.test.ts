import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  decodeObservatoryCameraFrame,
  encodeObservatoryCameraFrame,
  ObservatoryDiscoveryReport,
  ObservatoryEquipmentCommand,
  ObservatoryStatus,
} from "./observatory.ts";

describe("observatory camera wire format", () => {
  it("round-trips a keyframe without copying its decoded payload", () => {
    const encoded = encodeObservatoryCameraFrame({
      timestamp: 0xfedcba98,
      keyframe: true,
      data: Uint8Array.of(0, 0, 0, 1, 0x65, 0x88),
    });
    expect(decodeObservatoryCameraFrame(encoded)).toEqual({
      timestamp: 0xfedcba98,
      keyframe: true,
      data: Uint8Array.of(0, 0, 0, 1, 0x65, 0x88),
    });
  });

  it("rejects truncated and unknown frame headers", () => {
    expect(decodeObservatoryCameraFrame(Uint8Array.of(1, 0, 0, 0, 1))).toBeUndefined();
    expect(decodeObservatoryCameraFrame(Uint8Array.of(2, 0, 0, 0, 1, 0x65))).toBeUndefined();
  });
});

describe("observatory equipment command contract", () => {
  const decodeCommand = Schema.decodeUnknownSync(ObservatoryEquipmentCommand);

  it("accepts valid manual device commands and rejects invalid parameters", () => {
    expect(decodeCommand({ target: "mount", action: "home" })).toEqual({
      target: "mount",
      action: "home",
    });
    expect(
      decodeCommand({ target: "camera", action: "capture", durationSec: 5, gain: 100, save: true }),
    ).toEqual({ target: "camera", action: "capture", durationSec: 5, gain: 100, save: true });
    expect(decodeCommand({ target: "filterWheel", action: "select", filter: "Ha" })).toEqual({
      target: "filterWheel",
      action: "select",
      filter: "Ha",
    });

    expect(() => decodeCommand({ target: "camera", action: "capture", durationSec: 0 })).toThrow();
    expect(() => decodeCommand({ target: "camera", action: "cool", temperatureC: -75 })).toThrow();
    expect(() => decodeCommand({ target: "filterWheel", action: "select", filter: "" })).toThrow();
    expect(() => decodeCommand({ target: "focuser", action: "move", position: -1 })).toThrow();
  });
});

describe("observatory status multi-provider contract", () => {
  const decodeStatus = Schema.decodeUnknownSync(ObservatoryStatus);

  it("decodes multi-provider status and capabilities", () => {
    const decoded = decodeStatus({
      rigId: "main-ascom",
      rigName: "Observatory ASCOM",
      provider: "ascom",
      rigs: [
        { id: "main-nina", name: "Widefield NINA", provider: "nina" },
        { id: "main-ascom", name: "Observatory ASCOM", provider: "ascom" },
        { id: "main-indi", name: "Remote INDI", provider: "indi" },
      ],
      capabilities: {
        manualControl: true,
        sequencing: false,
        guiding: false,
        imaging: false,
        profiles: false,
        launch: false,
      },
      control: { state: "online", driver: "ASCOM Alpaca" },
      devices: [],
      pierCamera: { state: "notConfigured" },
    });
    expect(decoded.provider).toBe("ascom");
    expect(decoded.rigs).toHaveLength(3);
    expect(decoded.capabilities?.sequencing).toBe(false);
  });
});

describe("observatory discovery report contract", () => {
  const decodeReport = Schema.decodeUnknownSync(ObservatoryDiscoveryReport);

  it("decodes NINA online + installed rigs and warnings", () => {
    const decoded = decodeReport({
      rigs: [
        {
          rig: {
            id: "nina-1888",
            name: "RedCat 91",
            provider: "nina",
            host: "127.0.0.1",
            port: 1888,
            executablePath: "C:\\Program Files\\N.I.N.A. - Nighttime Imaging 'N' Astronomy\\NINA.exe",
            profileId: "prof-1",
            autoStart: true,
          },
          status: "online",
          detail: "NINA 3.1.2.0 responding on port 1888",
          alreadyConfigured: false,
        },
        {
          rig: {
            id: "nina",
            name: "Widefield Rig",
            provider: "nina",
            host: "127.0.0.1",
            port: 1889,
            executablePath: "C:\\Program Files\\N.I.N.A. - Nighttime Imaging 'N' Astronomy\\NINA.exe",
            profileId: "prof-2",
            autoStart: true,
          },
          status: "installed",
          detail: "Installed locally (not currently running)",
          alreadyConfigured: true,
        },
      ],
      nina: {
        executables: ["C:\\Program Files\\N.I.N.A. - Nighttime Imaging 'N' Astronomy\\NINA.exe"],
        profiles: [
          { id: "prof-1", name: "RedCat 91" },
          { id: "prof-2", name: "Widefield Rig" },
        ],
        pluginInstalled: false,
        runningPorts: [1888],
        configuredPorts: [1888, 1889],
      },
      warnings: ["Advanced API plugin not detected in Plugins folder."],
    });
    expect(decoded.rigs).toHaveLength(2);
    expect(decoded.rigs[0]?.status).toBe("online");
    expect(decoded.rigs[1]?.status).toBe("installed");
    expect(decoded.nina.pluginInstalled).toBe(false);
    expect(decoded.warnings).toHaveLength(1);
  });
});
