import type { ImagingSequence, SessionStep } from "@mission-control/core/driver";

/**
 * Builds a NINA 3 Advanced Sequencer file (Newtonsoft JSON with `$id`/`$type`/`$ref`). Type names
 * and fields follow NINA's own serialization fixtures; anything left out takes NINA's default.
 */

const SEQUENCER = "NINA.Sequencer";
const COLLECTION = (item: string) =>
  `System.Collections.ObjectModel.ObservableCollection\`1[[${SEQUENCER}.${item}, ${SEQUENCER}]], System.ObjectModel`;
/** Spread temperature changes over a few minutes, easing thermal stress on the sensor. */
const COOLING_MINUTES = 6;
const SEQUENTIAL = {
  $type: `${SEQUENCER}.Container.ExecutionStrategy.SequentialStrategy, ${SEQUENCER}`,
};

type Json = { readonly [key: string]: unknown };

/** NINA matches filters by name against the active profile, falling back to position. */
export interface FilterSlot {
  readonly name: string;
  readonly position: number;
}

/** Rounds once, to milliseconds of arc or time, so seconds never read 60. */
const sexagesimal = (value: number) => {
  const totalMs = Math.round(value * 3_600_000);
  const whole = Math.floor(totalMs / 3_600_000);
  const minutes = Math.floor((totalMs - whole * 3_600_000) / 60_000);
  return { whole, minutes, seconds: (totalMs - whole * 3_600_000 - minutes * 60_000) / 1000 };
};

