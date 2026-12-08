import type {
  ObservatorySequence,
  ObservatorySessionStep,
} from "@mission-control/protocol/settings";

export const OBSERVATORY_SESSION_STEPS: ReadonlyArray<ObservatorySessionStep> = [
  "connectSafetyMonitor",
  "waitUntilSafe",
  "connectAll",
  "cool",
  "openCover",
  "disconnectFlatPanel",
  "findHome",
  "unpark",
  "park",
  "warm",
  "connectFlatPanel",
  "closeCover",
  "stopGuiding",
  "stopTracking",
  "waitForDawn",
  "disconnectAll",
];

/** A typical night: safe to open, devices up, cover open, camera cold, mount ready. */
const DEFAULT_STARTUP: ReadonlyArray<ObservatorySessionStep> = [
  "connectSafetyMonitor",
  "waitUntilSafe",
  "connectAll",
  "findHome",
  "openCover",
  "disconnectFlatPanel",
  "cool",
  "unpark",
];

/** Stop, cover the scope, wait out the night, warm up, then free the devices. */
const DEFAULT_TEARDOWN: ReadonlyArray<ObservatorySessionStep> = [
  "stopGuiding",
  "stopTracking",
  "connectFlatPanel",
  "closeCover",
  "findHome",
  "waitForDawn",
  "warm",
  "disconnectAll",
];

export const SESSION_STEP_LABELS: Record<ObservatorySessionStep, string> = {
  connectSafetyMonitor: "Connect safety monitor",
  waitUntilSafe: "Wait until safe",
  stopGuiding: "Stop guiding",
  stopTracking: "Stop tracking",
  waitForDawn: "Wait for nautical dawn",
  connectAll: "Connect all devices",
  disconnectAll: "Disconnect all devices",
  connectFlatPanel: "Connect flat panel",
  disconnectFlatPanel: "Disconnect flat panel",
  openCover: "Open cover",
  closeCover: "Close cover",
  findHome: "Find home",
  unpark: "Unpark mount",
  park: "Park mount",
  cool: "Cool camera",
  warm: "Warm camera",
};

export interface ExposureRowDraft {
  readonly id: string;
  readonly filter: string;
  readonly exposureSec: string;
  readonly count: string;
  readonly gain: string;
  readonly binning: string;
}

export interface SequenceDraft {
  readonly name: string;
  readonly targetName: string;
  readonly raDeg: string;
  readonly decDeg: string;
  readonly positionAngleDeg: string;
  readonly exposures: ReadonlyArray<ExposureRowDraft>;
  readonly coolToC: string;
  readonly ditherEvery: string;
  readonly autofocus: boolean;
  readonly center: boolean;
  readonly park: boolean;
  readonly guide: boolean;
  readonly minAltitudeDeg: string;
  readonly waitForDusk: boolean;
  readonly dawnOffsetMin: string;
  readonly startup: ReadonlyArray<ObservatorySessionStep>;
  readonly teardown: ReadonlyArray<ObservatorySessionStep>;
  readonly onUnsafe: ReadonlyArray<ObservatorySessionStep>;
}

export type SequenceDraftError =
  | { readonly code: "nameRequired" }
  | { readonly code: "nameDuplicate" }
  | { readonly code: "targetNameRequired" }
  | { readonly code: "invalidRa" }
  | { readonly code: "invalidDec" }
  | { readonly code: "invalidPositionAngle" }
  | { readonly code: "exposuresRequired" }
  | { readonly code: "invalidExposureSec"; readonly row: number }
  | { readonly code: "invalidCount"; readonly row: number }
  | { readonly code: "invalidGain"; readonly row: number }
  | { readonly code: "invalidBinning"; readonly row: number }
  | { readonly code: "invalidCoolToC" }
  | { readonly code: "invalidDitherEvery" }
  | { readonly code: "invalidMinAltitude" }
  | { readonly code: "invalidDawnOffset" };

export function emptyExposureRowDraft(filter = "", id = "row-1"): ExposureRowDraft {
  return {
    id,
    filter,
    exposureSec: "300",
    count: "20",
    gain: "",
    binning: "",
  };
}

export function emptySequenceDraft(defaultFilter?: string): SequenceDraft {
  return {
    name: "",
    targetName: "",
    raDeg: "",
    decDeg: "",
    positionAngleDeg: "",
    exposures: [emptyExposureRowDraft(defaultFilter ?? "")],
    coolToC: "-10",
    ditherEvery: "3",
    autofocus: true,
    center: true,
    park: true,
    guide: true,
    minAltitudeDeg: "25",
    waitForDusk: true,
    dawnOffsetMin: "10",
    startup: DEFAULT_STARTUP,
    teardown: DEFAULT_TEARDOWN,
    onUnsafe: ["stopGuiding", "findHome"],
  };
}

