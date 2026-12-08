// @effect-diagnostics globalDate:off - astronomy-engine accepts and returns native Date values.
import * as Astronomy from "astronomy-engine";

import rows from "./catalog/deepSky.json" with { type: "json" };
import type { FieldOfView } from "./framing.ts";
import type { Site } from "./planner.ts";

export type DeepSkyKind =
  | "galaxy"
  | "openCluster"
  | "globularCluster"
  | "clusterNebula"
  | "planetary"
  | "emission"
  | "reflection"
  | "nebula"
  | "dark"
  | "snr";

export interface DeepSkyObject {
  /** The designation people use most: Messier, then Caldwell, NGC/IC, Sh2, Barnard, LDN, vdB, Abell. */
  readonly id: string;
  readonly name?: string;
  readonly kind: DeepSkyKind;
  readonly raDeg: number;
  readonly decDeg: number;
  readonly majorArcmin: number;
  readonly minorArcmin: number;
  readonly magnitude?: number;
  readonly aliases: ReadonlyArray<string>;
}

type Row = readonly [string, string, string, number, number, number, number, number | null, string];

let parsed: ReadonlyArray<DeepSkyObject> | undefined;

/** About 4,000 objects worth imaging, built by scripts/build-observatory-catalog.ts. */
export const deepSkyCatalog = (): ReadonlyArray<DeepSkyObject> =>
  (parsed ??= (rows as unknown as ReadonlyArray<Row>).map(
    ([id, name, kind, raDeg, decDeg, majorArcmin, minorArcmin, magnitude, aliases]) => ({
      id,
      ...(name === "" ? {} : { name }),
      kind: kind as DeepSkyKind,
      raDeg,
      decDeg,
      majorArcmin,
      minorArcmin,
      ...(magnitude === null ? {} : { magnitude }),
      aliases: aliases === "" ? [] : aliases.split(","),
    }),
  ));

