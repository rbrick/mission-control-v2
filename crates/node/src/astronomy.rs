use std::collections::HashSet;
use std::f64::consts::PI;
use std::sync::OnceLock;
use std::time::Duration;

use chrono::{DateTime, TimeZone, Utc};
use regex::Regex;
use reqwest::redirect::Policy;
use serde::Deserialize;

use crate::types::{
    DarkWindowIso, FovSummary, MoonSummary, ObservatoryTargetCandidate, ObservatoryTargetKind,
    ObservatoryTargetSort, ObservatoryTargets, Site, Target,
};

const RAD: f64 = PI / 180.0;
const ASTRONOMICAL_TWILIGHT_DEG: f64 = -18.0;
const TYPICAL_SHORT_SIDE_ARCMIN: f64 = 120.0;
const SESAME_URL: &str = "https://cds.unistra.fr/cgi-bin/nph-sesame/-oI/SNV";

#[derive(Debug, Clone)]
pub struct DeepSkyObject {
    pub id: String,
    pub name: Option<String>,
    pub kind: ObservatoryTargetKind,
    pub ra_deg: f64,
    pub dec_deg: f64,
    pub major_arcmin: f64,
    pub minor_arcmin: f64,
    pub magnitude: Option<f64>,
    pub aliases: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct CatalogRow(
    String,
    String,
    ObservatoryTargetKind,
    f64,
    f64,
    f64,
    f64,
    Option<f64>,
    String,
);

static CATALOG: OnceLock<Vec<DeepSkyObject>> = OnceLock::new();

pub fn deep_sky_catalog() -> &'static [DeepSkyObject] {
    CATALOG
        .get_or_init(|| {
            let raw = include_str!("../assets/deepSky.json");
            let rows: Vec<CatalogRow> =
                serde_json::from_str(raw).expect("valid embedded deepSky.json catalog");
            rows.into_iter()
                .map(|row| DeepSkyObject {
                    id: row.0,
                    name: if row.1.is_empty() { None } else { Some(row.1) },
                    kind: row.2,
                    ra_deg: row.3,
                    dec_deg: row.4,
                    major_arcmin: row.5,
                    minor_arcmin: row.6,
                    magnitude: row.7,
                    aliases: if row.8.is_empty() {
                        Vec::new()
                    } else {
                        row.8.split(',').map(str::to_string).collect()
                    },
                })
                .collect()
        })
        .as_slice()
}

fn search_key(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '-' | '_' | '\'' | '’' | '.'))
        .collect()
}

pub fn search_catalog(query: &str) -> Vec<&'static DeepSkyObject> {
    let key = search_key(query);
    if key.is_empty() {
        return Vec::new();
    }
    let mut exact = Vec::new();
    let mut partial = Vec::new();
    for obj in deep_sky_catalog() {
        let exact_id = std::iter::once(obj.id.as_str())
            .chain(obj.aliases.iter().map(String::as_str))
            .any(|id| search_key(id) == key);
        if exact_id {
            exact.push(obj);
        } else if obj
            .name
            .as_deref()
            .is_some_and(|name| search_key(name).contains(&key))
        {
            partial.push(obj);
        }
    }
    exact.extend(partial);
    exact
}

pub fn find_catalog_object(query: &str) -> Option<&'static DeepSkyObject> {
    let key = search_key(query);
    if key.is_empty() {
        return None;
    }
    search_catalog(query).into_iter().find(|obj| {
        std::iter::once(obj.id.as_str())
            .chain(obj.aliases.iter().map(String::as_str))
            .any(|id| search_key(id) == key)
            || obj.name.as_deref().is_some_and(|name| search_key(name) == key)
    })
}

pub fn julian_day(dt: DateTime<Utc>) -> f64 {
    dt.timestamp_millis() as f64 / 86_400_000.0 + 2_440_587.5
}

pub fn gmst_hours(dt: DateTime<Utc>) -> f64 {
    let jd = julian_day(dt);
    let d = jd - 2_451_545.0;
    let t = d / 36_525.0;
    let gmst_deg =
        280.460_618_37 + 360.985_647_366_29 * d + 0.000_387_933 * t * t - t * t * t / 38_710_000.0;
    gmst_deg.rem_euclid(360.0) / 15.0
}

pub fn local_sidereal_deg(site: &Site, dt: DateTime<Utc>) -> f64 {
    (gmst_hours(dt) * 15.0 + site.longitude_deg).rem_euclid(360.0)
}