export function sequenceToDraft(sequence: ObservatorySequence): SequenceDraft {
  return {
    name: sequence.name,
    targetName: sequence.target.name,
    raDeg: String(sequence.target.raDeg),
    decDeg: String(sequence.target.decDeg),
    positionAngleDeg:
      sequence.target.positionAngleDeg === undefined
        ? ""
        : String(sequence.target.positionAngleDeg),
    exposures: sequence.exposures.map((row, index) => ({
      id: `row-${index + 1}`,
      filter: row.filter ?? "",
      exposureSec: String(row.exposureSec),
      count: String(row.count),
      gain: row.gain === undefined ? "" : String(row.gain),
      binning: row.binning === undefined ? "" : String(row.binning),
    })),
    coolToC: sequence.coolToC === undefined ? "" : String(sequence.coolToC),
    ditherEvery: sequence.ditherEvery === undefined ? "" : String(sequence.ditherEvery),
    autofocus: sequence.autofocus,
    center: sequence.center,
    park: sequence.park,
    guide: sequence.guide === true,
    minAltitudeDeg: sequence.minAltitudeDeg === undefined ? "" : String(sequence.minAltitudeDeg),
    waitForDusk: sequence.waitForDusk === true,
    dawnOffsetMin: sequence.dawnOffsetMin === undefined ? "" : String(sequence.dawnOffsetMin),
    startup: sequence.startup ?? [],
    teardown: sequence.teardown ?? [],
    onUnsafe: sequence.onUnsafe ?? [],
  };
}

