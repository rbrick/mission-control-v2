import { describe, expect, it } from "@effect/vitest";

import {
  fieldOfView,
  frameFit,
  parseFrameBlock,
  project,
  sensorCorners,
  splitChatSegments,
  targetPreviewUrl,
  unproject,
} from "./framing.ts";

describe("framing geometry", () => {
  it("computes a camera's field of view", () => {
    const fov = fieldOfView({ widthPx: 6248, heightPx: 4176, pixelSizeUm: 3.76, focalLengthMm: 400 });
    expect(fov.widthDeg).toBeCloseTo(3.36, 2);
    expect(fov.heightDeg).toBeCloseTo(2.25, 2);
    expect(fov.arcsecPerPx).toBeCloseTo(1.94, 2);
  });

  it("round-trips project and unproject near the pole and across RA zero", () => {
    for (const center of [
      { raDeg: 0.5, decDeg: 10 },
      { raDeg: 83.8, decDeg: -5.4 },
      { raDeg: 10, decDeg: 88 },
    ]) {
      const point = { raDeg: (center.raDeg + 359) % 360, decDeg: center.decDeg - 0.7 };
      const back = unproject(center, project(center, point));
      expect(back.raDeg).toBeCloseTo(point.raDeg, 6);
      expect(back.decDeg).toBeCloseTo(point.decDeg, 6);
    }
  });

  it("puts the sensor's long side east-west at angle zero", () => {
    const [topLeft, topRight] = sensorCorners({ widthDeg: 2, heightDeg: 1, arcsecPerPx: 1 }, 0);
    expect(topLeft!.north).toBeCloseTo(0.5);
    expect(Math.abs(topRight!.east - topLeft!.east)).toBeCloseTo(2);
  });
});

describe("framing helpers", () => {
  it("sizes previews to the rig's aspect", () => {
    const url = new URL(
      targetPreviewUrl({ raDeg: 1, decDeg: 2, majorArcmin: 30 }, { widthDeg: 3, heightDeg: 2 }),
    );
    expect(url.searchParams.get("width")).toBe("320");
    expect(url.searchParams.get("height")).toBe("213");
    expect(url.searchParams.get("fov")).toBe("3.0000");
  });

  it("classifies frame fit", () => {
    expect(frameFit(undefined)).toBeNull();
    expect(frameFit(0.1)).toBe("small");
    expect(frameFit(0.6)).toBeNull();
    expect(frameFit(2)).toBe("mosaic");
  });

  it("parses mc-frame blocks and rejects malformed ones", () => {
    expect(parseFrameBlock('{"target":"M42","raDeg":83.8,"decDeg":-5.4}')).toEqual({
      targetName: "M42",
      raDeg: 83.8,
      decDeg: -5.4,
      positionAngleDeg: 0,
    });
    expect(parseFrameBlock('{"raDeg":"x"}')).toBeNull();
    expect(parseFrameBlock("{not json")).toBeNull();
  });

  it("splits replies into prose and fenced blocks", () => {
    expect(splitChatSegments('Here.\n```mc-frame\n{"raDeg":1,"decDeg":2}\n```\nDrag it.')).toEqual([
      { type: "text", text: "Here." },
      { type: "code", language: "mc-frame", code: '{"raDeg":1,"decDeg":2}' },
      { type: "text", text: "Drag it." },
    ]);
  });
});
