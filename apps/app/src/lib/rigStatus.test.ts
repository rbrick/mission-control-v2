import type { ObservatoryStatus } from "@mission-control/protocol/observatory";
import { describe, expect, it } from "vite-plus/test";

import { ago, currentTarget, deviceReading, rigActivity, splitDevices } from "./rigStatus.ts";

const online: ObservatoryStatus = {
  control: { state: "online", driver: "NINA" },
  devices: [
    { kind: "mount", connected: true, name: "AM5" },
    { kind: "camera", connected: true, name: "ASI2600" },
    { kind: "flatPanel", connected: false, name: "FP2" },
    { kind: "guider", connected: false, name: "" },
  ],
  mount: { altitudeDeg: 54.4, azimuthDeg: 120, parked: false, tracking: true, slewing: false },
  pierCamera: { state: "notConfigured" },
};

describe("rig status", () => {
  it("says what the rig is doing, unsafe first", () => {
    expect(rigActivity(null, "timed out")).toEqual({ label: "Offline", tone: "bad" });
    expect(rigActivity(online).label).toBe("Tracking");
    expect(rigActivity({ ...online, sequence: { running: true, runningPath: [] } }).label).toBe("Imaging");
    expect(rigActivity({ ...online, safe: false, sequence: { running: true, runningPath: [] } }).label).toBe("Unsafe");
    expect(rigActivity({ ...online, control: { state: "offline", detail: "x" } }).tone).toBe("bad");
  });

  it("names the target from the running step, else the last frame", () => {
    expect(currentTarget({ ...online, sequence: { running: true, runningPath: ["Seq", "M42", "Ha"] } })).toBe("M42");
    expect(
      currentTarget({
        ...online,
        recentImages: [{ index: 1, imageType: "LIGHT", takenAt: "", targetName: "M31", filter: "L", exposureSec: 60 }],
      }),
    ).toBe("M31");
  });

  it("lists set-up devices in order and the missing ones apart", () => {
    const { present, missing } = splitDevices(online);
    expect(present.map((d) => d.kind)).toEqual(["mount", "camera", "flatPanel"]);
    expect(missing).toEqual(["rotator", "guider", "dome"]);
    expect(deviceReading("mount", online)).toBe("Tracking · Alt 54°");
  });

  it("shows a configured device even when NINA reports a blank name while disconnected", () => {
    const mount = { kind: "mount", connected: false, name: "", configured: true } as const;
    const { present, missing } = splitDevices({ ...online, devices: [mount] });
    expect(present).toEqual([mount]);
    expect(missing).not.toContain("mount");
  });

  it("ages timestamps in words", () => {
    const now = Date.parse("2026-01-01T12:00:00Z");
    expect(ago("2026-01-01T11:58:00Z", now)).toBe("2 min ago");
    expect(ago("2025-12-31T10:00:00Z", now)).toBe("yesterday");
  });
});