pub fn sun_equatorial(dt: DateTime<Utc>) -> (f64, f64) {
    let d = julian_day(dt) - 2_451_545.0;
    let t = d / 36_525.0;
    let l0 = (280.466_46 + 36_000.769_83 * t).rem_euclid(360.0);
    let m = (357.529_11 + 35_999.050_29 * t).rem_euclid(360.0) * RAD;
    let c = (1.914_602 - 0.004_817 * t) * m.sin() + 0.019_993 * (2.0 * m).sin();
    let lambda = (l0 + c) * RAD;
    let eps = (23.439_291 - 0.013_004 * t) * RAD;
    let ra_deg = (eps.cos() * lambda.sin())
        .atan2(lambda.cos())
        .to_degrees()
        .rem_euclid(360.0);
    let dec_deg = (eps.sin() * lambda.sin()).clamp(-1.0, 1.0).asin().to_degrees();
    (ra_deg, dec_deg)
}

pub fn moon_equatorial_and_illumination(dt: DateTime<Utc>) -> ((f64, f64), f64) {
    let t = (julian_day(dt) - 2_451_545.0) / 36_525.0;
    let d = (297.8502 + 445_267.1115 * t) * RAD;
    let m = (357.5291 + 35_999.0503 * t) * RAD;
    let mp = (134.9634 + 477_198.8676 * t) * RAD;
    let f = (93.2721 + 483_202.0175 * t) * RAD;
    let l0 = 218.3165 + 481_267.8813 * t;

    let lon = (l0
        + 6.289 * mp.sin()
        + 1.274 * (2.0 * d - mp).sin()
        + 0.658 * (2.0 * d).sin()
        + 0.214 * (2.0 * mp).sin()
        - 0.186 * m.sin()
        - 0.114 * (2.0 * f).sin())
        * RAD;
    let lat = (5.128 * f.sin()
        + 0.281 * (mp + f).sin()
        - 0.278 * (mp - f).sin()
        - 0.173 * (2.0 * d - f).sin())
        * RAD;
    let eps = (23.439_291 - 0.013_004 * t) * RAD;

    let x = lat.cos() * lon.cos();
    let y = eps.cos() * lat.cos() * lon.sin() - eps.sin() * lat.sin();
    let z = eps.sin() * lat.cos() * lon.sin() + eps.cos() * lat.sin();

    let ra_deg = y.atan2(x).to_degrees().rem_euclid(360.0);
    let dec_deg = z.clamp(-1.0, 1.0).asin().to_degrees();

    let phase_angle_deg = 180.0 - (d / RAD)
        - 6.289 * mp.sin()
        + 2.100 * m.sin()
        - 1.274 * (2.0 * d - mp).sin()
        - 0.658 * (2.0 * d).sin()
        - 0.214 * (2.0 * mp).sin()
        - 0.110 * d.sin();
    let illumination = ((1.0 + (phase_angle_deg * RAD).cos()) / 2.0).clamp(0.0, 1.0);

    ((ra_deg, dec_deg), illumination)
}

pub fn horizon(site: &Site, local_sidereal_deg_val: f64, ra_deg: f64, dec_deg: f64) -> (f64, f64) {
    let hour_angle = (local_sidereal_deg_val - ra_deg) * RAD;
    let lat = site.latitude_deg * RAD;
    let dec = dec_deg * RAD;
    let sin_alt = lat.sin() * dec.sin() + lat.cos() * dec.cos() * hour_angle.cos();
    let altitude = sin_alt.clamp(-1.0, 1.0).asin();
    let azimuth = (-dec.cos() * hour_angle.sin())
        .atan2(dec.sin() * lat.cos() - dec.cos() * lat.sin() * hour_angle.cos());
    (altitude / RAD, (azimuth / RAD + 360.0) % 360.0)
}

pub fn horizon_at(site: &Site, dt: DateTime<Utc>, ra_deg: f64, dec_deg: f64) -> (f64, f64) {
    horizon(site, local_sidereal_deg(site, dt), ra_deg, dec_deg)
}

fn sun_altitude_at(site: &Site, dt: DateTime<Utc>) -> f64 {
    let (ra, dec) = sun_equatorial(dt);
    horizon_at(site, dt, ra, dec).0
}

