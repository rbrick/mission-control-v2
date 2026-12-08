import type {
  GuidingHistory,
  ImageSummary,
  SequenceActivity,
} from "@mission-control/core/driver";

// The Advanced API leaves `/sequence/json` and `/image-history` untyped, so read them field by
// field and give up quietly on anything unexpected rather than failing the whole status.

const record = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const findTargetsArea = (areas: ReadonlyArray<unknown>) =>
  areas
    .map(record)
    .find(
      (node) => text(node?.["Name"])?.toLowerCase() === "targets" && Array.isArray(node?.["Items"]),
    ) ??
  (areas.length >= 3 &&
  Array.isArray(record(areas[0])?.["Items"]) &&
  Array.isArray(record(areas[1])?.["Items"]) &&
  Array.isArray(record(areas[2])?.["Items"])
    ? record(areas[1])
    : undefined);

/** Follows RUNNING containers down to the running instruction and reads loaded target containers. */
export const sequenceActivity = (response: unknown): SequenceActivity | undefined => {
  if (!Array.isArray(response)) return undefined;
  const runningPath: Array<string> = [];
  let level: ReadonlyArray<unknown> = response;
  for (;;) {
    const running = level
      .map(record)
      .find((node) => text(node?.["Status"])?.toUpperCase() === "RUNNING");
    if (running === undefined) break;
    const name = text(running["Name"]);
    if (name !== undefined && name !== "") runningPath.push(name);
    const items = running["Items"];
    if (!Array.isArray(items)) break;
    level = items;
  }

  const targetsArea = findTargetsArea(response);
  const targetItems = Array.isArray(targetsArea?.["Items"]) ? targetsArea["Items"] : [];
  const seenTargets = new Set<string>();
  const loadedTargets: Array<string> = [];
  for (const rawChild of targetItems) {
    const child = record(rawChild);
    if (child === undefined || !Array.isArray(child["Items"])) continue;
    const name = text(child["Name"])?.trim();
    if (name === undefined || name === "" || seenTargets.has(name)) continue;
    seenTargets.add(name);
    loadedTargets.push(name);
  }

  return {
    running: runningPath.length > 0,
    runningPath,
    ...(loadedTargets.length > 0 ? { loadedTargets } : {}),
  };
};

/** `/image-history?index=` answers with the entry, or a one-entry list on some plugin versions. */
export const imageSummary = (index: number, response: unknown): ImageSummary | undefined => {
  const entry = record(Array.isArray(response) ? response.at(-1) : response);
  if (entry === undefined) return undefined;
  const exposureSec = number(entry["ExposureTime"]);
  if (exposureSec === undefined) return undefined;
  return {
    index,
    imageType: text(entry["ImageType"]) ?? "LIGHT",
    takenAt: text(entry["Date"]) ?? "",
    targetName: text(entry["TargetName"]) ?? "",
    filter: text(entry["Filter"]) ?? "",
    exposureSec,
    hfr: number(entry["HFR"]),
    stars: number(entry["Stars"]),
  };
};

/**
 * `/equipment/guider/graph`: guide steps in guide-camera pixels, converted to arcseconds with the
 * reported pixel scale. RMS is computed here because the API leaves its own RMS units unstated.
 */
export const guidingHistory = (response: unknown): GuidingHistory | undefined => {
  const graph = record(response);
  const steps = graph?.["GuideSteps"];
  const pixelScale = number(graph?.["PixelScale"]);
  if (!Array.isArray(steps) || pixelScale === undefined || pixelScale <= 0) return undefined;
  const points = steps.flatMap((raw) => {
    const step = record(raw);
    const ra = number(step?.["RADistanceRaw"]);
    const dec = number(step?.["DECDistanceRaw"]);
    if (ra === undefined || dec === undefined) return [];
    const dither = text(step?.["Dither"]);
    return [
      {
        raArcsec: ra * pixelScale,
        decArcsec: dec * pixelScale,
        dither: dither !== undefined && dither !== "" && dither.toUpperCase() !== "NAN",
      },
    ];
  });
  const rms = (values: ReadonlyArray<number>) =>
    values.length === 0
      ? 0
      : Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length);
  const raRms = rms(points.map((point) => point.raArcsec));
  const decRms = rms(points.map((point) => point.decArcsec));
  return {
    pixelScale,
    steps: points,
    rmsArcsec: { ra: raRms, dec: decRms, total: Math.hypot(raRms, decRms) },
  };
};
