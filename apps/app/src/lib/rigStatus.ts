import type {
  ObservatoryDeviceKind,
  ObservatoryStatus,
} from "@mission-control/protocol/observatory";

export type Tone = "good" | "busy" | "idle" | "bad";

/** What a rig is doing, in one or two words, for the fleet card and the rig header. */
export function rigActivity(
  status: ObservatoryStatus | null | undefined,
  error?: string | null,
): { readonly label: string; readonly tone: Tone } {
  if (!status) return error ? { label: "Offline", tone: "bad" } : { label: "…", tone: "idle" };
  switch (status.control.state) {
    case "notConfigured":
      return { label: "Not set up", tone: "idle" };
    case "offline":
      return { label: "Offline", tone: "bad" };
  }
  if (status.safe === false) return { label: "Unsafe", tone: "bad" };
  if (status.sequence?.running) return { label: "Imaging", tone: "good" };
  if (status.mount?.slewing) return { label: "Slewing", tone: "busy" };
  if (status.camera?.exposing) return { label: "Exposing", tone: "busy" };
  if (status.mount?.parked) return { label: "Parked", tone: "idle" };
  if (status.mount?.tracking) return { label: "Tracking", tone: "busy" };
  return { label: "Ready", tone: "idle" };
}

/** The target the rig is on: the running sequence's current step, else the last frame's target. */
export function currentTarget(status: ObservatoryStatus | null | undefined): string | undefined {
  if (!status) return undefined;
  if (status.sequence?.running) {
    const path = status.sequence.runningPath.slice(1);
    if (path.length > 0) return path[0];
  }
  return status.recentImages?.at(-1)?.targetName || undefined;
}

export const DEVICE_LABEL: Record<ObservatoryDeviceKind, string> = {
  mount: "Mount",
  camera: "Camera",
  filterWheel: "Filter wheel",
  focuser: "Focuser",
  rotator: "Rotator",
  guider: "Guider",
  dome: "Dome",
  flatPanel: "Flat panel",
  switch: "Switch",
  weather: "Weather",
  safetyMonitor: "Safety",
};

/** A short live reading for a device row, e.g. "Tracking · Alt 54°" or "−10.0°C · cooler on". */
export function deviceReading(
  kind: ObservatoryDeviceKind,
  status: ObservatoryStatus,
): string | undefined {
  switch (kind) {
    case "mount": {
      const m = status.mount;
      if (!m) return undefined;
      const state = m.parked ? "Parked" : m.slewing ? "Slewing" : m.tracking ? "Tracking" : "Idle";
      return m.parked ? state : `${state} · Alt ${Math.round(m.altitudeDeg)}°`;
    }
    case "camera": {
      const c = status.camera;
      if (!c) return undefined;
      const parts = [c.exposing ? "Exposing" : undefined];
      if (c.temperatureC !== undefined) parts.push(`${c.temperatureC.toFixed(1)}°C`);
      if (c.coolerOn) parts.push("cooler on");
      return parts.filter(Boolean).join(" · ") || undefined;
    }
    case "filterWheel":
      return status.currentFilter;
    case "focuser":
      return status.focuser
        ? `${status.focuser.moving ? "Moving · " : ""}Position ${status.focuser.position}`
        : undefined;
    case "flatPanel": {
      const f = status.flatPanel;
      if (!f) return undefined;
      return [f.coverState !== "unknown" ? `Cover ${f.coverState}` : undefined, f.lightOn ? "light on" : undefined]
        .filter(Boolean)
        .join(" · ") || undefined;
    }
    case "safetyMonitor":
      return status.safe === undefined ? undefined : status.safe ? "Safe" : "Unsafe";
    default:
      return undefined;
  }
}

/** Devices the rig has, set up first in a fixed order; the rest are "not set up". */
export function splitDevices(status: ObservatoryStatus) {
  const order = Object.keys(DEVICE_LABEL) as ObservatoryDeviceKind[];
  const byKind = new Map(status.devices.map((device) => [device.kind, device]));
  const present = order
    .map((kind) => byKind.get(kind))
    .filter((device) => device !== undefined && (device.connected || (device.configured ?? device.name !== "")));
  const missing = order.filter(
    (kind) =>
      !present.some((device) => device?.kind === kind) &&
      (kind === "rotator" || kind === "dome" || byKind.has(kind)),
  );
  return { present: present as NonNullable<(typeof present)[number]>[], missing };
}

/** "2 min ago" style age for an ISO timestamp. */
export function ago(iso: string, now = Date.now()): string {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours} h ago`;
  return hours < 48 ? "yesterday" : `${Math.round(hours / 24)} days ago`;
}
