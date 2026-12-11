import type { ObservatoryStatus } from "@discovery/protocol/observatory";

/** idle: grey, ok: green, busy: pulsing amber, bad: red. */
export type Dot = "idle" | "ok" | "busy" | "bad";
export type Reading = { readonly dot: Dot; readonly text: string };

const signed = (n: number, digits = 1) => `${n < 0 ? "−" : ""}${Math.abs(n).toFixed(digits)}`;
export const formatTemp = (c: number, digits = 1) => `${signed(c, digits)}°C`;
const altAz = (m: NonNullable<ObservatoryStatus["mount"]>) =>
  `Alt ${m.altitudeDeg.toFixed(1)}° Az ${m.azimuthDeg.toFixed(1)}°`;

export function mountReading(status: ObservatoryStatus, activity?: string): Reading | undefined {
  const m = status.mount;
  if (!m) return undefined;
  if (activity) return { dot: "busy", text: `${activity} · ${altAz(m)}` };
  if (m.parked) return { dot: "idle", text: "Parked" };
  if (m.slewing) return { dot: "busy", text: `Slewing · ${altAz(m)}` };
  if (m.atHome) return { dot: "idle", text: `At home · tracking ${m.tracking ? "on" : "off"}` };
  return m.tracking
    ? { dot: "ok", text: `Tracking · ${altAz(m)}` }
    : { dot: "idle", text: `Tracking off · ${altAz(m)}` };
}

/** Within this many degrees of the target counts as there. */
export const AT_TARGET_C = 1;

export function cameraReading(status: ObservatoryStatus): Reading | undefined {
  const c = status.camera;
  if (!c) return undefined;
  const prefix = c.exposing ? "Exposing · " : "";
  if (c.temperatureC === undefined) return { dot: c.exposing ? "busy" : "idle", text: c.exposing ? "Exposing" : "No temperature" };
  const temp = formatTemp(c.temperatureC);
  const power = c.coolerPowerPct === undefined ? "" : ` · ${Math.round(c.coolerPowerPct)}%`;
  if (!c.coolerOn) return { dot: c.exposing ? "busy" : "idle", text: `${prefix}${temp} · cooler off` };
  const target = c.targetTemperatureC;
  if (target !== undefined && Math.abs(c.temperatureC - target) > AT_TARGET_C) {
    return { dot: "busy", text: `${prefix}${temp} → ${formatTemp(target, 0)}${power}` };
  }
  return { dot: "ok", text: `${prefix}${temp}${power ? `${power} power` : " · cooler on"}` };
}

export function focuserReading(status: ObservatoryStatus, target?: number, autofocusing?: boolean): Reading | undefined {
  const f = status.focuser;
  if (!f) return undefined;
  const pos = f.position.toLocaleString("en-US");
  if (autofocusing) return { dot: "busy", text: `Autofocus running · ${pos}` };
  if (f.moving || (target !== undefined && target !== f.position)) {
    return { dot: "busy", text: target === undefined ? `Moving · ${pos}` : `${pos} → ${target.toLocaleString("en-US")}` };
  }
  return { dot: "idle", text: `Position ${pos}` };
}

export function filterReading(status: ObservatoryStatus, target?: string): Reading | undefined {
  const current = status.currentFilter;
  if (target && target !== current) return { dot: "busy", text: `${current ?? "?"} → ${target}` };
  if (status.filterMoving) return { dot: "busy", text: "Moving" };
  return current ? { dot: "ok", text: `Filter ${current}` } : undefined;
}

export function rotatorReading(status: ObservatoryStatus, target?: number): Reading | undefined {
  const r = status.rotator;
  if (!r) return undefined;
  const pos = `${r.mechanicalPositionDeg.toFixed(1)}°`;
  if (r.moving || (target !== undefined && Math.abs(target - r.mechanicalPositionDeg) >= 0.5)) {
    return { dot: "busy", text: target === undefined ? `Moving · ${pos}` : `${pos} → ${target.toFixed(1)}°` };
  }
  return { dot: "ok", text: `Mechanical ${pos}` };
}

/** Light on behind a closed cover is normal (flats). On while the cover is open or moving is a problem. */
export type LightWarning = "none" | "flats" | "exposed";

export function flatPanelReading(status: ObservatoryStatus): (Reading & { readonly light: LightWarning; readonly lightPct?: number }) | undefined {
  const f = status.flatPanel;
  if (!f) return undefined;
  const range = f.maxBrightness - f.minBrightness;
  const lightPct = f.lightOn ? Math.round(range > 0 ? ((f.brightness - f.minBrightness) / range) * 100 : 100) : undefined;
  const light: LightWarning = !f.lightOn ? "none" : f.coverState === "closed" ? "flats" : "exposed";
  switch (f.coverState) {
    case "open":
      return { dot: "ok", text: "Cover open", light, lightPct };
    case "closed":
      return { dot: "idle", text: "Cover closed", light, lightPct };
    case "moving":
      return { dot: "busy", text: "Cover moving", light, lightPct };
    case "error":
      return { dot: "bad", text: "Cover reports an error", light, lightPct };
    default:
      return { dot: "idle", text: f.supportsOpenClose ? "Cover position unknown" : "No cover", light, lightPct };
  }
}

/** PHD2 states, through NINA, in a few words. */
export function guiderPhase(state: string | undefined): "guiding" | "calibrating" | "idle" | "lost" {
  const s = (state ?? "").toLowerCase();
  if (s.includes("calibrat")) return "calibrating";
  if (s.includes("lost")) return "lost";
  if (s.includes("guid")) return "guiding";
  return "idle";
}

export function guiderReading(state: string | undefined, rmsArcsec?: number): Reading {
  switch (guiderPhase(state)) {
    case "guiding":
      return { dot: "ok", text: rmsArcsec === undefined ? "Guiding" : `Guiding · ${rmsArcsec.toFixed(2)}″ RMS` };
    case "calibrating":
      return { dot: "busy", text: "Calibrating" };
    case "lost":
      return { dot: "bad", text: "Star lost" };
    default:
      return { dot: "idle", text: state && state.trim() ? state : "Idle" };
  }
}
