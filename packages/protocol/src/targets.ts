import * as Schema from "effect/Schema";

export const ObservatoryTargetKind = Schema.Literals([
  "galaxy",
  "openCluster",
  "globularCluster",
  "clusterNebula",
  "planetary",
  "emission",
  "reflection",
  "nebula",
  "dark",
  "snr",
]);
export type ObservatoryTargetKind = typeof ObservatoryTargetKind.Type;

export const ObservatoryTargetSort = Schema.Literals(["best", "altitude", "size", "time"]);
export type ObservatoryTargetSort = typeof ObservatoryTargetSort.Type;

/** A catalog object with where it is in the rig's sky. */
export const ObservatoryTargetCandidate = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  kind: ObservatoryTargetKind,
  raDeg: Schema.Number,
  decDeg: Schema.Number,
  majorArcmin: Schema.Number,
  minorArcmin: Schema.Number,
  magnitude: Schema.optionalKey(Schema.Number),
  aliases: Schema.Array(Schema.String),
  altitudeDeg: Schema.Number,
  azimuthDeg: Schema.Number,
  minutesUp: Schema.Number,
  fill: Schema.optionalKey(Schema.Number),
  moonSeparationDeg: Schema.Number,
});
export type ObservatoryTargetCandidate = typeof ObservatoryTargetCandidate.Type;

export const ObservatoryTargets = Schema.Struct({
  evaluatedAt: Schema.String,
  dark: Schema.optionalKey(Schema.Struct({ start: Schema.String, end: Schema.String })),
  moon: Schema.Struct({ illumination: Schema.Number, altitudeDeg: Schema.Number }),
  fov: Schema.optionalKey(Schema.Struct({ widthDeg: Schema.Number, heightDeg: Schema.Number })),
  targets: Schema.Array(ObservatoryTargetCandidate),
  total: Schema.Int,
  problem: Schema.optionalKey(Schema.String),
});
export type ObservatoryTargets = typeof ObservatoryTargets.Type;

export const TARGETS_BLOCK_LANGUAGE = "mc-targets";

export interface TargetsBlock {
  readonly fov?: { readonly widthDeg: number; readonly heightDeg: number } | undefined;
  readonly targets: ReadonlyArray<ObservatoryTargetCandidate>;
}

const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** Parses the JSON in an `mc-targets` fenced block; null while it is incomplete or malformed. */
export const parseTargetsBlock = (code: string): TargetsBlock | null => {
  let value: unknown;
  try {
    value = JSON.parse(code);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { fov, targets } = value as Record<string, unknown>;
  if (!Array.isArray(targets) || targets.length === 0) return null;
  const valid = targets.every((target: unknown) => {
    if (typeof target !== "object" || target === null) return false;
    const t = target as Record<string, unknown>;
    return (
      typeof t["id"] === "string" &&
      typeof t["kind"] === "string" &&
      ["raDeg", "decDeg", "majorArcmin", "altitudeDeg", "minutesUp"].every((key) => isNumber(t[key]))
    );
  });
  if (!valid) return null;
  const field = fov as Record<string, unknown> | null | undefined;
  return {
    ...(field && isNumber(field["widthDeg"]) && isNumber(field["heightDeg"])
      ? { fov: { widthDeg: field["widthDeg"], heightDeg: field["heightDeg"] } }
      : {}),
    targets: targets as ObservatoryTargetCandidate[],
  };
};
