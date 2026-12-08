/**
 * Framing geometry: a camera's field of view, and the gnomonic (TAN) projection that maps sky
 * coordinates to a flat view around a center, as sky survey cutouts are drawn.
 */

export interface Optics {
  readonly widthPx: number;
  readonly heightPx: number;
  readonly pixelSizeUm: number;
  readonly focalLengthMm: number;
}

export interface FieldOfView {
  readonly widthDeg: number;
  readonly heightDeg: number;
  readonly arcsecPerPx: number;
}

export interface SkyPoint {
  readonly raDeg: number;
  readonly decDeg: number;
}

/** Offsets on the tangent plane, in degrees: east and north are positive. */
export interface PlaneOffset {
  readonly east: number;
  readonly north: number;
}

/** A target framed by the user: sensor center and position angle (north through east). */
export interface Framing {
  readonly targetName?: string | undefined;
  readonly raDeg: number;
  readonly decDeg: number;
  readonly positionAngleDeg: number;
}

const RAD = Math.PI / 180;

export const fieldOfView = (optics: Optics): FieldOfView => {
  const sensorAngleDeg = (sizeMm: number) =>
    (2 * Math.atan(sizeMm / 2 / optics.focalLengthMm)) / RAD;
  return {
    widthDeg: sensorAngleDeg((optics.widthPx * optics.pixelSizeUm) / 1000),
    heightDeg: sensorAngleDeg((optics.heightPx * optics.pixelSizeUm) / 1000),
    arcsecPerPx: (206.265 * optics.pixelSizeUm) / optics.focalLengthMm,
  };
};

/** Where `point` falls on the tangent plane at `center`, in degrees (tan of the angle). */
export const project = (center: SkyPoint, point: SkyPoint): PlaneOffset => {
  const dec0 = center.decDeg * RAD;
  const dec = point.decDeg * RAD;
  const dRa = (point.raDeg - center.raDeg) * RAD;
  const cosC = Math.sin(dec0) * Math.sin(dec) + Math.cos(dec0) * Math.cos(dec) * Math.cos(dRa);
  return {
    east: (Math.cos(dec) * Math.sin(dRa)) / cosC / RAD,
    north:
      (Math.cos(dec0) * Math.sin(dec) - Math.sin(dec0) * Math.cos(dec) * Math.cos(dRa)) /
      cosC /
      RAD,
  };
};

/** The sky point at `offset` on the tangent plane at `center`; the inverse of `project`. */
export const unproject = (center: SkyPoint, offset: PlaneOffset): SkyPoint => {
  const x = offset.east * RAD;
  const y = offset.north * RAD;
  const rho = Math.hypot(x, y);
  if (rho === 0) return center;
  const c = Math.atan(rho);
  const dec0 = center.decDeg * RAD;
  const dec = Math.asin(Math.cos(c) * Math.sin(dec0) + (y * Math.sin(c) * Math.cos(dec0)) / rho);
  const ra =
    center.raDeg * RAD +
    Math.atan2(
      x * Math.sin(c),
      rho * Math.cos(dec0) * Math.cos(c) - y * Math.sin(dec0) * Math.sin(c),
    );
  return { raDeg: (((ra / RAD) % 360) + 360) % 360, decDeg: dec / RAD };
};

/**
 * The sensor's corners on the tangent plane at its own center, for a position angle measured
 * from north through east (the convention NINA and most framing tools use).
 */
export const sensorCorners = (fov: FieldOfView, positionAngleDeg: number): PlaneOffset[] => {
  const angle = positionAngleDeg * RAD;
  // At angle 0 the sensor's top faces north and its right side faces west.
  const up = { east: Math.sin(angle), north: Math.cos(angle) };
  const right = { east: -Math.cos(angle), north: Math.sin(angle) };
  const halfW = fov.widthDeg / 2;
  const halfH = fov.heightDeg / 2;
  const corners: ReadonlyArray<readonly [number, number]> = [
    [-halfW, halfH],
    [halfW, halfH],
    [halfW, -halfH],
    [-halfW, -halfH],
  ];
  return corners.map(([u, v]) => ({
    east: right.east * u + up.east * v,
    north: right.north * u + up.north * v,
  }));
};

