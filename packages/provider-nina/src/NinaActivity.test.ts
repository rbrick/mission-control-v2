import { describe, expect, it } from "@effect/vitest";

import { guidingHistory, imageSummary, sequenceActivity } from "./NinaActivity.ts";

describe("sequenceActivity", () => {
  it("follows running containers down to the running instruction", () => {
    expect(
      sequenceActivity([
        { Name: "Start", Status: "FINISHED", Items: [] },
        {
          Name: "Targets",
          Status: "RUNNING",
          Items: [
            { Name: "M31", Status: "FINISHED", Items: [] },
            {
              Name: "M42",
              Status: "RUNNING",
              Items: [
                { Name: "Center", Status: "FINISHED" },
                {
                  Name: "Smart Exposure",
                  Status: "RUNNING",
                  Items: [{ Name: "Take Exposure", Status: "RUNNING" }],
                },
              ],
            },
          ],
        },
        { GlobalTriggers: [] },
      ]),
    ).toEqual({
      running: true,
      runningPath: ["Targets", "M42", "Smart Exposure", "Take Exposure"],
      loadedTargets: ["M31", "M42"],
    });
  });

  it("extracts loaded targets while idle and skips non-container gate items", () => {
    expect(
      sequenceActivity([
        { Name: "Start", Status: "CREATED", Items: [] },
        {
          Name: "Targets",
          Status: "CREATED",
          Items: [
            { Name: "Wait for Altitude", Status: "CREATED" },
            { Name: "Horsehead Nebula", Status: "CREATED", Items: [] },
            { Name: "Horsehead Nebula", Status: "CREATED", Items: [] },
          ],
        },
        { Name: "End", Status: "CREATED", Items: [] },
      ]),
    ).toEqual({
      running: false,
      runningPath: [],
      loadedTargets: ["Horsehead Nebula"],
    });
  });

  it("reports an idle sequencer without loadedTargets when empty and ignores shapes it does not know", () => {
    expect(sequenceActivity([{ Name: "Start", Status: "CREATED", Items: [] }])).toEqual({
      running: false,
      runningPath: [],
    });
    expect(sequenceActivity([{ Name: "Targets", Status: "CREATED", Items: [] }])).toEqual({
      running: false,
      runningPath: [],
    });
    expect(sequenceActivity({ unexpected: true })).toBeUndefined();
  });
});

describe("imageSummary", () => {
  const entry = {
    ExposureTime: 120,
    ImageType: "LIGHT",
    Filter: "Ha",
    Date: "2026-11-30T03:12:00",
    TargetName: "M42",
    HFR: 2.31,
    Stars: 812,
  };

  it("reads the entry whether or not it comes wrapped in a list", () => {
    const expected = {
      index: 41,
      imageType: "LIGHT",
      takenAt: "2026-11-30T03:12:00",
      targetName: "M42",
      filter: "Ha",
      exposureSec: 120,
      hfr: 2.31,
      stars: 812,
    };
    expect(imageSummary(41, entry)).toEqual(expected);
    expect(imageSummary(41, [entry])).toEqual(expected);
  });

  it("gives up on an entry without an exposure time", () => {
    expect(imageSummary(0, { Filter: "L" })).toBeUndefined();
    expect(imageSummary(0, "nothing")).toBeUndefined();
  });
});

describe("guidingHistory", () => {
  it("converts guide steps to arcseconds and computes RMS from them", () => {
    const history = guidingHistory({
      PixelScale: 2,
      GuideSteps: [
        { RADistanceRaw: 0.3, DECDistanceRaw: -0.4, Dither: "NaN" },
        { RADistanceRaw: -0.3, DECDistanceRaw: 0.4, Dither: "1.5" },
        { RADistanceRaw: "bad", DECDistanceRaw: 0 },
      ],
    });
    expect(history?.steps).toEqual([
      { raArcsec: 0.6, decArcsec: -0.8, dither: false },
      { raArcsec: -0.6, decArcsec: 0.8, dither: true },
    ]);
    expect(history?.rmsArcsec.ra).toBeCloseTo(0.6);
    expect(history?.rmsArcsec.dec).toBeCloseTo(0.8);
    expect(history?.rmsArcsec.total).toBeCloseTo(1);
  });

  it("gives up without a pixel scale", () => {
    expect(guidingHistory({ GuideSteps: [] })).toBeUndefined();
    expect(guidingHistory({ PixelScale: 0, GuideSteps: [] })).toBeUndefined();
  });
});
