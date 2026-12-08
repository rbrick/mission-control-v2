import { describe, expect, it } from "@effect/vitest";

import { fieldOfView, project, sensorCorners, unproject } from "./framing.ts";

// RyanAstro-PC: RedCat 91 (448 mm) with a 6224 x 4168, 3.76 um sensor.
const redcat = { widthPx: 6224, heightPx: 4168, pixelSizeUm: 3.76, focalLengthMm: 448 };

describe("fieldOfView", () => {
  it("matches the RedCat 91 and ATR2600M", () => {
    const fov = fieldOfView(redcat);
    expect(fov.widthDeg).toBeCloseTo(2.99, 2);
    expect(fov.heightDeg).toBeCloseTo(2.0, 2);
    expect(fov.arcsecPerPx).toBeCloseTo(1.731, 3);
  });
});

describe("project / unproject", () => {
  const soul = { raDeg: 43.68208, decDeg: 60.34031 };

  it("puts the center at the origin and round-trips nearby points", () => {
    expect(project(soul, soul)).toEqual({ east: 0, north: 0 });
    for (const offset of [
      { east: 1.2, north: -0.7 },
      { east: -2.5, north: 1.9 },
    ]) {
      const back = project(soul, unproject(soul, offset));
      expect(back.east).toBeCloseTo(offset.east, 9);
      expect(back.north).toBeCloseTo(offset.north, 9);
    }
  });

  it("maps east to increasing RA and north to increasing Dec", () => {
    const east = unproject(soul, { east: 1, north: 0 });
    const north = unproject(soul, { east: 0, north: 1 });
    expect(east.raDeg).toBeGreaterThan(soul.raDeg);
    expect(north.decDeg).toBeCloseTo(soul.decDeg + 1, 3);
  });

  it("wraps RA across 0 hours", () => {
    expect(unproject({ raDeg: 0.2, decDeg: 10 }, { east: -1, north: 0 }).raDeg).toBeGreaterThan(
      359,
    );
  });
});

describe("sensorCorners", () => {
  const fov = { widthDeg: 3, heightDeg: 2, arcsecPerPx: 1 };

  it("faces north with west on the right at position angle 0", () => {
    const [topLeft, topRight] = sensorCorners(fov, 0);
    expect(topLeft!.east).toBeCloseTo(1.5);
    expect(topLeft!.north).toBeCloseTo(1);
    expect(topRight!.east).toBeCloseTo(-1.5);
  });

  it("turns the top toward east at 90 degrees", () => {
    const [topLeft, topRight] = sensorCorners(fov, 90);
    expect((topLeft!.east + topRight!.east) / 2).toBeCloseTo(1);
    expect((topLeft!.north + topRight!.north) / 2).toBeCloseTo(0);
  });
});
