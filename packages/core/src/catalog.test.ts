import { describe, expect, it } from "@effect/vitest";

import { deepSkyCatalog, searchCatalog, targetsUp } from "./catalog.ts";

// Central Texas, 10 pm CST on 2 December 2026: Orion is rising, Cassiopeia is high.
const site = { latitudeDeg: 31.5, longitudeDeg: -97.1, elevationM: 200 };
const at = new Date("2026-12-03T04:00:00Z");
const fov = { widthDeg: 2.99, heightDeg: 2.0, arcsecPerPx: 1.73 };

describe("deep-sky catalog", () => {
  it("covers more than Messier and NGC", () => {
    const ids = new Set(deepSkyCatalog().map((object) => object.id.split(/[\s-]/)[0]));
    for (const prefix of ["M", "NGC", "IC", "Sh2", "B", "LDN", "vdB", "Abell", "SNR"]) {
      expect(ids).toContain(prefix);
    }
  });

  it("finds objects by designation, cross-identification or common name", () => {
    expect(searchCatalog("m31")[0]).toMatchObject({ id: "M 31", name: "Andromeda Galaxy" });
    expect(searchCatalog("NGC 224")[0]?.id).toBe("M 31");
    expect(searchCatalog("abell 21")[0]).toMatchObject({ id: "Sh2-274", name: "Medusa Nebula" });
    expect(searchCatalog("horsehead")[0]?.id).toBe("B 33");
    expect(searchCatalog("")).toEqual([]);
  });
});

describe("targetsUp", () => {
  const result = targetsUp({ site, at, minAltitudeDeg: 30, fov, limit: 50 });

  it("lists only objects above the minimum altitude, ranked for tonight", () => {
    expect(result.evaluatedAt).toEqual(at);
    expect(result.dark?.end.getTime()).toBeGreaterThan(at.getTime());
    expect(result.targets.length).toBe(50);
    expect(result.total).toBeGreaterThan(50);
    for (const target of result.targets) {
      expect(target.altitudeDeg).toBeGreaterThanOrEqual(30);
      expect(target.minutesUp).toBeGreaterThan(0);
    }
    const ids = targetsUp({ site, at, minAltitudeDeg: 30, fov, limit: 5000 }).targets.map(
      (target) => target.id,
    );
    expect(ids).toContain("M 45");
    // Centaurus never clears 30° from Texas.
    expect(ids).not.toContain("NGC 5128");
  });

  it("filters by kind and reports how the object fills the frame", () => {
    const dark = targetsUp({ site, at, minAltitudeDeg: 20, fov, kinds: ["dark"], limit: 20 });
    expect(dark.targets.every((target) => target.kind === "dark")).toBe(true);
    const pleiades = targetsUp({ site, at, minAltitudeDeg: 0, fov, query: "Pleiades", limit: 1 });
    expect(pleiades.targets[0]?.fill).toBeGreaterThan(0.5);
  });

  it("still ranks tiny objects down while the camera is off and the field unknown", () => {
    const blind = targetsUp({ site, at, minAltitudeDeg: 30, limit: 10 });
    expect(blind.targets.every((target) => target.fill === undefined)).toBe(true);
    expect(blind.targets.every((target) => target.majorArcmin >= 6)).toBe(true);
  });

  it("searches the whole sky when given a query, even below the horizon", () => {
    const found = targetsUp({ site, at, minAltitudeDeg: 30, query: "Centaurus A", limit: 5 });
    expect(found.targets[0]?.id).toBe("NGC 5128");
    expect(found.targets[0]!.altitudeDeg).toBeLessThan(30);
  });

  it("looks ahead to dusk in daylight", () => {
    const noon = new Date("2026-12-02T18:00:00Z");
    const ahead = targetsUp({ site, at: noon, minAltitudeDeg: 30, limit: 5 });
    expect(ahead.evaluatedAt.getTime()).toBeGreaterThan(noon.getTime());
    expect(ahead.targets.length).toBe(5);
  });
});