function parseNumberField(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseOptionalNumberField(raw: string): number | undefined | null {
  if (raw.trim() === "") return undefined;
  return parseNumberField(raw);
}

function parseIntField(raw: string, min: number, max = Infinity): number | null {
  const parsed = parseNumberField(raw);
  if (parsed === null || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    return null;
  }
  return parsed;
}

function parseOptionalIntField(
  raw: string,
  min: number,
  max = Infinity,
): number | undefined | null {
  if (raw.trim() === "") return undefined;
  return parseIntField(raw, min, max);
}

export function parseSequenceDraft(
  draft: SequenceDraft,
  existingNames: ReadonlyArray<string>,
  editingName?: string,
):
  | { readonly ok: true; readonly sequence: ObservatorySequence }
  | { readonly ok: false; readonly error: SequenceDraftError } {
  const name = draft.name.trim();
  if (name === "") return { ok: false, error: { code: "nameRequired" } };
  if (name !== editingName && existingNames.includes(name)) {
    return { ok: false, error: { code: "nameDuplicate" } };
  }

  const targetName = draft.targetName.trim();
  if (targetName === "") return { ok: false, error: { code: "targetNameRequired" } };

  const raDeg = parseNumberField(draft.raDeg);
  if (raDeg === null || raDeg < 0 || raDeg > 360) {
    return { ok: false, error: { code: "invalidRa" } };
  }

  const decDeg = parseNumberField(draft.decDeg);
  if (decDeg === null || decDeg < -90 || decDeg > 90) {
    return { ok: false, error: { code: "invalidDec" } };
  }

  const positionAngleDeg = parseOptionalNumberField(draft.positionAngleDeg);
  if (
    positionAngleDeg === null ||
    (positionAngleDeg !== undefined && (positionAngleDeg < 0 || positionAngleDeg > 360))
  ) {
    return { ok: false, error: { code: "invalidPositionAngle" } };
  }

  if (draft.exposures.length === 0) {
    return { ok: false, error: { code: "exposuresRequired" } };
  }

  const exposures: Array<ObservatorySequence["exposures"][number]> = [];
  for (const [index, row] of draft.exposures.entries()) {
    const rowNumber = index + 1;
    const exposureSec = parseNumberField(row.exposureSec);
    if (exposureSec === null || exposureSec <= 0) {
      return { ok: false, error: { code: "invalidExposureSec", row: rowNumber } };
    }
    const count = parseIntField(row.count, 1);
    if (count === null) {
      return { ok: false, error: { code: "invalidCount", row: rowNumber } };
    }
    const gain = parseOptionalIntField(row.gain, 0);
    if (gain === null) {
      return { ok: false, error: { code: "invalidGain", row: rowNumber } };
    }
    const binning = parseOptionalIntField(row.binning, 1, 4);
    if (binning === null) {
      return { ok: false, error: { code: "invalidBinning", row: rowNumber } };
    }
    const filter = row.filter.trim();
    exposures.push({
      ...(filter === "" ? {} : { filter }),
      exposureSec,
      count,
      ...(gain === undefined ? {} : { gain }),
      ...(binning === undefined ? {} : { binning }),
    });
  }

  const coolToC = parseOptionalNumberField(draft.coolToC);
  if (coolToC === null || (coolToC !== undefined && (coolToC < -50 || coolToC > 30))) {
    return { ok: false, error: { code: "invalidCoolToC" } };
  }

  const ditherEvery = parseOptionalIntField(draft.ditherEvery, 1);
  if (ditherEvery === null) {
    return { ok: false, error: { code: "invalidDitherEvery" } };
  }

  const minAltitudeDeg = parseOptionalNumberField(draft.minAltitudeDeg);
  if (
    minAltitudeDeg === null ||
    (minAltitudeDeg !== undefined && (minAltitudeDeg < 0 || minAltitudeDeg > 90))
  ) {
    return { ok: false, error: { code: "invalidMinAltitude" } };
  }

  const dawnOffsetMin = parseOptionalIntField(draft.dawnOffsetMin, -240, 240);
  if (dawnOffsetMin === null) {
    return { ok: false, error: { code: "invalidDawnOffset" } };
  }

  return {
    ok: true,
    sequence: {
      name,
      target: {
        name: targetName,
        raDeg,
        decDeg,
        ...(positionAngleDeg === undefined ? {} : { positionAngleDeg }),
      },
      exposures,
      ...(coolToC === undefined ? {} : { coolToC }),
      autofocus: draft.autofocus,
      center: draft.center,
      ...(ditherEvery === undefined ? {} : { ditherEvery }),
      park: draft.park,
      ...(draft.guide ? { guide: true } : {}),
      ...(minAltitudeDeg === undefined ? {} : { minAltitudeDeg }),
      ...(draft.waitForDusk ? { waitForDusk: true } : {}),
      ...(dawnOffsetMin === undefined ? {} : { dawnOffsetMin }),
      ...(draft.startup.length === 0 ? {} : { startup: [...draft.startup] }),
      ...(draft.teardown.length === 0 ? {} : { teardown: [...draft.teardown] }),
      ...(draft.onUnsafe.length === 0 ? {} : { onUnsafe: [...draft.onUnsafe] }),
    },
  };
}

export function formatSequenceDraftError(error: SequenceDraftError): string {
  switch (error.code) {
    case "nameRequired":
      return "Enter a sequence name.";
    case "nameDuplicate":
      return "A sequence with that name already exists.";
    case "targetNameRequired":
      return "Enter a target name.";
    case "invalidRa":
      return "Right ascension must be between 0 and 360 degrees.";
    case "invalidDec":
      return "Declination must be between -90 and 90 degrees.";
    case "invalidPositionAngle":
      return "Position angle must be between 0 and 360 degrees.";
    case "exposuresRequired":
      return "Add at least one exposure row.";
    case "invalidExposureSec":
      return `Exposure ${error.row} needs a duration in seconds greater than 0.`;
    case "invalidCount":
      return `Exposure ${error.row} count must be a whole number of at least 1.`;
    case "invalidGain":
      return `Exposure ${error.row} gain must be a whole number of 0 or greater.`;
    case "invalidBinning":
      return `Exposure ${error.row} binning must be a whole number from 1 to 4.`;
    case "invalidCoolToC":
      return "Camera cooling temperature must be between -50 and 30 °C.";
    case "invalidDitherEvery":
      return "Dither interval must be a whole number of at least 1 frame.";
    case "invalidMinAltitude":
      return "Minimum altitude must be between 0 and 90°.";
    case "invalidDawnOffset":
      return "Dawn offset must be a whole number of minutes from -240 to 240.";
  }
}

export function upsertObservatorySequence(
  sequences: ReadonlyArray<ObservatorySequence>,
  next: ObservatorySequence,
  previousName?: string,
): ReadonlyArray<ObservatorySequence> {
  const matchName = previousName ?? next.name;
  let replaced = false;
  const updated: ObservatorySequence[] = [];
  for (const sequence of sequences) {
    if (sequence.name === matchName) {
      if (!replaced) {
        updated.push(next);
        replaced = true;
      }
      continue;
    }
    if (sequence.name !== next.name) {
      updated.push(sequence);
    }
  }
  return replaced ? updated : [...updated, next];
}

export function findLoadedSavedSequenceName(
  sequences: ReadonlyArray<ObservatorySequence>,
  loadedSequenceName: string | undefined,
): string | undefined {
  if (loadedSequenceName === undefined || loadedSequenceName === "") return undefined;
  const byName = sequences.find((sequence) => sequence.name === loadedSequenceName);
  if (byName !== undefined) return byName.name;
  const byTarget = sequences.filter((sequence) => sequence.target.name === loadedSequenceName);
  return byTarget.length === 1 ? byTarget[0]!.name : undefined;
}

export function moveSessionStep(
  steps: ReadonlyArray<ObservatorySessionStep>,
  index: number,
  direction: -1 | 1,
): ReadonlyArray<ObservatorySessionStep> {
  const nextIndex = index + direction;
  if (index < 0 || index >= steps.length || nextIndex < 0 || nextIndex >= steps.length) {
    return steps;
  }
  const copy = [...steps];
  const current = copy[index]!;
  copy[index] = copy[nextIndex]!;
  copy[nextIndex] = current;
  return copy;
}
