//! What the rig can shoot and how to split a night between filters: filter roles, camera sensor,
//! suggested filter sets, and the exposure-allocation strategies. All of it is plain calculation,
//! so the same rig, target and night always give the same plan.

use std::collections::BTreeMap;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};

use crate::astronomy::{
    allocate_exposures, astronomical_dark, moon_equatorial_and_illumination, plan_night, FilterRequest,
};
use crate::types::{ObservatoryTargetKind, Site, Target};

/// Minutes spent before the first frame (slew, center, focus, guide) when sizing a night.
pub const SETUP_MINUTES: f64 = 15.0;
/// Download, dither and settle time added to every frame when sizing a night.
pub const OVERHEAD_SEC: f64 = 8.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterRole {
    Luminance,
    Red,
    Green,
    Blue,
    Ha,
    Oiii,
    Sii,
    /// A multi-band narrowband filter for color cameras (L-eXtreme, L-eNhance, ALP-T, ...).
    DualBand,
    /// A broadband or light-pollution filter (UV/IR cut, L-Pro, CLS, ...).
    Broadband,
    /// A blank slot used for darks.
    Dark,
    Other,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CameraSensor {
    Mono,
    Color,
}

fn normalize(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// `name` is `stem` alone or followed by a bandwidth or variant number, like "Ha7nm" or "L3".
fn stem_then_digits(name: &str, stem: &str) -> bool {
    name.strip_prefix(stem)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(|c: char| c.is_ascii_digit()))
}

/// Guesses a filter's role from its name. Unusual names can be labeled on the rig instead.
pub fn classify_filter(name: &str) -> FilterRole {
    let n = normalize(name);
    let any = |needles: &[&str]| needles.iter().any(|needle| n.contains(needle));
    if any(&["dark", "opaque", "blank", "shutter"]) {
        FilterRole::Dark
    } else if any(&[
        "extreme", "enhance", "ultimate", "alpt", "duo", "dual", "nbz", "triband", "quadband",
        "tribandpass",
    ]) {
        FilterRole::DualBand
    } else if any(&["uvir", "ircut", "lpro", "cls", "lps", "idas", "skyglow", "broadband"]) {
        FilterRole::Broadband
    } else if stem_then_digits(&n, "ha") || any(&["halpha", "hydrogen"]) {
        FilterRole::Ha
    } else if any(&["oiii", "oxygen"]) || stem_then_digits(&n, "o3") {
        FilterRole::Oiii
    } else if any(&["sii", "sulfur", "sulphur"]) || stem_then_digits(&n, "s2") {
        FilterRole::Sii
    } else if stem_then_digits(&n, "l") || n.starts_with("lum") || n == "clear" || n == "c" {
        FilterRole::Luminance
    } else if n == "r" || n.starts_with("red") {
        FilterRole::Red
    } else if n == "g" || n.starts_with("green") {
        FilterRole::Green
    } else if n == "b" || n.starts_with("blue") {
        FilterRole::Blue
    } else {
        FilterRole::Other
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabeledFilter {
    pub name: String,
    pub role: FilterRole,
    /// The role came from the rig's labels rather than the name.
    pub labeled: bool,
}

/// Gives each filter its role: the rig's label when it has one (matched ignoring case), otherwise
/// a guess from the name.
pub fn label_filters(names: &[String], labels: &BTreeMap<String, FilterRole>) -> Vec<LabeledFilter> {
    names
        .iter()
        .map(|name| {
            let label = labels
                .iter()
                .find(|(key, _)| key.trim().eq_ignore_ascii_case(name.trim()))
                .map(|(_, role)| *role);
            LabeledFilter {
                name: name.clone(),
                role: label.unwrap_or_else(|| classify_filter(name)),
                labeled: label.is_some(),
            }
        })
        .collect()
}

/// The camera's sensor as reported, or a mono guess when the wheel holds mono-only filters.
pub fn infer_sensor(reported: Option<CameraSensor>, filters: &[LabeledFilter]) -> Option<CameraSensor> {
    use FilterRole::*;
    reported.or_else(|| {
        filters
            .iter()
            .any(|f| matches!(f.role, Luminance | Red | Green | Blue | Oiii | Sii))
            .then_some(CameraSensor::Mono)
    })
}

/// A set of filters to image a target through. An empty `filters` means no filter changes.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterSet {
    pub id: String,
    pub label: String,
    pub filters: Vec<String>,
}

fn is_nebula(kind: ObservatoryTargetKind) -> bool {
    use ObservatoryTargetKind::*;
    matches!(kind, Emission | Planetary | Snr | ClusterNebula | Nebula)
}

/// The filter sets this rig can shoot, best first for the target's kind: narrowband first for
/// emission nebulae, broadband first otherwise.
pub fn suggest_filter_sets(
    sensor: Option<CameraSensor>,
    filters: &[LabeledFilter],
    kind: Option<ObservatoryTargetKind>,
) -> Vec<FilterSet> {
    use FilterRole::*;
    let pick = |role: FilterRole| filters.iter().find(|f| f.role == role).map(|f| f.name.clone());
    let set = |id: &str, label: String, roles: &[FilterRole]| -> Option<FilterSet> {
        let names: Option<Vec<String>> = roles.iter().map(|r| pick(*r)).collect();
        names.map(|filters| FilterSet { id: id.into(), label, filters })
    };
    let mono = sensor != Some(CameraSensor::Color);
    let color = sensor != Some(CameraSensor::Mono);

    let mut sets: Vec<FilterSet> = Vec::new();
    if mono {
        sets.extend(set("lrgb", "LRGB".into(), &[Luminance, Red, Green, Blue]));
        sets.extend(set("rgb", "RGB".into(), &[Red, Green, Blue]));
        sets.extend(set("sho", "SHO (Hubble palette)".into(), &[Sii, Ha, Oiii]));
        sets.extend(set("hoo", "HOO".into(), &[Ha, Oiii]));
        sets.extend(set("ha", "Ha only".into(), &[Ha]));
        sets.extend(set("l", "Luminance only".into(), &[Luminance]));
    }
    if color {
        if let Some(name) = pick(DualBand) {
            sets.extend(set("dualband", format!("{name} (dual narrowband)"), &[DualBand]));
        }
        if let Some(name) = pick(Broadband) {
            sets.extend(set("broadband", format!("{name} (broadband)"), &[Broadband]));
        }
        if sensor == Some(CameraSensor::Color) || filters.is_empty() {
            sets.push(FilterSet {
                id: "osc".into(),
                label: "One-shot color, no filter".into(),
                filters: Vec::new(),
            });
        }
    }

    let narrowband = |id: &str| matches!(id, "sho" | "hoo" | "ha" | "dualband");
    if kind.is_some_and(is_nebula) {
        sets.sort_by_key(|s| !narrowband(&s.id));
    } else if kind.is_some() {
        sets.sort_by_key(|s| narrowband(&s.id));
    }
    sets
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AllocationStrategy {
    /// The same imaging time through every filter.
    #[default]
    Even,
    /// Luminance gets as much time as the color filters combined (L:R:G:B = 3:1:1:1), the usual
    /// LRGB recommendation since detail comes from luminance. Falls back to even without both.
    LumWeighted,
}

/// One exposure row to size. Rows with a `count` keep it; the rest share what's left.
#[derive(Debug, Clone, PartialEq)]
pub struct PlanRow {
    pub filter: Option<String>,
    pub role: Option<FilterRole>,
    pub exposure_sec: f64,
    pub count: Option<u32>,
}

/// Each row's share of the imaging time under `strategy`.
pub fn weights(rows: &[PlanRow], strategy: AllocationStrategy) -> Vec<f64> {
    use FilterRole::*;
    let is = |row: &PlanRow, roles: &[FilterRole]| row.role.is_some_and(|r| roles.contains(&r));
    let color = rows.iter().filter(|r| is(r, &[Red, Green, Blue])).count();
    let lum = rows.iter().filter(|r| is(r, &[Luminance])).count();
    rows.iter()
        .map(|row| match strategy {
            AllocationStrategy::LumWeighted if color > 0 && lum > 0 && is(row, &[Luminance]) => {
                color as f64 / lum as f64
            }
            _ => 1.0,
        })
        .collect()
}

/// Frame counts that fill `window_minutes`, after setup and the rows whose counts are fixed.
/// Every row gets at least one frame.
pub fn allocate_counts(window_minutes: f64, rows: &[PlanRow], strategy: AllocationStrategy) -> Vec<u32> {
    let fixed_minutes: f64 = rows
        .iter()
        .filter_map(|r| r.count.map(|c| f64::from(c) * (r.exposure_sec + OVERHEAD_SEC) / 60.0))
        .sum();
    let weights = weights(rows, strategy);
    let open: Vec<usize> = (0..rows.len()).filter(|&i| rows[i].count.is_none()).collect();
    let requests: Vec<FilterRequest> = open
        .iter()
        .map(|&i| FilterRequest {
            name: rows[i].filter.clone().unwrap_or_default(),
            exposure_sec: rows[i].exposure_sec,
            weight: Some(weights[i]),
        })
        .collect();
    let allocated = allocate_exposures(window_minutes - fixed_minutes, &requests, SETUP_MINUTES, OVERHEAD_SEC);
    let mut counts: Vec<u32> = rows.iter().map(|r| r.count.unwrap_or(1)).collect();
    for (&i, alloc) in open.iter().zip(allocated) {
        counts[i] = u32::try_from(alloc.count).unwrap_or(u32::MAX).max(1);
    }
    counts
}

/// What to plan: a target (by name or coordinates) and optionally how to shoot it. With no
/// target, the report covers tonight's darkness and the rig's filters only.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NightQuery {
    pub target: Option<String>,
    pub ra_deg: Option<f64>,
    pub dec_deg: Option<f64>,
    pub kind: Option<ObservatoryTargetKind>,
    pub min_altitude_deg: Option<f64>,
    /// A suggestion id (`lrgb`, `sho`, `dualband`, ...); the first suggestion when omitted.
    pub filter_set: Option<String>,
    pub strategy: Option<AllocationStrategy>,
    /// Exposure for rows that don't give one; the rig's default when omitted.
    pub exposure_sec: Option<f64>,
    /// Exact rows to size instead of a filter set. Rows with a count keep it.
    pub exposures: Option<Vec<PlanExposure>>,
    pub from: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanExposure {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exposure_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeWindow {
    pub start: String,
    pub end: String,
    pub minutes: f64,
}

impl TimeWindow {
    fn new(start: DateTime<Utc>, end: DateTime<Utc>) -> Self {
        Self {
            start: start.to_rfc3339_opts(SecondsFormat::Millis, true),
            end: end.to_rfc3339_opts(SecondsFormat::Millis, true),
            minutes: ((end - start).num_seconds() as f64 / 60.0).round(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetNight {
    pub name: String,
    pub ra_deg: f64,
    pub dec_deg: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<ObservatoryTargetKind>,
    pub min_altitude_deg: f64,
    /// When the target is above `min_altitude_deg` during darkness.
    pub window: Option<TimeWindow>,
    pub peak_altitude_deg: Option<f64>,
    pub moon_separation_deg: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedExposure {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<FilterRole>,
    pub exposure_sec: f64,
    pub count: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExposurePlan {
    pub strategy: AllocationStrategy,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter_set: Option<String>,
    pub exposures: Vec<PlannedExposure>,
    /// Shutter-open time across all rows, in minutes.
    pub imaging_minutes: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NightReport {
    pub site: Site,
    /// Astronomical darkness tonight (Sun 18° or more below the horizon).
    pub dark: Option<TimeWindow>,
    pub moon_illumination: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<TargetNight>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sensor: Option<CameraSensor>,
    pub filters: Vec<LabeledFilter>,
    pub suggestions: Vec<FilterSet>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<ExposurePlan>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

pub struct NightInputs<'a> {
    pub site: Site,
    pub from: DateTime<Utc>,
    pub target: Option<(Target, Option<ObservatoryTargetKind>)>,
    pub min_altitude_deg: f64,
    pub sensor: Option<CameraSensor>,
    pub filters: Vec<LabeledFilter>,
    pub default_exposure_sec: f64,
    pub query: &'a NightQuery,
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

/// Tonight's darkness at the site and, with a target, its window and a filled exposure plan.
pub fn night_report(inputs: NightInputs<'_>) -> NightReport {
    let NightInputs { site, from, target, min_altitude_deg, sensor, filters, default_exposure_sec, query } =
        inputs;
    let dark = astronomical_dark(&site, from);
    let kind = target.as_ref().and_then(|(_, kind)| *kind);
    let suggestions = suggest_filter_sets(sensor, &filters, kind);
    let midpoint = dark.map(|(s, e)| s + (e - s) / 2).unwrap_or(from);
    let mut report = NightReport {
        site: site.clone(),
        dark: dark.map(|(s, e)| TimeWindow::new(s, e)),
        moon_illumination: (moon_equatorial_and_illumination(midpoint).1 * 100.0).round() / 100.0,
        target: None,
        sensor,
        filters,
        suggestions,
        plan: None,
        problem: dark.is_none().then(|| "There's no astronomical darkness at this site tonight.".to_string()),
    };
    let Some((target, kind)) = target else {
        return report;
    };

    let night = plan_night(&site, &target, from, min_altitude_deg);
    report.target = Some(TargetNight {
        name: target.name.clone(),
        ra_deg: target.ra_deg,
        dec_deg: target.dec_deg,
        kind,
        min_altitude_deg,
        window: night.window.as_ref().map(|w| TimeWindow::new(w.start, w.end)),
        peak_altitude_deg: night.window.as_ref().map(|w| round1(w.peak_altitude_deg)),
        moon_separation_deg: night.moon_separation_deg.round(),
    });
    let Some(window) = night.window else {
        if report.problem.is_none() {
            report.problem = Some(format!(
                "{} doesn't clear {min_altitude_deg}° during darkness tonight.",
                target.name
            ));
        }
        return report;
    };

    let role_of = |name: &str| {
        report
            .filters
            .iter()
            .find(|f| f.name.eq_ignore_ascii_case(name))
            .map(|f| f.role)
            .unwrap_or_else(|| classify_filter(name))
    };
    let explicit = query.exposures.as_ref().filter(|rows| !rows.is_empty());
    let (filter_set, rows): (Option<String>, Vec<PlanRow>) = match explicit {
        Some(rows) => (
            None,
            rows.iter()
                .map(|row| PlanRow {
                    role: row.filter.as_deref().map(role_of),
                    filter: row.filter.clone(),
                    exposure_sec: row.exposure_sec.or(query.exposure_sec).unwrap_or(default_exposure_sec),
                    count: row.count,
                })
                .collect(),
        ),
        None => {
            let chosen = query
                .filter_set
                .as_deref()
                .and_then(|id| report.suggestions.iter().find(|s| s.id == id))
                .or_else(|| report.suggestions.first());
            let exposure_sec = query.exposure_sec.unwrap_or(default_exposure_sec);
            let filters: Vec<Option<String>> = match chosen {
                Some(set) if !set.filters.is_empty() => set.filters.iter().cloned().map(Some).collect(),
                _ => vec![None],
            };
            (
                chosen.map(|s| s.id.clone()),
                filters
                    .into_iter()
                    .map(|filter| PlanRow {
                        role: filter.as_deref().map(role_of),
                        filter,
                        exposure_sec,
                        count: None,
                    })
                    .collect(),
            )
        }
    };
    let strategy = query.strategy.unwrap_or_default();
    let counts = allocate_counts(window.minutes, &rows, strategy);
    let exposures: Vec<PlannedExposure> = rows
        .into_iter()
        .zip(counts)
        .map(|(row, count)| PlannedExposure {
            filter: row.filter,
            role: row.role,
            exposure_sec: row.exposure_sec,
            count,
        })
        .collect();
    let imaging_minutes = exposures
        .iter()
        .map(|e| f64::from(e.count) * e.exposure_sec / 60.0)
        .sum::<f64>()
        .round();
    report.plan = Some(ExposurePlan { strategy, filter_set, exposures, imaging_minutes });
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labeled(names: &[&str]) -> Vec<LabeledFilter> {
        let names: Vec<String> = names.iter().map(|s| s.to_string()).collect();
        label_filters(&names, &BTreeMap::new())
    }

    #[test]
    fn classifies_common_filter_names() {
        use FilterRole::*;
        let cases = [
            ("L", Luminance),
            ("Lum", Luminance),
            ("L-3", Luminance),
            ("R", Red),
            ("Green", Green),
            ("B", Blue),
            ("Ha", Ha),
            ("H-alpha 7nm", Ha),
            ("Ha3nm", Ha),
            ("OIII", Oiii),
            ("O3", Oiii),
            ("SII", Sii),
            ("S2", Sii),
            ("L-eXtreme", DualBand),
            ("L-eNhance", DualBand),
            ("ALP-T", DualBand),
            ("UV/IR Cut", Broadband),
            ("L-Pro", Broadband),
            ("Dark", Dark),
            ("Hat", Other),
            ("Filter 7", Other),
        ];
        for (name, role) in cases {
            assert_eq!(classify_filter(name), role, "{name}");
        }
    }

    #[test]
    fn rig_labels_override_the_guess() {
        let mut labels = BTreeMap::new();
        labels.insert("slot 5".to_string(), FilterRole::Ha);
        let filters = label_filters(&["Slot 5".into(), "Slot 6".into()], &labels);
        assert_eq!(filters[0].role, FilterRole::Ha);
        assert!(filters[0].labeled);
        assert_eq!(filters[1].role, FilterRole::Other);
    }

    #[test]
    fn suggests_sets_for_mono_wheels_by_target_kind() {
        let filters = labeled(&["L", "R", "G", "B", "Ha", "OIII", "SII"]);
        let sensor = infer_sensor(None, &filters);
        assert_eq!(sensor, Some(CameraSensor::Mono));

        let galaxy = suggest_filter_sets(sensor, &filters, Some(ObservatoryTargetKind::Galaxy));
        let ids: Vec<&str> = galaxy.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["lrgb", "rgb", "l", "sho", "hoo", "ha"]);
        assert_eq!(galaxy[0].filters, ["L", "R", "G", "B"]);

        let nebula = suggest_filter_sets(sensor, &filters, Some(ObservatoryTargetKind::Emission));
        assert_eq!(nebula[0].id, "sho");
        assert_eq!(nebula[0].filters, ["SII", "Ha", "OIII"]);
    }

    #[test]
    fn suggests_dual_band_and_plain_color_for_osc() {
        let filters = labeled(&["L-eXtreme", "UV/IR Cut"]);
        let sets = suggest_filter_sets(Some(CameraSensor::Color), &filters, Some(ObservatoryTargetKind::Emission));
        let ids: Vec<&str> = sets.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["dualband", "broadband", "osc"]);
        assert!(sets[2].filters.is_empty());

        let none = suggest_filter_sets(Some(CameraSensor::Color), &[], None);
        assert_eq!(none.len(), 1);
        assert_eq!(none[0].id, "osc");
    }

    fn row(filter: &str, count: Option<u32>) -> PlanRow {
        PlanRow {
            filter: Some(filter.into()),
            role: Some(classify_filter(filter)),
            exposure_sec: 120.0,
            count,
        }
    }

    #[test]
    fn even_split_gives_every_filter_the_same_time() {
        let rows = [row("L", None), row("R", None), row("G", None), row("B", None)];
        let counts = allocate_counts(6.0 * 60.0 + SETUP_MINUTES, &rows, AllocationStrategy::Even);
        // 6 h / 4 filters = 90 min each; 90 * 60 / 128 s = 42 frames.
        assert_eq!(counts, [42, 42, 42, 42]);
    }

    #[test]
    fn lum_weighted_gives_luminance_as_much_as_the_colors_combined() {
        let rows = [row("L", None), row("R", None), row("G", None), row("B", None)];
        let counts = allocate_counts(6.0 * 60.0 + SETUP_MINUTES, &rows, AllocationStrategy::LumWeighted);
        // 3 h of L, 1 h each of R, G, B.
        assert_eq!(counts, [84, 28, 28, 28]);

        let narrowband = [row("Ha", None), row("OIII", None)];
        assert_eq!(
            allocate_counts(120.0 + SETUP_MINUTES, &narrowband, AllocationStrategy::LumWeighted),
            allocate_counts(120.0 + SETUP_MINUTES, &narrowband, AllocationStrategy::Even),
            "without luminance and color it splits evenly"
        );
    }

    #[test]
    fn fixed_counts_are_kept_and_the_rest_fill_the_night() {
        let rows = [row("Ha", Some(30)), row("OIII", None)];
        let counts = allocate_counts(120.0 + SETUP_MINUTES, &rows, AllocationStrategy::Even);
        // Ha takes 30 * 128 s = 64 min; OIII gets the other 56 min = 26 frames.
        assert_eq!(counts, [30, 26]);
    }

    fn phoenix() -> Site {
        Site { latitude_deg: 33.4, longitude_deg: -112.1, elevation_m: 340.0 }
    }

    fn at(iso: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(iso).unwrap().with_timezone(&Utc)
    }

    fn m42() -> Target {
        Target { name: "M42".into(), ra_deg: 83.82, dec_deg: -5.39 }
    }

    #[test]
    fn reports_darkness_alone_without_a_target() {
        let query = NightQuery::default();
        let report = night_report(NightInputs {
            site: phoenix(),
            from: at("2026-12-10T00:00:00Z"),
            target: None,
            min_altitude_deg: 30.0,
            sensor: None,
            filters: Vec::new(),
            default_exposure_sec: 300.0,
            query: &query,
        });
        let dark = report.dark.expect("Phoenix gets dark in December");
        assert!((600.0..720.0).contains(&dark.minutes), "about 11 h, got {}", dark.minutes);
        assert!(report.target.is_none() && report.plan.is_none() && report.problem.is_none());
    }

    #[test]
    fn fills_the_target_window_with_the_suggested_set() {
        let query = NightQuery { strategy: Some(AllocationStrategy::LumWeighted), ..NightQuery::default() };
        let filters = labeled(&["L", "R", "G", "B", "Ha"]);
        let report = night_report(NightInputs {
            site: phoenix(),
            from: at("2026-12-10T00:00:00Z"),
            target: Some((m42(), Some(ObservatoryTargetKind::Galaxy))),
            min_altitude_deg: 30.0,
            sensor: Some(CameraSensor::Mono),
            filters,
            default_exposure_sec: 120.0,
            query: &query,
        });
        let target = report.target.expect("target");
        let window = target.window.expect("M42 is up in December");
        let plan = report.plan.expect("plan");
        assert_eq!(plan.filter_set.as_deref(), Some("lrgb"));
        let counts: Vec<u32> = plan.exposures.iter().map(|e| e.count).collect();
        assert_eq!(counts[1], counts[2]);
        assert!(counts[0] >= 3 * counts[1] - 1 && counts[0] <= 3 * counts[1] + 1, "{counts:?}");
        assert!(plan.imaging_minutes <= window.minutes);
    }

    #[test]
    fn says_so_when_there_is_no_darkness() {
        let query = NightQuery::default();
        let report = night_report(NightInputs {
            site: Site { latitude_deg: 60.0, longitude_deg: 10.0, elevation_m: 0.0 },
            from: at("2026-06-21T12:00:00Z"),
            target: Some((m42(), None)),
            min_altitude_deg: 30.0,
            sensor: None,
            filters: Vec::new(),
            default_exposure_sec: 300.0,
            query: &query,
        });
        assert!(report.dark.is_none() && report.plan.is_none());
        assert!(report.problem.unwrap().contains("no astronomical darkness"));
    }
}