pub fn search_sun_altitude(
    site: &Site,
    direction: i8,
    start: DateTime<Utc>,
    max_days: i64,
    target_alt_deg: f64,
) -> Option<DateTime<Utc>> {
    let step_ms = 5 * 60_000i64;
    let total_steps = (max_days * 24 * 60) / 5;
    let start_ms = start.timestamp_millis();
    let mut prev_ms = start_ms;
    let mut prev_alt = sun_altitude_at(site, start);

    for step in 1..=total_steps {
        let cur_ms = start_ms + step * step_ms;
        let Some(cur_dt) = Utc.timestamp_millis_opt(cur_ms).single() else {
            break;
        };
        let cur_alt = sun_altitude_at(site, cur_dt);
        let crossed = if direction < 0 {
            prev_alt > target_alt_deg && cur_alt <= target_alt_deg
        } else {
            prev_alt < target_alt_deg && cur_alt >= target_alt_deg
        };
        if crossed {
            let mut lo = prev_ms;
            let mut hi = cur_ms;
            for _ in 0..24 {
                let mid = lo + (hi - lo) / 2;
                let mid_dt = Utc.timestamp_millis_opt(mid).single()?;
                let mid_alt = sun_altitude_at(site, mid_dt);
                let before_crossing = if direction < 0 {
                    mid_alt > target_alt_deg
                } else {
                    mid_alt < target_alt_deg
                };
                if before_crossing {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            return Utc.timestamp_millis_opt(lo + (hi - lo) / 2).single();
        }
        prev_ms = cur_ms;
        prev_alt = cur_alt;
    }
    None
}

pub fn angular_separation_deg(a_ra_deg: f64, a_dec_deg: f64, b_ra_deg: f64, b_dec_deg: f64) -> f64 {
    let cos = (a_dec_deg * RAD).sin() * (b_dec_deg * RAD).sin()
        + (a_dec_deg * RAD).cos() * (b_dec_deg * RAD).cos() * ((a_ra_deg - b_ra_deg) * RAD).cos();
    cos.clamp(-1.0, 1.0).acos() / RAD
}

#[derive(Debug, Clone)]
pub struct FieldOfView {
    pub width_deg: f64,
    pub height_deg: f64,
    pub arcsec_per_px: f64,
}

pub fn field_of_view(width_px: f64, height_px: f64, pixel_size_um: f64, focal_length_mm: f64) -> FieldOfView {
    let sensor_angle_deg = |size_mm: f64| (2.0 * (size_mm / 2.0 / focal_length_mm).atan()) / RAD;
    FieldOfView {
        width_deg: sensor_angle_deg((width_px * pixel_size_um) / 1000.0),
        height_deg: sensor_angle_deg((height_px * pixel_size_um) / 1000.0),
        arcsec_per_px: (206.265 * pixel_size_um) / focal_length_mm,
    }
}

fn fit_score(fill: f64) -> f64 {
    if fill < 0.05 {
        0.15
    } else if fill < 0.15 {
        0.5
    } else if fill <= 1.4 {
        1.0
    } else if fill <= 2.5 {
        0.7
    } else {
        0.4
    }
}

pub struct TargetsQueryInput {
    pub site: Site,
    pub at: DateTime<Utc>,
    pub min_altitude_deg: f64,
    pub fov: Option<FieldOfView>,
    pub kinds: Option<Vec<ObservatoryTargetKind>>,
    pub query: Option<String>,
    pub sort: Option<ObservatoryTargetSort>,
    pub limit: usize,
}

pub fn targets_up(input: TargetsQueryInput) -> ObservatoryTargets {
    let dark_start = if sun_altitude_at(&input.site, input.at) <= ASTRONOMICAL_TWILIGHT_DEG {
        Some(input.at)
    } else {
        search_sun_altitude(&input.site, -1, input.at, 1, ASTRONOMICAL_TWILIGHT_DEG)
    };
    let dark_end = dark_start.and_then(|start| {
        search_sun_altitude(&input.site, 1, start, 1, ASTRONOMICAL_TWILIGHT_DEG)
    });
    let evaluated_at = dark_start.unwrap_or(input.at);

    let (moon_pos, moon_illum) = moon_equatorial_and_illumination(evaluated_at);
    let moon_alt = horizon_at(&input.site, evaluated_at, moon_pos.0, moon_pos.1).0;
    let moon = MoonSummary {
        illumination: moon_illum,
        altitude_deg: moon_alt,
    };

    let sample_minutes = 10i64;
    let mut sample_sidereal = Vec::new();
    if let (Some(ds), Some(de)) = (dark_start, dark_end) {
        let mut t = evaluated_at.timestamp_millis().max(ds.timestamp_millis());
        let end_ms = de.timestamp_millis();
        while t <= end_ms {
            if let Some(dt) = Utc.timestamp_millis_opt(t).single() {
                sample_sidereal.push(local_sidereal_deg(&input.site, dt));
            }
            t += sample_minutes * 60_000;
        }
    }
    let now_sidereal = local_sidereal_deg(&input.site, evaluated_at);
    let short_side_arcmin = input
        .fov
        .as_ref()
        .map(|f| f.width_deg.min(f.height_deg) * 60.0);
    let query = input.query.as_deref().unwrap_or("").trim().to_string();
    let pool: Vec<&'static DeepSkyObject> = if query.is_empty() {
        deep_sky_catalog().iter().collect()
    } else {
        search_catalog(&query)
    };
    let kinds_filter: Option<HashSet<ObservatoryTargetKind>> = input
        .kinds
        .filter(|k| !k.is_empty())
        .map(|k| k.into_iter().collect());

    let mut scored: Vec<(ObservatoryTargetCandidate, f64)> = Vec::new();
    for object in pool {
        if let Some(ref kf) = kinds_filter {
            if !kf.contains(&object.kind) {
                continue;
            }
        }
        let (altitude_deg, azimuth_deg) =
            horizon(&input.site, now_sidereal, object.ra_deg, object.dec_deg);
        if query.is_empty() && altitude_deg < input.min_altitude_deg {
            continue;
        }
        let minutes_up = sample_sidereal
            .iter()
            .filter(|&&sid| {
                horizon(&input.site, sid, object.ra_deg, object.dec_deg).0 >= input.min_altitude_deg
            })
            .count() as f64
            * sample_minutes as f64;
        let fill = short_side_arcmin.map(|short| object.major_arcmin / short);
        let moon_separation_deg =
            angular_separation_deg(moon_pos.0, moon_pos.1, object.ra_deg, object.dec_deg);
        let score = (minutes_up / 60.0)
            * fit_score(fill.unwrap_or(object.major_arcmin / TYPICAL_SHORT_SIDE_ARCMIN))
            * if object.name.is_none() { 1.0 } else { 1.5 }
            + altitude_deg / 90.0;

        scored.push((
            ObservatoryTargetCandidate {
                id: object.id.clone(),
                name: object.name.clone(),
                kind: object.kind,
                ra_deg: object.ra_deg,
                dec_deg: object.dec_deg,
                major_arcmin: object.major_arcmin,
                minor_arcmin: object.minor_arcmin,
                magnitude: object.magnitude,
                aliases: object.aliases.clone(),
                altitude_deg,
                azimuth_deg,
                minutes_up,
                fill,
                moon_separation_deg,
            },
            score,
        ));
    }

    let sort = input.sort.unwrap_or(ObservatoryTargetSort::Best);
    if query.is_empty() {
        scored.sort_by(|a, b| {
            let ka = match sort {
                ObservatoryTargetSort::Altitude => a.0.altitude_deg,
                ObservatoryTargetSort::Size => a.0.major_arcmin,
                ObservatoryTargetSort::Time => a.0.minutes_up,
                ObservatoryTargetSort::Best => a.1,
            };
            let kb = match sort {
                ObservatoryTargetSort::Altitude => b.0.altitude_deg,
                ObservatoryTargetSort::Size => b.0.major_arcmin,
                ObservatoryTargetSort::Time => b.0.minutes_up,
                ObservatoryTargetSort::Best => b.1,
            };
            kb.partial_cmp(&ka).unwrap_or(std::cmp::Ordering::Equal)
        });
    }

    let mut seen_names = HashSet::new();
    let ordered: Vec<ObservatoryTargetCandidate> = scored
        .into_iter()
        .map(|(candidate, _)| candidate)
        .filter(|candidate| match &candidate.name {
            None => true,
            Some(name) => seen_names.insert(name.clone()),
        })
        .collect();

    let total = ordered.len();
    let targets = ordered.into_iter().take(input.limit).collect();

    ObservatoryTargets {
        evaluated_at: evaluated_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        dark: match (dark_start, dark_end) {
            (Some(s), Some(e)) => Some(DarkWindowIso {
                start: s.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                end: e.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            }),
            _ => None,
        },
        moon,
        fov: input.fov.map(|f| FovSummary {
            width_deg: f.width_deg,
            height_deg: f.height_deg,
        }),
        targets,
        total,
        problem: None,
    }
}

#[derive(Debug, Clone)]
pub struct ImagingWindow {
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    pub minutes: f64,
    pub peak_altitude_deg: f64,
}

#[derive(Debug, Clone)]
pub struct NightPlan {
    pub dark: Option<(DateTime<Utc>, DateTime<Utc>)>,
    pub window: Option<ImagingWindow>,
    pub moon_illumination: f64,
    pub moon_separation_deg: f64,
}

/// Astronomical darkness from `from` (or the next dusk if it's light) until dawn; `None` when the
/// Sun doesn't get 18° below the horizon in the next day, as in high-latitude summers.
pub fn astronomical_dark(site: &Site, from: DateTime<Utc>) -> Option<(DateTime<Utc>, DateTime<Utc>)> {
    let start = if sun_altitude_at(site, from) <= ASTRONOMICAL_TWILIGHT_DEG {
        from
    } else {
        search_sun_altitude(site, -1, from, 1, ASTRONOMICAL_TWILIGHT_DEG)?
    };
    let end = search_sun_altitude(site, 1, start, 1, ASTRONOMICAL_TWILIGHT_DEG)?;
    Some((start, end))
}

pub fn plan_night(
    site: &Site,
    target: &Target,
    from: DateTime<Utc>,
    min_altitude_deg: f64,
) -> NightPlan {
    let dark = astronomical_dark(site, from);
    let (dark_start, dark_end) = (dark.map(|d| d.0), dark.map(|d| d.1));

    let midpoint = match (dark_start, dark_end) {
        (Some(s), Some(e)) => Utc
            .timestamp_millis_opt((s.timestamp_millis() + e.timestamp_millis()) / 2)
            .single()
            .unwrap_or(from),
        _ => from,
    };

    let (moon_pos, moon_illumination) = moon_equatorial_and_illumination(midpoint);
    let moon_separation_deg =
        angular_separation_deg(moon_pos.0, moon_pos.1, target.ra_deg, target.dec_deg);

    let (Some(ds), Some(de)) = (dark_start, dark_end) else {
        return NightPlan {
            dark: None,
            window: None,
            moon_illumination,
            moon_separation_deg,
        };
    };

    let sample_ms = 5 * 60_000i64;
    let mut best: Option<ImagingWindow> = None;
    let mut run_start: Option<DateTime<Utc>> = None;
    let mut run_peak = -90.0f64;

    let close = |best: &mut Option<ImagingWindow>,
                 run_start: &mut Option<DateTime<Utc>>,
                 run_peak: &mut f64,
                 end: DateTime<Utc>| {
        if let Some(start) = *run_start {
            let minutes = (end.timestamp_millis() - start.timestamp_millis()) as f64 / 60_000.0;
            if best.as_ref().is_none_or(|b| minutes > b.minutes) {
                *best = Some(ImagingWindow {
                    start,
                    end,
                    minutes,
                    peak_altitude_deg: *run_peak,
                });
            }
        }
        *run_start = None;
        *run_peak = -90.0;
    };

    let mut t = ds.timestamp_millis();
    let end_ms = de.timestamp_millis();
    while t <= end_ms {
        if let Some(at) = Utc.timestamp_millis_opt(t).single() {
            let (altitude, _) = horizon_at(site, at, target.ra_deg, target.dec_deg);
            if altitude >= min_altitude_deg {
                if run_start.is_none() {
                    run_start = Some(at);
                }
                if altitude > run_peak {
                    run_peak = altitude;
                }
            } else {
                close(&mut best, &mut run_start, &mut run_peak, at);
            }
        }
        t += sample_ms;
    }
    close(&mut best, &mut run_start, &mut run_peak, de);

    NightPlan {
        dark: Some((ds, de)),
        window: best,
        moon_illumination,
        moon_separation_deg,
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterRequest {
    pub name: String,
    pub exposure_sec: f64,
    pub weight: Option<f64>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterAllocation {
    pub name: String,
    pub exposure_sec: f64,
    pub count: u64,
}

pub fn allocate_exposures(
    window_minutes: f64,
    filters: &[FilterRequest],
    setup_minutes: f64,
    overhead_sec: f64,
) -> Vec<FilterAllocation> {
    let available_sec = ((window_minutes - setup_minutes) * 60.0).max(0.0);
    let total_weight: f64 = filters.iter().map(|f| f.weight.unwrap_or(1.0)).sum();
    filters
        .iter()
        .map(|f| {
            let share_sec = if total_weight == 0.0 {
                0.0
            } else {
                (available_sec * f.weight.unwrap_or(1.0)) / total_weight
            };
            let denom = f.exposure_sec + overhead_sec;
            let count = if denom <= 0.0 {
                0
            } else {
                (share_sec / denom).floor().max(0.0) as u64
            };
            FilterAllocation {
                name: f.name.clone(),
                exposure_sec: f.exposure_sec,
                count,
            }
        })
        .collect()
}

pub fn parse_sesame(body: &str) -> Option<(f64, f64)> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?m)^%J\s+([\d.+-]+)\s+([\d.+-]+)").unwrap());
    let caps = re.captures(body)?;
    let ra_deg: f64 = caps.get(1)?.as_str().parse().ok()?;
    let dec_deg: f64 = caps.get(2)?.as_str().parse().ok()?;
    if ra_deg.is_finite() && dec_deg.is_finite() {
        Some((ra_deg, dec_deg))
    } else {
        None
    }
}

pub async fn resolve_target(name: &str) -> Result<Target, String> {
    let query = name.trim();
    if let Some(local) = find_catalog_object(query) {
        return Ok(Target {
            name: query.to_string(),
            ra_deg: local.ra_deg,
            dec_deg: local.dec_deg,
        });
    }
    let client = reqwest::Client::builder()
        .redirect(Policy::limited(3))
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|err| format!("Could not resolve \"{name}\": {err}"))?;
    let encoded: String = url_encode_component(query);
    let resp = client
        .get(format!("{SESAME_URL}?{encoded}"))
        .send()
        .await
        .map_err(|err| format!("Could not resolve \"{name}\": lookup failed ({err})"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Could not resolve \"{name}\": HTTP {}",
            resp.status().as_u16()
        ));
    }
    let body = resp
        .text()
        .await
        .map_err(|err| format!("Could not resolve \"{name}\": {err}"))?;
    let (ra_deg, dec_deg) =
        parse_sesame(&body).ok_or_else(|| format!("Could not resolve \"{name}\": no catalog match"))?;
    Ok(Target {
        name: query.to_string(),
        ra_deg,
        dec_deg,
    })
}