/** A DSS2 color cutout from CDS's hips2fits service, north up and east left. */
export const skyCutoutUrl = (
  center: SkyPoint,
  fovDeg: number,
  widthPx: number,
  heightPx: number = widthPx,
) =>
  `https://alasky.cds.unistra.fr/hips-image-services/hips2fits?${new URLSearchParams({
    hips: "CDS/P/DSS2/color",
    width: String(Math.round(widthPx)),
    height: String(Math.round(heightPx)),
    fov: fovDeg.toFixed(4),
    projection: "TAN",
    coordsys: "icrs",
    ra: center.raDeg.toFixed(5),
    dec: center.decDeg.toFixed(5),
    format: "jpg",
  }).toString()}`;

const PREVIEW_WIDTH_PX = 320;

/**
 * A target thumbnail. With the rig's field of view it shows the target as the camera would;
 * otherwise a field a few times the target's size.
 */
export const targetPreviewUrl = (
  target: SkyPoint & { readonly majorArcmin: number },
  fov: { readonly widthDeg: number; readonly heightDeg: number } | undefined,
) => {
  const widthDeg = fov?.widthDeg ?? Math.max((target.majorArcmin * 2.5) / 60, 0.3);
  const aspect = fov === undefined ? 2 / 3 : fov.heightDeg / fov.widthDeg;
  return skyCutoutUrl(target, widthDeg, PREVIEW_WIDTH_PX, PREVIEW_WIDTH_PX * aspect);
};

/** How a target sits in the frame, from its `fill` (major axis over sensor width). */
export const frameFit = (fill: number | undefined): "small" | "mosaic" | null =>
  fill === undefined ? null : fill < 0.15 ? "small" : fill > 1.4 ? "mosaic" : null;

export const FRAME_BLOCK_LANGUAGE = "mc-frame";

/** Parses the JSON an agent puts in an `mc-frame` fenced block; null when it isn't a framing. */
export const parseFrameBlock = (code: string): Framing | null => {
  let value: unknown;
  try {
    value = JSON.parse(code);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { target, raDeg, decDeg, positionAngleDeg } = value as Record<string, unknown>;
  if (typeof raDeg !== "number" || typeof decDeg !== "number") return null;
  return {
    ...(typeof target === "string" ? { targetName: target } : {}),
    raDeg,
    decDeg,
    positionAngleDeg: typeof positionAngleDeg === "number" ? positionAngleDeg : 0,
  };
};

/** Agent-facing text describing a framing, so it stays in English like the prompt it joins. */
export const framingPrompt = (framing: Framing, fovLabel?: string) =>
  `Framing for ${framing.targetName ?? "the target"}: center RA ${framing.raDeg.toFixed(4)}°, Dec ${framing.decDeg.toFixed(4)}°, rotation ${Math.round(framing.positionAngleDeg)}°${fovLabel ? ` (field ${fovLabel})` : ""}.`;

export type ChatSegment =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "code"; readonly language: string; readonly code: string };

/** Splits an agent reply into prose and fenced code blocks so rich blocks can render inline. */
export const splitChatSegments = (reply: string): ChatSegment[] => {
  const segments: ChatSegment[] = [];
  const fence = /```([\w-]*)[^\n]*\n([\s\S]*?)```/g;
  let cursor = 0;
  for (const match of reply.matchAll(fence)) {
    const before = reply.slice(cursor, match.index).trim();
    if (before) segments.push({ type: "text", text: before });
    segments.push({ type: "code", language: match[1] ?? "", code: (match[2] ?? "").trimEnd() });
    cursor = match.index + match[0].length;
  }
  const rest = reply.slice(cursor).trim();
  if (rest) segments.push({ type: "text", text: rest });
  return segments;
};