export const toNinaSequenceJson = (
  sequence: ImagingSequence,
  filters: ReadonlyArray<FilterSlot>,
): string => {
  let nextId = 0;
  const id = () => String(++nextId);
  const ref = (target: string) => ({ $ref: target });

  const coordinates = () => {
    const ra = sexagesimal((sequence.target.raDeg % 360) / 15);
    const dec = sexagesimal(Math.abs(sequence.target.decDeg));
    return {
      $id: id(),
      $type: "NINA.Astrometry.InputCoordinates, NINA.Astrometry",
      RAHours: ra.whole,
      RAMinutes: ra.minutes,
      RASeconds: ra.seconds,
      // NINA's setters expect signed degrees beside the flag, as its own saved files have;
      // positive degrees plus the flag load -2Â°27â€²30â€³ as -1Â°32â€²30â€³.
      NegativeDec: sequence.target.decDeg < 0,
      DecDegrees: sequence.target.decDeg < 0 ? -dec.whole : dec.whole,
      DecMinutes: dec.minutes,
      DecSeconds: dec.seconds,
    };
  };

  const item = (type: string, parent: string, fields: Json = {}) => ({
    $id: id(),
    $type: `${SEQUENCER}.SequenceItem.${type}, ${SEQUENCER}`,
    ...fields,
    Parent: ref(parent),
    ErrorBehavior: 0,
    Attempts: 1,
  });

  /** A container's children need its `$id` first, so they are built from it. */
  const container = (
    type: string,
    name: string | null,
    parent: string | null,
    build: (self: string) => {
      readonly items?: ReadonlyArray<Json>;
      readonly conditions?: ReadonlyArray<Json>;
      readonly triggers?: ReadonlyArray<Json>;
      readonly fields?: Json;
    },
  ) => {
    const self = id();
    const parts = build(self);
    return {
      $id: self,
      $type: `${SEQUENCER}.${type}, ${SEQUENCER}`,
      ...parts.fields,
      Strategy: SEQUENTIAL,
      Name: name,
      Conditions: {
        $id: id(),
        $type: COLLECTION("Conditions.ISequenceCondition"),
        $values: parts.conditions ?? [],
      },
      IsExpanded: true,
      Items: {
        $id: id(),
        $type: COLLECTION("SequenceItem.ISequenceItem"),
        $values: parts.items ?? [],
      },
      Triggers: {
        $id: id(),
        $type: COLLECTION("Trigger.ISequenceTrigger"),
        $values: parts.triggers ?? [],
      },
      Parent: parent === null ? null : ref(parent),
      ErrorBehavior: 0,
      Attempts: 1,
    };
  };

  const filterInfo = (name: string) => {
    const slot = filters.find((candidate) => candidate.name === name);
    return {
      $id: id(),
      $type: "NINA.Core.Model.Equipment.FilterInfo, NINA.Core",
      _name: name,
      _position: slot?.position ?? 0,
    };
  };

  /** A trigger runs its runner's item (if any) whenever its condition fires. */
  const trigger = (type: string, parent: string, runs: string | null, fields: Json = {}) => ({
    $id: id(),
    $type: `${SEQUENCER}.Trigger.${type}, ${SEQUENCER}`,
    ...fields,
    TriggerRunner: container("Container.SequentialContainer", null, null, (runner) => ({
      items: runs === null ? [] : [item(runs, runner)],
    })),
    Parent: ref(parent),
  });

  /** NINA computes the clock time from the provider, such as dusk or nautical dawn, when run. */
  const waitForTime = (provider: string, parent: string, offsetMin = 0) =>
    item("Utility.WaitForTime", parent, {
      Hours: 0,
      Minutes: 0,
      MinutesOffset: offsetMin,
      Seconds: 0,
      SelectedProvider: {
        $id: id(),
        $type: `${SEQUENCER}.Utility.DateTimeProvider.${provider}, ${SEQUENCER}`,
      },
    });

  const condition = (type: string, parent: string, fields: Json) => ({
    $id: id(),
    $type: `${SEQUENCER}.Conditions.${type}, ${SEQUENCER}`,
    ...fields,
    Parent: ref(parent),
  });

  /** Ends imaging at the night's edge: astronomical dawn, or the target sinking too low. */
  const windowConditions = (parent: string) => [
    ...(sequence.waitForDusk === true
      ? [
          condition("TimeCondition", parent, {
            Hours: 0,
            Minutes: 0,
            MinutesOffset: 0,
            Seconds: 0,
            SelectedProvider: {
              $id: id(),
              $type: `${SEQUENCER}.Utility.DateTimeProvider.DawnProvider, ${SEQUENCER}`,
            },
          }),
        ]
      : []),
    ...(sequence.minAltitudeDeg === undefined
      ? []
      : [
          // Loops until the target is below the minimum: NINA's comparator 1 is "less than".
          condition("AltitudeCondition", parent, {
            HasDsoParent: true,
            Data: {
              $id: id(),
              $type: `${SEQUENCER}.SequenceItem.Utility.WaitLoopData, ${SEQUENCER}`,
              Coordinates: coordinates(),
              Offset: sequence.minAltitudeDeg,
              Comparator: 1,
            },
          }),
        ]),
  ];

  const exposure = (row: ImagingSequence["exposures"][number], parent: string) =>
    container("SequenceItem.Imaging.SmartExposure", null, parent, (self) => ({
      items: [
        ...(row.filter === undefined
          ? []
          : [item("FilterWheel.SwitchFilter", self, { Filter: filterInfo(row.filter) })]),
        item("Imaging.TakeExposure", self, {
          ExposureTime: row.exposureSec,
          Gain: row.gain ?? -1,
          Offset: -1,
          Binning: {
            $id: id(),
            $type: "NINA.Core.Model.Equipment.BinningMode, NINA.Core",
            X: row.binning ?? 1,
            Y: row.binning ?? 1,
          },
          ImageType: "LIGHT",
          ExposureCount: 0,
        }),
      ],
      conditions: [
        {
          $id: id(),
          $type: `${SEQUENCER}.Conditions.LoopCondition, ${SEQUENCER}`,
          CompletedIterations: 0,
          Iterations: row.count,
          Parent: ref(self),
        },
      ],
      triggers:
        sequence.ditherEvery === undefined
          ? []
          : [
              trigger("Guider.DitherAfterExposures", self, "Guider.Dither", {
                AfterExposures: sequence.ditherEvery,
              }),
            ],
    }));

  const stepItems = (step: SessionStep, parent: string) => {
    switch (step) {
      case "connectSafetyMonitor":
        return [item("Connect.ConnectEquipment", parent, { SelectedDevice: "Safety Monitor" })];
      case "stopGuiding":
        return [item("Guider.StopGuiding", parent)];
      // NINA's TrackingMode 5 is "stopped".
      case "stopTracking":
        return [item("Telescope.SetTracking", parent, { TrackingMode: 5 })];
      case "waitForDawn":
        return [waitForTime("NauticalDawnProvider", parent, sequence.dawnOffsetMin)];
      case "waitUntilSafe":
        return [item("SafetyMonitor.WaitUntilSafe", parent)];
      case "connectAll":
        return [item("Connect.ConnectAllEquipment", parent)];
      case "disconnectAll":
        return [item("Connect.DisconnectAllEquipment", parent)];
      case "connectFlatPanel":
        return [item("Connect.ConnectEquipment", parent, { SelectedDevice: "Flat Panel" })];
      case "disconnectFlatPanel":
        return [item("Connect.DisconnectEquipment", parent, { SelectedDevice: "Flat Panel" })];
      case "openCover":
        return [item("FlatDevice.OpenCover", parent)];
      case "closeCover":
        return [item("FlatDevice.CloseCover", parent)];
      case "findHome":
        return [item("Telescope.FindHome", parent)];
      case "unpark":
        return [item("Telescope.UnparkScope", parent)];
      case "park":
        return [item("Telescope.ParkScope", parent)];
      // An uncooled camera has nothing to cool or warm.
      case "cool":
        return sequence.coolToC === undefined
          ? []
          : [
              item("Camera.CoolCamera", parent, {
                Temperature: sequence.coolToC,
                Duration: COOLING_MINUTES,
              }),
            ];
      case "warm":
        return sequence.coolToC === undefined
          ? []
          : [item("Camera.WarmCamera", parent, { Duration: COOLING_MINUTES })];
    }
  };

  // Sequencer Powerups' When Becomes Unsafe, as NINA saves it: the runner is the instructions.
  const whenUnsafe = (parent: string, steps: ReadonlyArray<SessionStep>) => {
    const triggerId = id();
    const instructions = {
      ...container("Container.SequentialContainer", "When Becomes Unsafe", parent, (self) => ({
        items: steps.flatMap((step) => stepItems(step, self)),
      })),
      $type: "WhenPlugin.When.IfContainer, WhenPlugin",
    };
    return {
      $id: triggerId,
      $type: "WhenPlugin.When.WhenUnsafe, WhenPlugin",
      Instructions: instructions,
      Interrupt: true,
      Parent: ref(parent),
      TriggerRunner: ref(instructions.$id),
    };
  };

  const root = container("Container.SequenceRootContainer", sequence.name, null, (rootId) => ({
    items: [
      container("Container.StartAreaContainer", "Start", rootId, (start) => ({
        items: [
          container("Container.SequentialContainer", "Beginning Sequence", start, (steps) => ({
            items: (sequence.startup ?? ["unpark", "cool"]).flatMap((step) =>
              stepItems(step, steps),
            ),
          })),
        ],
      })),
      container("Container.TargetAreaContainer", "Targets", rootId, (targets) => ({
        items: [
          ...(sequence.minAltitudeDeg === undefined
            ? []
            : [
                item("Utility.WaitForAltitude", targets, {
                  AboveOrBelow: ">",
                  HasDsoParent: false,
                  Data: {
                    $id: id(),
                    $type: `${SEQUENCER}.SequenceItem.Utility.WaitLoopData, ${SEQUENCER}`,
                    Coordinates: coordinates(),
                    Offset: sequence.minAltitudeDeg,
                    Comparator: 3,
                  },
                }),
              ]),
          ...(sequence.waitForDusk === true ? [waitForTime("DuskProvider", targets)] : []),
          container("Container.DeepSkyObjectContainer", sequence.target.name, targets, (dso) => ({
            fields: {
              Target: {
                $id: id(),
                $type: "NINA.Astrometry.InputTarget, NINA.Astrometry",
                Expanded: true,
                TargetName: sequence.target.name,
                PositionAngle: sequence.target.positionAngleDeg ?? 0,
                InputCoordinates: coordinates(),
              },
              ExposureInfoListExpanded: false,
              ExposureInfoList: {
                $id: id(),
                $type:
                  "NINA.Core.Utility.AsyncObservableCollection`1[[NINA.Sequencer.Utility.ExposureInfo, NINA.Sequencer]], NINA.Core",
                $values: [],
              },
            },
            items: [
              !sequence.center
                ? item("Telescope.SlewScopeToRaDec", dso, {
                    Inherited: true,
                    Coordinates: coordinates(),
                  })
                : sequence.target.positionAngleDeg === undefined
                  ? item("Platesolving.Center", dso, {
                      Inherited: true,
                      Coordinates: coordinates(),
                    })
                  : item("Platesolving.CenterAndRotate", dso, {
                      PositionAngle: sequence.target.positionAngleDeg,
                      Inherited: true,
                      Coordinates: coordinates(),
                    }),
              ...(sequence.autofocus ? [item("Autofocus.RunAutofocus", dso)] : []),
              ...(sequence.guide === true
                ? [item("Guider.StartGuiding", dso, { ForceCalibration: false })]
                : []),
              container(
                "Container.SequentialContainer",
                "Target Imaging Instructions",
                dso,
                (imaging) => ({
                  conditions: windowConditions(imaging),
                  triggers: [
                    ...(sequence.onUnsafe === undefined || sequence.onUnsafe.length === 0
                      ? []
                      : [whenUnsafe(imaging, sequence.onUnsafe)]),
                    trigger("MeridianFlip.MeridianFlipTrigger", imaging, null),
                    ...(sequence.autofocus
                      ? [
                          trigger(
                            "Autofocus.AutofocusAfterHFRIncreaseTrigger",
                            imaging,
                            "Autofocus.RunAutofocus",
                            { Amount: 5, SampleSize: 10 },
                          ),
                          trigger(
                            "Autofocus.AutofocusAfterFilterChange",
                            imaging,
                            "Autofocus.RunAutofocus",
                          ),
                        ]
                      : []),
                  ],
                  items: sequence.exposures.map((row) => exposure(row, imaging)),
                }),
              ),
            ],
          })),
        ],
      })),
      container("Container.EndAreaContainer", "End", rootId, (end) => ({
        items: [
          container("Container.SequentialContainer", "Ending Sequence", end, (steps) => ({
            items: (
              sequence.teardown ?? ["warm", ...(sequence.park ? (["findHome"] as const) : [])]
            ).flatMap((step) => stepItems(step, steps)),
          })),
        ],
      })),
    ],
  }));

  return JSON.stringify(root, null, 2);
};