const searchKey = (text: string) => text.toLowerCase().replace(/[\s\-_'’.]/g, "");

/** Objects whose designation, alias or common name contains `query`, exact ids first. */
export const searchCatalog = (query: string): ReadonlyArray<DeepSkyObject> => {
  const key = searchKey(query);
  if (key === "") return [];
  const exact: DeepSkyObject[] = [];
  const partial: DeepSkyObject[] = [];
  for (const object of deepSkyCatalog()) {
    const ids = [object.id, ...object.aliases].map(searchKey);
    if (ids.includes(key)) exact.push(object);
    else if (object.name !== undefined && searchKey(object.name).includes(key))
      partial.push(object);
  }
  return [...exact, ...partial];
};

/** The object a name or designation means exactly, not a partial match. */
export const findCatalogObject = (query: string): DeepSkyObject | undefined => {
  const key = searchKey(query);
  return searchCatalog(query).find(
    (object) =>
      [object.id, ...object.aliases].some((id) => searchKey(id) === key) ||
      (object.name !== undefined && searchKey(object.name) === key),
  );
};

export interface TargetCandidate extends DeepSkyObject {
  readonly altitudeDeg: number;
  readonly azimuthDeg: number;
  /** Dark time left tonight with the object above the minimum altitude. */
  readonly minutesUp: number;
  /** Its long axis over the sensor's short side; absent without the rig's field of view. */
  readonly fill?: number;
  readonly moonSeparationDeg: number;
}

export type TargetSort = "best" | "altitude" | "size" | "time";

export interface TargetsUp {
  /** When altitudes are given for: now, or dusk when it isn't dark yet. */
  readonly evaluatedAt: Date;
  readonly dark: { readonly start: Date; readonly end: Date } | undefined;
  readonly moon: { readonly illumination: number; readonly altitudeDeg: number };
  readonly targets: ReadonlyArray<TargetCandidate>;
  /** Matches before `limit`, to tell the user there are more. */
  readonly total: number;
}

const ASTRONOMICAL_TWILIGHT_DEG = -18;
const SAMPLE_MINUTES = 10;
const MINUTE_MS = 60_000;
const RAD = Math.PI / 180;

const separationDeg = (a: { ra: number; dec: number }, b: { ra: number; dec: number }) => {
  const cos =
    Math.sin(a.dec * RAD) * Math.sin(b.dec * RAD) +
    Math.cos(a.dec * RAD) * Math.cos(b.dec * RAD) * Math.cos((a.ra - b.ra) * RAD);
  return Math.acos(Math.min(1, Math.max(-1, cos))) / RAD;
};

/** Plain spherical trig on J2000 positions: thousands of objects at once, within a degree. */
const horizon = (site: Site, localSiderealDeg: number, raDeg: number, decDeg: number) => {
  const hourAngle = (localSiderealDeg - raDeg) * RAD;
  const lat = site.latitudeDeg * RAD;
  const dec = decDeg * RAD;
  const sinAlt =
    Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(hourAngle);
  const altitude = Math.asin(Math.min(1, Math.max(-1, sinAlt)));
  const azimuth = Math.atan2(
    -Math.cos(dec) * Math.sin(hourAngle),
    Math.sin(dec) * Math.cos(lat) - Math.cos(dec) * Math.sin(lat) * Math.cos(hourAngle),
  );
  return { altitudeDeg: altitude / RAD, azimuthDeg: (azimuth / RAD + 360) % 360 };
};

const localSiderealDeg = (site: Site, at: Date) =>
  (Astronomy.SiderealTime(at) * 15 + site.longitudeDeg + 360) % 360;

/** A small refractor's short side, to rank by size while the camera is off and its field unknown. */
const TYPICAL_SHORT_SIDE_ARCMIN = 120;

/** How well an object fills the frame: tiny ones get lost, huge ones need a mosaic. */
const fitScore = (fill: number) =>
  fill < 0.05 ? 0.15 : fill < 0.15 ? 0.5 : fill <= 1.4 ? 1 : fill <= 2.5 ? 0.7 : 0.4;

/**
 * Deep-sky objects above `minAltitudeDeg` now, or at dusk when it isn't dark yet, ranked for
 * imaging tonight. A `query` searches the whole catalog instead and reports where matches are.
 */
export const targetsUp = (input: {
  readonly site: Site;
  readonly at: Date;
  readonly minAltitudeDeg: number;
  readonly fov?: FieldOfView;
  readonly kinds?: ReadonlyArray<DeepSkyKind>;
  readonly query?: string;
  readonly sort?: TargetSort;
  readonly limit: number;
}): TargetsUp => {
  const { site, at, minAltitudeDeg, fov } = input;
  const observer = new Astronomy.Observer(site.latitudeDeg, site.longitudeDeg, site.elevationM);
  const sunAltitude = (when: Date) => {
    const sun = Astronomy.Equator(Astronomy.Body.Sun, when, observer, true, true);
    return Astronomy.Horizon(when, observer, sun.ra, sun.dec, "normal").altitude;
  };
  const darkStart =
    sunAltitude(at) <= ASTRONOMICAL_TWILIGHT_DEG
      ? at
      : Astronomy.SearchAltitude(Astronomy.Body.Sun, observer, -1, at, 1, ASTRONOMICAL_TWILIGHT_DEG)
          ?.date;
  const darkEnd =
    darkStart === undefined
      ? undefined
      : Astronomy.SearchAltitude(
          Astronomy.Body.Sun,
          observer,
          +1,
          darkStart,
          1,
          ASTRONOMICAL_TWILIGHT_DEG,
        )?.date;
  const evaluatedAt = darkStart ?? at;

  const moonEquator = Astronomy.Equator(Astronomy.Body.Moon, evaluatedAt, observer, true, true);
  const moon = {
    illumination: Astronomy.Illumination(Astronomy.Body.Moon, evaluatedAt).phase_fraction,
    altitudeDeg: Astronomy.Horizon(evaluatedAt, observer, moonEquator.ra, moonEquator.dec, "normal")
      .altitude,
  };
  const moonPosition = { ra: moonEquator.ra * 15, dec: moonEquator.dec };

  const sampleSidereal: number[] = [];
  if (darkStart !== undefined && darkEnd !== undefined) {
    const from = Math.max(evaluatedAt.getTime(), darkStart.getTime());
    for (let t = from; t <= darkEnd.getTime(); t += SAMPLE_MINUTES * MINUTE_MS) {
      sampleSidereal.push(localSiderealDeg(site, new Date(t)));
    }
  }
  const nowSidereal = localSiderealDeg(site, evaluatedAt);
  const shortSideArcmin =
    fov === undefined ? undefined : Math.min(fov.widthDeg, fov.heightDeg) * 60;
  const query = input.query?.trim() ?? "";
  const pool = query === "" ? deepSkyCatalog() : searchCatalog(query);
  const kinds =
    input.kinds === undefined || input.kinds.length === 0 ? undefined : new Set(input.kinds);

  const scored: Array<{ readonly candidate: TargetCandidate; readonly score: number }> = [];
  for (const object of pool) {
    if (kinds !== undefined && !kinds.has(object.kind)) continue;
    const { altitudeDeg, azimuthDeg } = horizon(site, nowSidereal, object.raDeg, object.decDeg);
    if (query === "" && altitudeDeg < minAltitudeDeg) continue;
    const minutesUp =
      sampleSidereal.filter(
        (sidereal) =>
          horizon(site, sidereal, object.raDeg, object.decDeg).altitudeDeg >= minAltitudeDeg,
      ).length * SAMPLE_MINUTES;
    const fill = shortSideArcmin === undefined ? undefined : object.majorArcmin / shortSideArcmin;
    const candidate: TargetCandidate = {
      ...object,
      altitudeDeg,
      azimuthDeg,
      minutesUp,
      ...(fill === undefined ? {} : { fill }),
      moonSeparationDeg: separationDeg(moonPosition, { ra: object.raDeg, dec: object.decDeg }),
    };
    // Named objects first among equals: they are the ones people come back to.
    const score =
      (minutesUp / 60) *
        fitScore(fill ?? object.majorArcmin / TYPICAL_SHORT_SIDE_ARCMIN) *
        (object.name === undefined ? 1 : 1.5) +
      altitudeDeg / 90;
    scored.push({ candidate, score });
  }

  const sort = input.sort ?? "best";
  const key = ({ candidate, score }: (typeof scored)[number]) =>
    sort === "altitude"
      ? candidate.altitudeDeg
      : sort === "size"
        ? candidate.majorArcmin
        : sort === "time"
          ? candidate.minutesUp
          : score;
  // A search keeps the catalog's order: exact designations before name matches. Overlapping
  // catalog entries of one nebula (IC 1848 and Sh2-199, the Soul) share a name; list it once.
  const names = new Set<string>();
  const ordered = (query === "" ? scored.toSorted((a, b) => key(b) - key(a)) : scored).filter(
    ({ candidate }) => {
      if (candidate.name === undefined) return true;
      if (names.has(candidate.name)) return false;
      names.add(candidate.name);
      return true;
    },
  );
  return {
    evaluatedAt,
    dark: darkStart && darkEnd ? { start: darkStart, end: darkEnd } : undefined,
    moon,
    targets: ordered.slice(0, input.limit).map(({ candidate }) => candidate),
    total: ordered.length,
  };
};
