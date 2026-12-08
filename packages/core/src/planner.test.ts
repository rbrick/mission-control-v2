// @effect-diagnostics globalDate:off - astronomy-engine plans are expressed with native Date values.
import { describe, expect, it } from "@effect/vitest";

import { allocateExposures, planNight } from "./planner.ts";
import { parseSesame } from "./target.ts";

const PHILADELPHIA = { latitudeDeg: 40, longitudeDeg: -75, elevationM: 50 };
const M42 = { name: "M42", raDeg: 83.822, decDeg: -5.391 };

describe("planNight", () => {
  it("finds M42's winter window inside darkness, peaking at its transit altitude", () => {
    const plan = planNight({
      site: PHILADELPHIA,
      target: M42,
      from: new Date("2026-01-15T18:00:00Z"),
      minAltitudeDeg: 30,
    });
    if (plan.dark === undefined || plan.window === undefined) throw new Error("expected a window");
    expect(plan.window.start.getTime()).toBeGreaterThanOrEqual(plan.dark.start.getTime());
    expect(plan.window.end.getTime()).toBeLessThanOrEqual(plan.dark.end.getTime());
    expect(plan.window.minutes).toBeGreaterThan(180);
    // Transit altitude is 90° − |latitude − declination| = 44.6°.
    expect(plan.window.peakAltitudeDeg).toBeCloseTo(44.6, 0);
  });

  it("plans the rest of the night when asked after dark", () => {
    const from = new Date("2026-01-16T04:00:00Z");
    const plan = planNight({ site: PHILADELPHIA, target: M42, from, minAltitudeDeg: 30 });
    expect(plan.dark?.start).toEqual(from);
  });

  it("has no window for a target that never clears the horizon", () => {
    const plan = planNight({
      site: PHILADELPHIA,
      target: { name: "south", raDeg: 100, decDeg: -80 },
      from: new Date("2026-01-15T18:00:00Z"),
      minAltitudeDeg: 30,
    });
    expect(plan.dark).toBeDefined();
    expect(plan.window).toBeUndefined();
  });

  it("has no darkness near midsummer far north", () => {
    const plan = planNight({
      site: { latitudeDeg: 65, longitudeDeg: 25, elevationM: 0 },
      target: M42,
      from: new Date("2026-06-21T12:00:00Z"),
      minAltitudeDeg: 30,
    });
    expect(plan.dark).toBeUndefined();
    expect(plan.window).toBeUndefined();
  });
});

describe("allocateExposures", () => {
  it("splits the window after setup across filters, counting per-frame overhead", () => {
    expect(
      allocateExposures({
        windowMinutes: 135,
        filters: [
          { name: "R", exposureSec: 120 },
          { name: "G", exposureSec: 120 },
          { name: "B", exposureSec: 120, weight: 2 },
        ],
        setupMinutes: 15,
        overheadSec: 8,
      }),
    ).toEqual([
      { name: "R", exposureSec: 120, count: 14 },
      { name: "G", exposureSec: 120, count: 14 },
      { name: "B", exposureSec: 120, count: 28 },
    ]);
  });

  it("allocates nothing when setup outlasts the window", () => {
    expect(
      allocateExposures({
        windowMinutes: 10,
        filters: [{ name: "L", exposureSec: 60 }],
        setupMinutes: 15,
        overheadSec: 8,
      }),
    ).toEqual([{ name: "L", exposureSec: 60, count: 0 }]);
  });
});

describe("parseSesame", () => {
  it("reads the J2000 position line", () => {
    const body = "# M42\t#Q1\n%C.0 HII\n%J 83.82010000 -5.38760000 = 05 35 16.8    -05 23 15\n";
    expect(parseSesame(body)).toEqual({ raDeg: 83.8201, decDeg: -5.3876 });
  });

  it("finds nothing in a miss", () => {
    expect(parseSesame("# Nope\t#Q2\n#! *** NNNothing found *** \n")).toBeUndefined();
  });
});