pub fn url_encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(*byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_catalog_and_finds_messier_targets() {
        let cat = deep_sky_catalog();
        assert!(cat.len() > 3900);
        let m42 = find_catalog_object("M 42").expect("M 42 in catalog");
        assert!((m42.ra_deg - 83.82).abs() < 0.2);
        assert!((m42.dec_deg + 5.39).abs() < 0.2);
    }

    #[test]
    fn computes_targets_up_plan_and_allocations() {
        let site = Site {
            latitude_deg: 33.4,
            longitude_deg: -112.1,
            elevation_m: 350.0,
        };
        let dt = DateTime::parse_from_rfc3339("2026-12-08T04:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        let fov = field_of_view(4000.0, 3000.0, 3.76, 400.0);
        assert!(fov.width_deg > 2.0 && fov.arcsec_per_px > 1.8);

        let up = targets_up(TargetsQueryInput {
            site: site.clone(),
            at: dt,
            min_altitude_deg: 20.0,
            fov: Some(fov),
            kinds: None,
            query: None,
            sort: Some(ObservatoryTargetSort::Best),
            limit: 10,
        });
        assert!(!up.targets.is_empty());
        assert!(up.dark.is_some());

        let m42 = find_catalog_object("M42").unwrap();
        let plan = plan_night(
            &site,
            &Target {
                name: "M42".to_string(),
                ra_deg: m42.ra_deg,
                dec_deg: m42.dec_deg,
            },
            dt,
            25.0,
        );
        assert!(plan.dark.is_some());
        assert!(plan.window.is_some());

        let alloc = allocate_exposures(
            120.0,
            &[
                FilterRequest {
                    name: "L".to_string(),
                    exposure_sec: 120.0,
                    weight: Some(2.0),
                },
                FilterRequest {
                    name: "Ha".to_string(),
                    exposure_sec: 300.0,
                    weight: Some(1.0),
                },
            ],
            15.0,
            8.0,
        );
        assert_eq!(alloc.len(), 2);
        assert!(alloc[0].count > 0);
    }

    #[test]
    fn parses_sesame_coordinates() {
        assert_eq!(
            parse_sesame("%J 83.8186 -05.3897 = M42"),
            Some((83.8186, -5.3897))
        );
        assert_eq!(parse_sesame("not found"), None);
    }
}
