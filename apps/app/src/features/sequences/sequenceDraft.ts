import type { ObservatorySequence } from "@mission-control/protocol/settings";

export interface ExposureRowDraft {
  readonly id: string;
  readonly filter: string;
  readonly exposureSec: string;
  readonly count: string;
  readonly gain: string;
  readonly binning: string;
}

/** The per-target part of a sequence. Startup, waits, cooling, guiding and teardown come from the rig. */
export interface SequenceDraft {
  readonly name: string;
  readonly targetName: string;
  readonly raDeg: string;
  readonly decDeg: string;
  readonly positionAngleDeg: string;
  readonly exposures: ReadonlyArray<ExposureRowDraft>;
  /** Blank uses the rig's interval. */
  readonly ditherEvery: string;
  /** Blank uses the rig's minimum altitude. */
  readonly minAltitudeDeg: string;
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
  | { readonly code: "invalidDitherEvery" }
  | { readonly code: "invalidMinAltitude" };

export function emptyExposureRowDraft(
  filter = "",
  id = "row-1",
  exposureSec = 300,
): ExposureRowDraft {
  return {
    id,
    filter,
    exposureSec: String(exposureSec),
    count: "20",
    gain: "",
    binning: "",
  };
}

export function emptySequenceDraft(defaultFilter?: string, exposureSec?: number): SequenceDraft {
  return {
    name: "",
    targetName: "",
    raDeg: "",
    decDeg: "",
    positionAngleDeg: "",
    exposures: [emptyExposureRowDraft(defaultFilter ?? "", "row-1", exposureSec)],
    ditherEvery: "",
    minAltitudeDeg: "",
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
    ditherEvery: sequence.ditherEvery === undefined ? "" : String(sequence.ditherEvery),
    minAltitudeDeg: sequence.minAltitudeDeg === undefined ? "" : String(sequence.minAltitudeDeg),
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

  const ditherEvery = parseOptionalIntField(draft.ditherEvery, 0);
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
      ...(ditherEvery === undefined ? {} : { ditherEvery }),
      ...(minAltitudeDeg === undefined ? {} : { minAltitudeDeg }),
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
    case "invalidDitherEvery":
      return "Dither interval must be a whole number of frames; 0 turns dithering off.";
    case "invalidMinAltitude":
      return "Minimum altitude must be between 0 and 90°.";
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
