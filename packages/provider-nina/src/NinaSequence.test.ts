import { describe, expect, it } from "@effect/vitest";

import { toNinaSequenceJson } from "./NinaSequence.ts";

type Node = { readonly [key: string]: unknown };

const sequence = {
  name: "M42 RGB",
  target: { name: "M42", raDeg: 83.8221, decDeg: -5.3911, positionAngleDeg: 90 },
  exposures: [
    { filter: "R", exposureSec: 120, count: 10 },
    { filter: "G", exposureSec: 120, count: 8, gain: 100, binning: 2 },
  ],
  coolToC: -10,
  autofocus: true,
  center: true,
  ditherEvery: 3,
  park: true,
};
const filters = [
  { name: "L", position: 0 },
  { name: "R", position: 1 },
  { name: "G", position: 2 },
];

const shortType = (node: Node) => String(node["$type"]).split(",")[0]!.split(".").pop();
const children = (node: Node) =>
  ((node["Items"] as Node | undefined)?.["$values"] as ReadonlyArray<Node> | undefined) ?? [];
/** Start and End each hold one named group of steps, as hand-built NINA sequences do. */
const steps = (area: Node) => children(children(area)[0]!);
const triggers = (node: Node) =>
  ((node["Triggers"] as Node | undefined)?.["$values"] as ReadonlyArray<Node> | undefined) ?? [];

