import type { ObservatoryStatus } from "@discovery/protocol/observatory";
import { describe, expect, it } from "vite-plus/test";

import {
  cameraReading,
  filterReading,
  flatPanelReading,
  focuserReading,
  guiderPhase,
  mountReading,
  rotatorReading,
} from "./equipmentReadings.ts";

const base: ObservatoryStatus = {
  control: { state: "online", driver: "NINA" },
  devices: [],
  pierCamera: { state: "notConfigured" },
};
const mount = { altitudeDeg: 48.24, azimuthDeg: 131.6, parked: false, tracking: true, slewing: false };
const panel = {
  coverState: "closed" as const,
  lightOn: false,
  brightness: 128,
  minBrightness: 0,
  maxBrightness: 255,
  supportsOpenClose: true,
  supportsOnOff: true,
};

describe("equipment readings", () => {
  it("tells parked, at home, tracking and a running action apart", () => {
    expect(mountReading({ ...base, mount: { ...mount, parked: true } })?.text).toBe("Parked");
    expect(mountReading({ ...base, mount: { ...mount, tracking: false, atHome: true } })?.text).toBe("At home · tracking off");
    expect(mountReading({ ...base, mount })).toEqual({ dot: "ok", text: "Tracking · Alt 48.2° Az 131.6°" });
    expect(mountReading({ ...base, mount }, "Parking")?.dot).toBe("busy");
  });

  it("shows the camera heading to its target until it gets there", () => {
    const camera = { temperatureC: 12.1, targetTemperatureC: -10, coolerOn: true, coolerPowerPct: 100, exposing: false };
    expect(cameraReading({ ...base, camera })).toEqual({ dot: "busy", text: "12.1°C → −10°C · 100%" });
    expect(cameraReading({ ...base, camera: { ...camera, temperatureC: -9.6, coolerPowerPct: 38 } })).toEqual({
      dot: "ok",
      text: "−9.6°C · 38% power",
    });
    expect(cameraReading({ ...base, camera: { ...camera, coolerOn: false, temperatureC: 23.4 } })?.text).toBe("23.4°C · cooler off");
  });

  it("flags the flat panel light only when it can spill", () => {
    expect(flatPanelReading({ ...base, flatPanel: panel })?.light).toBe("none");
    expect(flatPanelReading({ ...base, flatPanel: { ...panel, lightOn: true, brightness: 102 } })).toMatchObject({
      light: "flats",
      lightPct: 40,
    });
    expect(flatPanelReading({ ...base, flatPanel: { ...panel, coverState: "moving", lightOn: true } })?.light).toBe("exposed");
    expect(flatPanelReading({ ...base, flatPanel: { ...panel, coverState: "error" } })?.dot).toBe("bad");
  });

  it("shows moves toward a target for the focuser, filter wheel and rotator", () => {
    expect(focuserReading({ ...base, focuser: { position: 12840, moving: true } }, 12950)?.text).toBe("12,840 → 12,950");
    expect(focuserReading({ ...base, focuser: { position: 12840, moving: false } })?.text).toBe("Position 12,840");
    expect(filterReading({ ...base, currentFilter: "L" }, "Ha")?.text).toBe("L → Ha");
    expect(filterReading({ ...base, currentFilter: "L" })?.text).toBe("Filter L");
    expect(rotatorReading({ ...base, rotator: { mechanicalPositionDeg: 142.5, moving: false } })?.text).toBe("Mechanical 142.5°");
    expect(rotatorReading({ ...base, rotator: { mechanicalPositionDeg: 150, moving: true } }, 230)?.text).toBe("150.0° → 230.0°");
  });

  it("reads PHD2 states", () => {
    expect(guiderPhase("Guiding")).toBe("guiding");
    expect(guiderPhase("Calibrating")).toBe("calibrating");
    expect(guiderPhase("LostLock")).toBe("lost");
    expect(guiderPhase("Stopped")).toBe("idle");
  });
});
