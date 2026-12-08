import { describe, expect, it } from "@effect/vitest";

import { parseTargetsBlock } from "./targets.ts";

const m42 = {
  id: "M42",
  name: "Orion Nebula",
  kind: "emission",
  raDeg: 83.82,
  decDeg: -5.39,
  majorArcmin: 85,
  minorArcmin: 60,
  aliases: [],
  altitudeDeg: 41,
  azimuthDeg: 170,
  minutesUp: 240,
  moonSeparationDeg: 90,
};

describe("mc-targets blocks", () => {
  it("parses targets with the rig's field of view", () => {
    expect(parseTargetsBlock(JSON.stringify({ fov: { widthDeg: 3, heightDeg: 2 }, targets: [m42] }))).toEqual({
      fov: { widthDeg: 3, heightDeg: 2 },
      targets: [m42],
    });
    expect(parseTargetsBlock(JSON.stringify({ fov: null, targets: [m42] }))).toEqual({ targets: [m42] });
  });

  it("rejects incomplete blocks", () => {
    expect(parseTargetsBlock('{"targets":[{"id":"M42"')).toBeNull();
    expect(parseTargetsBlock(JSON.stringify({ targets: [] }))).toBeNull();
    expect(parseTargetsBlock(JSON.stringify({ targets: [{ ...m42, raDeg: "x" }] }))).toBeNull();
  });
});