describe("toNinaSequenceJson", () => {
  const root = JSON.parse(toNinaSequenceJson(sequence, filters)) as Node;
  const [start, targets, end] = children(root);
  const target = children(targets!)[0]!;

  it("lays out NINA's start, target and end areas", () => {
    expect(shortType(root)).toBe("SequenceRootContainer");
    expect(root["Name"]).toBe("M42 RGB");
    expect([start, targets, end].map((node) => shortType(node!))).toEqual([
      "StartAreaContainer",
      "TargetAreaContainer",
      "EndAreaContainer",
    ]);
    expect(children(start!)[0]).toMatchObject({ Name: "Beginning Sequence" });
    expect(steps(start!).map(shortType)).toEqual(["UnparkScope", "CoolCamera"]);
    expect(steps(start!)[1]).toMatchObject({ Temperature: -10, Duration: 6 });
    expect(children(end!)[0]).toMatchObject({ Name: "Ending Sequence" });
    expect(steps(end!).map(shortType)).toEqual(["WarmCamera", "FindHome"]);
  });

  it("runs custom startup and teardown steps in order", () => {
    const custom = JSON.parse(
      toNinaSequenceJson(
        {
          ...sequence,
          startup: [
            "waitUntilSafe",
            "connectAll",
            "cool",
            "openCover",
            "disconnectFlatPanel",
            "findHome",
          ],
          teardown: ["connectFlatPanel", "closeCover", "findHome", "disconnectAll"],
        },
        filters,
      ),
    ) as Node;
    const [customStart, , customEnd] = children(custom);
    expect(steps(customStart!).map(shortType)).toEqual([
      "WaitUntilSafe",
      "ConnectAllEquipment",
      "CoolCamera",
      "OpenCover",
      "DisconnectEquipment",
      "FindHome",
    ]);
    expect(steps(customStart!)[4]).toMatchObject({ SelectedDevice: "Flat Panel" });
    expect(steps(customEnd!).map(shortType)).toEqual([
      "ConnectEquipment",
      "CloseCover",
      "FindHome",
      "DisconnectAllEquipment",
    ]);
  });

  it("follows a full night's template: gates, guiding, and dawn teardown", () => {
    const night = JSON.parse(
      toNinaSequenceJson(
        {
          ...sequence,
          guide: true,
          minAltitudeDeg: 25,
          waitForDusk: true,
          dawnOffsetMin: 10,
          startup: [
            "connectSafetyMonitor",
            "waitUntilSafe",
            "connectAll",
            "findHome",
            "openCover",
            "disconnectFlatPanel",
            "cool",
            "unpark",
          ],
          teardown: [
            "stopGuiding",
            "stopTracking",
            "connectFlatPanel",
            "closeCover",
            "findHome",
            "waitForDawn",
            "warm",
            "disconnectAll",
          ],
        },
        filters,
      ),
    ) as Node;
    const [nightStart, nightTargets, nightEnd] = children(night);
    expect(steps(nightStart!)[0]).toMatchObject({ SelectedDevice: "Safety Monitor" });
    expect(children(nightTargets!).map(shortType)).toEqual([
      "WaitForAltitude",
      "WaitForTime",
      "DeepSkyObjectContainer",
    ]);
    expect(children(nightTargets!)[0]).toMatchObject({
      AboveOrBelow: ">",
      Data: { Offset: 25, Comparator: 3 },
    });
    expect(children(nightTargets!)[1]).toMatchObject({
      SelectedProvider: { $type: expect.stringContaining("DuskProvider") },
    });
    expect(children(children(nightTargets!)[2]!).map(shortType)).toEqual([
      "CenterAndRotate",
      "RunAutofocus",
      "StartGuiding",
      "SequentialContainer",
    ]);
    expect(steps(nightEnd!).map(shortType)).toEqual([
      "StopGuiding",
      "SetTracking",
      "ConnectEquipment",
      "CloseCover",
      "FindHome",
      "WaitForTime",
      "WarmCamera",
      "DisconnectAllEquipment",
    ]);
    expect(steps(nightEnd!)[1]).toMatchObject({ TrackingMode: 5 });
    const imaging = children(children(nightTargets!)[2]!)[3]!;
    const conditions = (imaging["Conditions"] as Node)["$values"] as ReadonlyArray<Node>;
    expect(conditions.map(shortType)).toEqual(["TimeCondition", "AltitudeCondition"]);
    expect(conditions[0]).toMatchObject({
      SelectedProvider: { $type: expect.stringContaining(".DawnProvider,") },
    });
    expect(conditions[1]).toMatchObject({ Data: { Offset: 25, Comparator: 1 } });
    expect(steps(nightEnd!)[5]).toMatchObject({
      MinutesOffset: 10,
      SelectedProvider: { $type: expect.stringContaining("NauticalDawnProvider") },
    });
  });

  it("writes the target in NINA's sexagesimal coordinates", () => {
    expect(shortType(target)).toBe("DeepSkyObjectContainer");
    expect(target["Target"]).toMatchObject({
      TargetName: "M42",
      PositionAngle: 90,
      InputCoordinates: {
        RAHours: 5,
        RAMinutes: 35,
        RASeconds: 17.304,
        NegativeDec: true,
        DecDegrees: -5,
        DecMinutes: 23,
        DecSeconds: 27.96,
      },
    });
  });

  it("centers and rotates, focuses, then images under flip and refocus triggers", () => {
    expect(children(target).map(shortType)).toEqual([
      "CenterAndRotate",
      "RunAutofocus",
      "SequentialContainer",
    ]);
    expect(children(target)[0]).toMatchObject({ PositionAngle: 90 });
    const imaging = children(target)[2]!;
    expect(imaging["Name"]).toBe("Target Imaging Instructions");
    expect(triggers(imaging).map(shortType)).toEqual([
      "MeridianFlipTrigger",
      "AutofocusAfterHFRIncreaseTrigger",
      "AutofocusAfterFilterChange",
    ]);
    expect(triggers(imaging)[1]).toMatchObject({ Amount: 5, SampleSize: 10 });
    expect(children(triggers(imaging)[1]!["TriggerRunner"] as Node).map(shortType)).toEqual([
      "RunAutofocus",
    ]);
    expect(children(imaging).map(shortType)).toEqual(["SmartExposure", "SmartExposure"]);
    const green = children(imaging)[1]!;
    expect(children(green).map(shortType)).toEqual(["SwitchFilter", "TakeExposure"]);
    expect(children(green)[0]).toMatchObject({ Filter: { _name: "G", _position: 2 } });
    expect(children(green)[1]).toMatchObject({
      ExposureTime: 120,
      Gain: 100,
      Binning: { X: 2, Y: 2 },
      ImageType: "LIGHT",
    });
    expect(green["Conditions"]).toMatchObject({ $values: [{ Iterations: 8 }] });
    expect(green["Triggers"]).toMatchObject({ $values: [{ AfterExposures: 3 }] });
  });

  it("only slews, skips focus and leaves the camera alone when asked", () => {
    const plain = JSON.parse(
      toNinaSequenceJson(
        {
          name: sequence.name,
          target: sequence.target,
          autofocus: false,
          center: false,
          park: false,
          exposures: [{ exposureSec: 30, count: 2 }],
        },
        [],
      ),
    ) as Node;
    const [plainStart, plainTargets, plainEnd] = children(plain);
    const plainTarget = children(plainTargets!)[0]!;
    expect(steps(plainStart!).map(shortType)).toEqual(["UnparkScope"]);
    expect(children(plainTarget).map(shortType)).toEqual([
      "SlewScopeToRaDec",
      "SequentialContainer",
    ]);
    const plainImaging = children(plainTarget)[1]!;
    expect(triggers(plainImaging).map(shortType)).toEqual(["MeridianFlipTrigger"]);
    expect(children(children(plainImaging)[0]!).map(shortType)).toEqual(["TakeExposure"]);
    expect(steps(plainEnd!)).toEqual([]);
  });

  // Newtonsoft resolves a $ref only to an object it has already read.
  it("defines every $id once and before any $ref to it", () => {
    const seen = new Set<string>();
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(walk);
      if (value === null || typeof value !== "object") return;
      const node = value as Node;
      if (typeof node["$ref"] === "string") {
        expect(seen.has(node["$ref"])).toBe(true);
        return;
      }
      if (typeof node["$id"] === "string") {
        expect(seen.has(node["$id"])).toBe(false);
        seen.add(node["$id"]);
      }
      Object.values(node).forEach(walk);
    };
    walk(root);
    expect(seen.size).toBeGreaterThan(20);
  });

  it("adds Sequencer Powerups' When Becomes Unsafe to the imaging group only when asked", () => {
    const imagingOf = (json: string) => {
      const root = JSON.parse(json) as Node;
      const dso = children(children(root)[1]!).at(-1)!;
      return children(dso).at(-1)!;
    };
    const triggerTypes = (node: Node) =>
      (((node["Triggers"] as Node)["$values"] as ReadonlyArray<Node>) ?? []).map((t) =>
        String(t["$type"]),
      );
    expect(triggerTypes(imagingOf(toNinaSequenceJson(sequence, filters)))).not.toContain(
      "WhenPlugin.When.WhenUnsafe, WhenPlugin",
    );

    const imaging = imagingOf(
      toNinaSequenceJson({ ...sequence, onUnsafe: ["stopGuiding", "findHome"] }, filters),
    );
    const unsafe = ((imaging["Triggers"] as Node)["$values"] as ReadonlyArray<Node>)[0]!;
    const instructions = unsafe["Instructions"] as Node;
    expect(unsafe).toMatchObject({
      $type: "WhenPlugin.When.WhenUnsafe, WhenPlugin",
      Interrupt: true,
      Parent: { $ref: imaging["$id"] },
      TriggerRunner: { $ref: instructions["$id"] },
    });
    expect(instructions).toMatchObject({
      $type: "WhenPlugin.When.IfContainer, WhenPlugin",
      Name: "When Becomes Unsafe",
      Parent: { $ref: imaging["$id"] },
    });
    expect(children(instructions).map(shortType)).toEqual(["StopGuiding", "FindHome"]);
  });
});
