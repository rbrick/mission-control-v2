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
 * from north through east (the convention NINA and most framing tools use). Order: top-left,
 * top-right, bottom-right, bottom-left, where "top" is the sensor edge the angle points at.
 */
export const sensorCorners = (fov: FieldOfView, positionAngleDeg: number): PlaneOffset[] => {
  const angle = positionAngleDeg * RAD;
  // At angle 0 the sensor's top faces north and its right side faces west.
  const up = { east: Math.sin(angle), north: Math.cos(angle) };
  const right = { east: -Math.cos(angle), north: Math.sin(angle) };
  const halfW = fov.widthDeg / 2;
  const halfH = fov.heightDeg / 2;
  return [
    [-halfW, halfH],
    [halfW, halfH],
    [halfW, -halfH],
    [-halfW, -halfH],
  ].map(([u, v]) => ({
    east: right.east * u! + up.east * v!,
    north: right.north * u! + up.north * v!,
  }));
};
