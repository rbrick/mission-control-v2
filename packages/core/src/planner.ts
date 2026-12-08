// @effect-diagnostics globalDate:off - astronomy-engine accepts and returns native Date values.
import * as Astronomy from "astronomy-engine";

import type { Target } from "./target.ts";

export interface Site {
  readonly latitudeDeg: number;
  readonly longitudeDeg: number;
  readonly elevationM: number;
}

export interface ImagingWindow {
  readonly start: Date;
  readonly end: Date;
  readonly minutes: number;
  readonly peakAltitudeDeg: number;
}

export interface NightPlan {
  /** Astronomical darkness: the Sun at least 18° below the horizon. Undefined when it never gets dark. */
  readonly dark: { readonly start: Date; readonly end: Date } | undefined;
  /** The longest stretch of darkness with the target above `minAltitudeDeg`. */
  readonly window: ImagingWindow | undefined;
  readonly moon: { readonly illumination: number; readonly separationDeg: number };
}

const ASTRONOMICAL_TWILIGHT_DEG = -18;
const SAMPLE_MINUTES = 5;
const MINUTE_MS = 60_000;

const separationDeg = (a: { ra: number; dec: number }, b: { ra: number; dec: number }) => {
  const rad = Math.PI / 180;
  const cos =
    Math.sin(a.dec * rad) * Math.sin(b.dec * rad) +
    Math.cos(a.dec * rad) * Math.cos(b.dec * rad) * Math.cos((a.ra - b.ra) * rad);
  return Math.acos(Math.min(1, Math.max(-1, cos))) / rad;
};

/** Plans the first night that starts after `from`. */
export const planNight = (input: {
  readonly site: Site;
  readonly target: Target;
  readonly from: Date;
  readonly minAltitudeDeg: number;
}): NightPlan => {
  const { site, target, from, minAltitudeDeg } = input;
  const observer = new Astronomy.Observer(site.latitudeDeg, site.longitudeDeg, site.elevationM);
  const duskSearch = Astronomy.SearchAltitude(
    Astronomy.Body.Sun,
    observer,
    -1,
    from,
    1,
    ASTRONOMICAL_TWILIGHT_DEG,
  );
  const sun = Astronomy.Equator(Astronomy.Body.Sun, from, observer, true, true);
  const sunAltitudeNow = Astronomy.Horizon(from, observer, sun.ra, sun.dec, "normal").altitude;
  // Asked in the middle of the night, plan the rest of it.
  const darkStart = sunAltitudeNow <= ASTRONOMICAL_TWILIGHT_DEG ? from : duskSearch?.date;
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

  const midpoint = darkStart && darkEnd ? midway(darkStart, darkEnd) : from;
  const moon = Astronomy.Equator(Astronomy.Body.Moon, midpoint, observer, false, true);
  const moonInfo = {
    illumination: Astronomy.Illumination(Astronomy.Body.Moon, midpoint).phase_fraction,
    separationDeg: separationDeg(
      { ra: moon.ra * 15, dec: moon.dec },
      { ra: target.raDeg, dec: target.decDeg },
    ),
  };
  if (darkStart === undefined || darkEnd === undefined) {
    return { dark: undefined, window: undefined, moon: moonInfo };
  }

  // J2000 coordinates stand in for of-date ones: precession moves them well under 1°.
  let best: ImagingWindow | undefined;
  let runStart: Date | undefined;
  let runPeak = -90;
  const close = (end: Date) => {
    if (runStart === undefined) return;
    const minutes = (end.getTime() - runStart.getTime()) / MINUTE_MS;
    if (best === undefined || minutes > best.minutes) {
      best = { start: runStart, end, minutes, peakAltitudeDeg: runPeak };
    }
    runStart = undefined;
    runPeak = -90;
  };
  for (let t = darkStart.getTime(); t <= darkEnd.getTime(); t += SAMPLE_MINUTES * MINUTE_MS) {
    const at = new Date(t);
    const { altitude } = Astronomy.Horizon(
      at,
      observer,
      target.raDeg / 15,
      target.decDeg,
      "normal",
    );
    if (altitude >= minAltitudeDeg) {
      runStart ??= at;
      runPeak = Math.max(runPeak, altitude);
    } else {
      close(at);
    }
  }
  close(darkEnd);

  return { dark: { start: darkStart, end: darkEnd }, window: best, moon: moonInfo };
};

const midway = (a: Date, b: Date) => new Date((a.getTime() + b.getTime()) / 2);

export interface FilterRequest {
  readonly name: string;
  readonly exposureSec: number;
  /** Relative share of the window; filters default to equal time. */
  readonly weight?: number;
}

export interface FilterAllocation {
  readonly name: string;
  readonly exposureSec: number;
  readonly count: number;
}

/**
 * Splits imaging time across filters. `setupMinutes` covers slew, plate solve, autofocus and guider
 * settle; `overheadSec` covers download and dither per frame.
 */
export const allocateExposures = (input: {
  readonly windowMinutes: number;
  readonly filters: ReadonlyArray<FilterRequest>;
  readonly setupMinutes: number;
  readonly overheadSec: number;
}): ReadonlyArray<FilterAllocation> => {
  const availableSec = Math.max(0, (input.windowMinutes - input.setupMinutes) * 60);
  const totalWeight = input.filters.reduce((sum, filter) => sum + (filter.weight ?? 1), 0);
  return input.filters.map((filter) => {
    const shareSec = totalWeight === 0 ? 0 : (availableSec * (filter.weight ?? 1)) / totalWeight;
    return {
      name: filter.name,
      exposureSec: filter.exposureSec,
      count: Math.floor(shareSec / (filter.exposureSec + input.overheadSec)),
    };
  });
};
