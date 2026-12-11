use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use regex::Regex;
use tokio::net::{TcpStream, UdpSocket};

use crate::astronomy::url_encode_component;
use crate::types::{
    DiscoveredRigStatus, NinaProfileSummary, ObservatoryDiscoveredRig, ObservatoryDiscoveryReport,
    ObservatoryNinaDetection, ObservatoryProviderKind, ObservatorySettings, RigConfig,
    INDI_DEFAULT_PORT, NINA_DEFAULT_API_PORT,
};

const DEFAULT_NINA_PORTS: &[u16] = &[1888, 1889, 1890, 1891];
const DEFAULT_ASCOM_PORTS: &[u16] = &[11111, 32323];
const DEFAULT_INDI_PORTS: &[u16] = &[7624];
const DEFAULT_PROBE_TIMEOUT_MS: u64 = 600;
const ALPACA_DISCOVERY_PORT: u16 = 32227;
const ALPACA_DISCOVERY_WAIT_MS: u64 = 350;

pub const NINA_PLUGIN_MISSING_WARNING: &str =
    "NINA was found, but the 'Advanced API' plugin was not detected in %LOCALAPPDATA%\\NINA\\Plugins. Install and enable 'Advanced API' in NINA's Plugins tab so Discovery can connect.";

fn parse_nina_root_tag(xml: &str, target_tag: &str) -> Option<String> {
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    let re = TAG_RE.get_or_init(|| Regex::new(r"<(/?)([\w:.]+)[^>]*?(/?)>").unwrap());
    let mut depth: isize = 0;

    for m in re.captures_iter(xml) {
        let full = m.get(0)?;
        let whole = full.as_str();
        if whole.starts_with("<?") || whole.starts_with("<!") {
            continue;
        }
        let closing = m.get(1).map(|c| c.as_str()).unwrap_or("");
        let name = m.get(2).map(|c| c.as_str()).unwrap_or("");
        let self_closing = m.get(3).map(|c| c.as_str()).unwrap_or("");

        if closing == "/" {
            depth -= 1;
            continue;
        }
        if depth == 1 && name == target_tag && self_closing != "/" {
            let start = full.end();
            let end = xml[start..].find("</")?;
            let val = xml[start..start + end].trim();
            return if val.is_empty() {
                None
            } else {
                Some(val.to_string())
            };
        }
        if self_closing != "/" {
            depth += 1;
        }
    }
    None
}

pub fn parse_nina_profile_name(xml: &str) -> Option<String> {
    parse_nina_root_tag(xml, "Name")
}

pub fn parse_nina_profile_last_used(xml: &str) -> Option<i64> {
    let raw = parse_nina_root_tag(xml, "LastUsed")?;
    chrono::DateTime::parse_from_rfc3339(&raw)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

fn env_get<'a>(env: Option<&'a HashMap<String, String>>, key: &str) -> Option<String> {
    match env {
        Some(map) => map.get(key).cloned(),
        None => std::env::var(key).ok(),
    }
    .map(|v| v.trim().to_string())
    .filter(|v| !v.is_empty())
}

pub async fn detect_nina_executables(env: Option<&HashMap<String, String>>) -> Vec<String> {
    let mut roots = Vec::new();
    let mut seen_roots = HashSet::new();
    for candidate in [
        env_get(env, "ProgramW6432").map(PathBuf::from),
        env_get(env, "ProgramFiles").map(PathBuf::from),
        env_get(env, "ProgramFiles(x86)").map(PathBuf::from),
        env_get(env, "LOCALAPPDATA").map(|p| PathBuf::from(p).join("Programs")),
    ]
    .into_iter()
    .flatten()
    {
        if seen_roots.insert(candidate.clone()) {
            roots.push(candidate);
        }
    }

    let mut found = Vec::new();
    for root in roots {
        let Ok(mut entries) = tokio::fs::read_dir(&root).await else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            let upper = name.to_uppercase();
            if upper.starts_with("N.I.N.A") || upper.starts_with("NINA") {
                let exe = entry.path().join("NINA.exe");
                if tokio::fs::metadata(&exe).await.is_ok_and(|m| m.is_file()) {
                    found.push(exe.to_string_lossy().to_string());
                }
            }
        }
    }
    found
}

pub async fn list_nina_profiles(env: Option<&HashMap<String, String>>) -> Vec<NinaProfileSummary> {
    let Some(local) = env_get(env, "LOCALAPPDATA") else {
        return Vec::new();
    };
    let dir = PathBuf::from(local).join("NINA").join("Profiles");
    let Ok(mut entries) = tokio::fs::read_dir(&dir).await else {
        return Vec::new();
    };

    struct Record {
        id: String,
        name: String,
        last_used: Option<i64>,
        mtime_ms: i64,
    }

    let mut records = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        let file_name = entry.file_name().to_string_lossy().to_string();
        if !file_name.to_lowercase().ends_with(".profile") {
            continue;
        }
        let path = entry.path();
        let Ok(xml) = tokio::fs::read_to_string(&path).await else {
            continue;
        };
        let mtime_ms = tokio::fs::metadata(&path)
            .await
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let id = file_name[..file_name.len() - ".profile".len()].to_string();
        let name = parse_nina_profile_name(&xml).unwrap_or_else(|| id.clone());
        let last_used = parse_nina_profile_last_used(&xml);
        records.push(Record {
            id,
            name,
            last_used,
            mtime_ms,
        });
    }

    records.sort_by(|left, right| {
        match (left.last_used, right.last_used) {
            (Some(l), Some(r)) if l != r => return r.cmp(&l),
            (Some(_), None) => return std::cmp::Ordering::Less,
            (None, Some(_)) => return std::cmp::Ordering::Greater,
            _ => {}
        }
        if left.mtime_ms != right.mtime_ms {
            return right.mtime_ms.cmp(&left.mtime_ms);
        }
        left.name.cmp(&right.name)
    });

    records
        .into_iter()
        .map(|r| NinaProfileSummary { id: r.id, name: r.name })
        .collect()
}

pub async fn detect_nina_advanced_api_plugin(env: Option<&HashMap<String, String>>) -> bool {
    static PLUGIN_RE: OnceLock<Regex> = OnceLock::new();
    let plugin_re = PLUGIN_RE.get_or_init(|| Regex::new(r"(?i)ninaapi|advanced.?api").unwrap());

    let Some(local) = env_get(env, "LOCALAPPDATA") else {
        return false;
    };
    let root = PathBuf::from(local).join("NINA").join("Plugins");
    let mut queue = VecDeque::new();
    queue.push_back((root, 0usize));
    let mut visited = 0usize;

    while let Some((dir, depth)) = queue.pop_front() {
        if visited >= 500 {
            return false;
        }
        let Ok(mut entries) = tokio::fs::read_dir(&dir).await else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            visited += 1;
            if visited > 500 {
                return false;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if plugin_re.is_match(&name) {
                return true;
            }
            if depth < 4 {
                if let Ok(ft) = entry.file_type().await {
                    if ft.is_dir() {
                        queue.push_back((entry.path(), depth + 1));
                    }
                }
            }
        }
    }
    false
}

pub async fn detect_nina_configured_ports(env: Option<&HashMap<String, String>>) -> Vec<u16> {
    static PORT_RE: OnceLock<Regex> = OnceLock::new();
    let port_re = PORT_RE.get_or_init(|| {
        Regex::new(r#"(?is)<setting\s+name="Port"[^>]*>.*?<value>(\d+)</value>"#).unwrap()
    });

    let Some(local) = env_get(env, "LOCALAPPDATA") else {
        return Vec::new();
    };
    let nina_data = PathBuf::from(local).join("NINA");
    let Ok(mut top_entries) = tokio::fs::read_dir(&nina_data).await else {
        return Vec::new();
    };

    let mut ports = Vec::new();
    let mut seen = HashSet::new();
    let mut visited = 0usize;

    while let Ok(Some(app_dir)) = top_entries.next_entry().await {
        let Ok(ft) = app_dir.file_type().await else {
            continue;
        };
        if !ft.is_dir()
            || !app_dir
                .file_name()
                .to_string_lossy()
                .starts_with("NINA.exe_Url_")
        {
            continue;
        }
        let Ok(mut version_entries) = tokio::fs::read_dir(app_dir.path()).await else {
            continue;
        };
        while let Ok(Some(ver_dir)) = version_entries.next_entry().await {
            visited += 1;
            if visited > 200 {
                return ports;
            }
            let Ok(vft) = ver_dir.file_type().await else {
                continue;
            };
            if !vft.is_dir() {
                continue;
            }
            let config_path = ver_dir.path().join("user.config");
            let Ok(xml) = tokio::fs::read_to_string(&config_path).await else {
                continue;
            };
            for caps in port_re.captures_iter(&xml) {
                if let Some(raw_port) = caps.get(1) {
                    if let Ok(port) = raw_port.as_str().parse::<u16>() {
                        if port >= 1 && seen.insert(port) {
                            ports.push(port);
                        }
                    }
                }
            }
        }
    }
    ports
}

#[derive(Debug, Clone, Default)]
pub struct DiscoverLocalOptions {
    pub env: Option<HashMap<String, String>>,
    pub nina_ports: Option<Vec<u16>>,
    pub ascom_ports: Option<Vec<u16>>,
    pub indi_ports: Option<Vec<u16>>,
    pub skip_udp_discovery: bool,
    pub probe_timeout_ms: Option<u64>,
    pub existing_rigs: Vec<RigConfig>,
}

fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim().to_ascii_lowercase();
    let stripped = trimmed.trim_start_matches('[').trim_end_matches(']');
    matches!(stripped, "127.0.0.1" | "localhost" | "::1")
}

fn normalize_host(host: &str) -> String {
    let trimmed = host.trim().to_ascii_lowercase();
    let stripped = trimmed.trim_start_matches('[').trim_end_matches(']');
    if matches!(stripped, "localhost" | "::1") {
        "127.0.0.1".to_string()
    } else {
        stripped.to_string()
    }
}

fn normalize_base_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if let Ok(parsed) = reqwest::Url::parse(trimmed) {
        let host = parsed.host_str().map(normalize_host).unwrap_or_default();
        let port_part = parsed.port().map(|p| format!(":{p}")).unwrap_or_default();
        let path_part = parsed.path().trim_end_matches('/');
        return format!("{}://{}{}{}", parsed.scheme(), host, port_part, path_part)
            .to_ascii_lowercase();
    }
    trimmed.to_ascii_lowercase()
}

pub fn rig_endpoint_signature(rig: &RigConfig) -> String {
    match rig {
        RigConfig::Nina { host, port, .. } => format!("nina:{}:{port}", normalize_host(host)),
        RigConfig::Ascom { base_url, .. } => format!("ascom:{}", normalize_base_url(base_url)),
        RigConfig::Indi { host, port, .. } => format!("indi:{}:{port}", normalize_host(host)),
        RigConfig::Simulator { id, .. } => format!("simulator:{id}"),
    }
}

fn is_candidate_configured(
    rig: &RigConfig,
    status: DiscoveredRigStatus,
    existing_rigs: &[RigConfig],
) -> bool {
    let sig = rig_endpoint_signature(rig);
    if existing_rigs.iter().any(|e| rig_endpoint_signature(e) == sig) {
        return true;
    }
    if matches!(rig.provider(), ObservatoryProviderKind::Nina)
        && status == DiscoveredRigStatus::Installed
    {
        return existing_rigs.iter().any(|existing| match existing {
            RigConfig::Nina { host, .. } => is_loopback_host(host),
            _ => false,
        });
    }
    false
}

struct LiveNinaProbe {
    port: u16,
    version: String,
    profile_name: Option<String>,
    profile_id: Option<String>,
}

async fn probe_nina_port(client: &reqwest::Client, port: u16, timeout_ms: u64) -> Option<LiveNinaProbe> {
    let base_url = format!("http://127.0.0.1:{port}/v2/api");
    let resp = client
        .get(format!("{base_url}/version"))
        .timeout(Duration::from_millis(timeout_ms))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let envelope: serde_json::Value = resp.json().await.ok()?;
    if envelope.get("Success").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }
    let response_val = envelope.get("Response")?;
    if response_val.is_null() {
        return None;
    }
    let version = match response_val {
        serde_json::Value::String(s) => s.trim().to_string(),
        other => other.to_string(),
    };
    let version = if version.is_empty() {
        "unknown".to_string()
    } else {
        version
    };

    let mut profile_name = None;
    let mut profile_id = None;
    if let Ok(prof_resp) = client
        .get(format!("{base_url}/profile/show?active=true"))
        .timeout(Duration::from_millis(timeout_ms.max(1000)))
        .send()
        .await
    {
        if let Ok(prof_json) = prof_resp.json::<serde_json::Value>().await {
            if prof_json.get("Success").and_then(|v| v.as_bool()) == Some(true) {
                if let Some(inner) = prof_json.get("Response").and_then(|v| v.as_object()) {
                    if let Some(n) = inner.get("Name").and_then(|v| v.as_str()) {
                        if !n.trim().is_empty() {
                            profile_name = Some(n.trim().to_string());
                        }
                    }
                    if let Some(id) = inner.get("Id").and_then(|v| v.as_str()) {
                        if !id.trim().is_empty() {
                            profile_id = Some(id.trim().to_string());
                        }
                    }
                }
            }
        }
    }

    Some(LiveNinaProbe {
        port,
        version,
        profile_name,
        profile_id,
    })
}

async fn discover_alpaca_udp_urls() -> Vec<String> {
    let Ok(socket) = UdpSocket::bind("0.0.0.0:0").await else {
        return Vec::new();
    };
    let _ = socket.set_broadcast(true);
    let payload = b"alpacadiscovery1";
    let _ = socket
        .send_to(payload, format!("127.0.0.1:{ALPACA_DISCOVERY_PORT}"))
        .await;
    let _ = socket
        .send_to(payload, format!("255.255.255.255:{ALPACA_DISCOVERY_PORT}"))
        .await;

    let mut urls = Vec::new();
    let mut seen = HashSet::new();
    let mut buf = [0u8; 2048];
    let deadline = tokio::time::Instant::now() + Duration::from_millis(ALPACA_DISCOVERY_WAIT_MS);

    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline - now;
        match tokio::time::timeout(remaining, socket.recv_from(&mut buf)).await {
            Ok(Ok((len, addr))) => {
                if let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&buf[..len]) {
                    if let Some(port) = parsed.get("AlpacaPort").and_then(|v| v.as_u64()) {
                        if (1..=65535).contains(&port) {
                            let host = match addr.ip() {
                                std::net::IpAddr::V6(v6) => format!("[{v6}]"),
                                std::net::IpAddr::V4(v4) => v4.to_string(),
                            };
                            let url = format!("http://{host}:{port}");
                            if seen.insert(url.clone()) {
                                urls.push(url);
                            }
                        }
                    }
                }
            }
            _ => break,
        }
    }
    urls
}

struct LiveAscomProbe {
    base_url: String,
    server_name: String,
    device_count: Option<usize>,
}

async fn probe_ascom_url(
    client: &reqwest::Client,
    base_url: &str,
    timeout_ms: u64,
) -> Option<LiveAscomProbe> {
    let clean_url = base_url.trim_end_matches('/').to_string();
    let resp = client
        .get(format!("{clean_url}/management/apiversions"))
        .timeout(Duration::from_millis(timeout_ms))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let versions: serde_json::Value = resp.json().await.ok()?;
    let has_num = versions
        .get("Value")
        .and_then(|v| v.as_array())
        .is_some_and(|arr| arr.iter().any(|x| x.is_number()));
    if !has_num {
        return None;
    }

    let (desc_res, dev_res) = tokio::join!(
        client
            .get(format!("{clean_url}/management/v1/description"))
            .timeout(Duration::from_millis(timeout_ms))
            .send(),
        client
            .get(format!("{clean_url}/management/v1/configureddevices"))
            .timeout(Duration::from_millis(timeout_ms))
            .send(),
    );

    let mut server_name = "ASCOM Alpaca".to_string();
    if let Ok(r) = desc_res {
        if let Ok(json) = r.json::<serde_json::Value>().await {
            if let Some(name) = json
                .get("Value")
                .and_then(|v| v.get("ServerName"))
                .and_then(|v| v.as_str())
            {
                if !name.trim().is_empty() {
                    server_name = name.trim().to_string();
                }
            }
        }
    }

    let mut device_count = None;
    if let Ok(r) = dev_res {
        if let Ok(json) = r.json::<serde_json::Value>().await {
            if let Some(arr) = json.get("Value").and_then(|v| v.as_array()) {
                device_count = Some(arr.len());
            }
        }
    }

    Some(LiveAscomProbe {
        base_url: clean_url,
        server_name,
        device_count,
    })
}

async fn probe_indi_port(port: u16, timeout_ms: u64) -> bool {
    matches!(
        tokio::time::timeout(
            Duration::from_millis(timeout_ms),
            TcpStream::connect(("127.0.0.1", port))
        )
        .await,
        Ok(Ok(_))
    )
}

pub async fn discover_local_observatories(
    options: DiscoverLocalOptions,
) -> ObservatoryDiscoveryReport {
    let timeout_ms = options.probe_timeout_ms.unwrap_or(DEFAULT_PROBE_TIMEOUT_MS);
    let client = reqwest::Client::new();

    let (executables, profiles, plugin_installed, configured_ports) = tokio::join!(
        detect_nina_executables(options.env.as_ref()),
        list_nina_profiles(options.env.as_ref()),
        detect_nina_advanced_api_plugin(options.env.as_ref()),
        detect_nina_configured_ports(options.env.as_ref()),
    );

    let mut nina_ports = Vec::new();
    let mut seen_nina = HashSet::new();
    for &p in options
        .nina_ports
        .as_deref()
        .unwrap_or(DEFAULT_NINA_PORTS)
        .iter()
        .chain(configured_ports.iter())
    {
        if seen_nina.insert(p) {
            nina_ports.push(p);
        }
    }

    let mut ascom_ports = Vec::new();
    let mut seen_ascom_ports = HashSet::new();
    for &p in options.ascom_ports.as_deref().unwrap_or(DEFAULT_ASCOM_PORTS) {
        if seen_ascom_ports.insert(p) {
            ascom_ports.push(p);
        }
    }

    let mut indi_ports = Vec::new();
    let mut seen_indi_ports = HashSet::new();
    for &p in options.indi_ports.as_deref().unwrap_or(DEFAULT_INDI_PORTS) {
        if seen_indi_ports.insert(p) {
            indi_ports.push(p);
        }
    }

    let (nina_results, udp_ascom_urls, indi_results) = tokio::join!(
        futures_util::future::join_all(
            nina_ports
                .iter()
                .map(|&port| probe_nina_port(&client, port, timeout_ms))
        ),
        async {
            if options.skip_udp_discovery {
                Vec::new()
            } else {
                discover_alpaca_udp_urls().await
            }
        },
        futures_util::future::join_all(
            indi_ports
                .iter()
                .map(|&port| async move { (port, probe_indi_port(port, timeout_ms.min(400)).await) })
        ),
    );

    let mut ascom_urls = Vec::new();
    let mut seen_ascom = HashSet::new();
    for url in udp_ascom_urls
        .into_iter()
        .chain(ascom_ports.iter().map(|p| format!("http://127.0.0.1:{p}")))
    {
        let clean = url.trim_end_matches('/').to_string();
        let norm = normalize_base_url(&clean);
        if seen_ascom.insert(norm) {
            ascom_urls.push(clean);
        }
    }
    let ascom_results = futures_util::future::join_all(
        ascom_urls
            .iter()
            .map(|url| probe_ascom_url(&client, url, timeout_ms)),
    )
    .await;

    let mut discovered = Vec::new();
    let mut warnings = Vec::new();
    let mut running_ports = Vec::new();

    for live in nina_results.into_iter().flatten() {
        running_ports.push(live.port);
        let id = if live.port == NINA_DEFAULT_API_PORT {
            "nina".to_string()
        } else {
            format!("nina-{}", live.port)
        };
        let name = live.profile_name.clone().unwrap_or_else(|| {
            if live.port == NINA_DEFAULT_API_PORT {
                "NINA".to_string()
            } else {
                format!("NINA ({})", live.port)
            }
        });
        let detail = format!(
            "NINA {} responding on port {}{}",
            live.version,
            live.port,
            live.profile_name
                .as_deref()
                .map(|p| format!(" ({p})"))
                .unwrap_or_default()
        );
        let rig = RigConfig::Nina {
            id,
            name,
            host: "127.0.0.1".to_string(),
            port: live.port,
            executable_path: executables.first().cloned().unwrap_or_default(),
            profile_id: live
                .profile_id
                .or_else(|| profiles.first().map(|p| p.id.clone()))
                .unwrap_or_default(),
            auto_start: true,
            session: Default::default(),
        };
        let already_configured =
            is_candidate_configured(&rig, DiscoveredRigStatus::Online, &options.existing_rigs);
        discovered.push(ObservatoryDiscoveredRig {
            rig,
            status: DiscoveredRigStatus::Online,
            detail,
            already_configured,
        });
    }

    if running_ports.is_empty() && !executables.is_empty() {
        let exe = executables[0].clone();
        let rig = RigConfig::Nina {
            id: "nina".to_string(),
            name: profiles
                .first()
                .map(|p| p.name.clone())
                .unwrap_or_else(|| "NINA".to_string()),
            host: "127.0.0.1".to_string(),
            port: configured_ports.first().copied().unwrap_or(NINA_DEFAULT_API_PORT),
            executable_path: exe.clone(),
            profile_id: profiles.first().map(|p| p.id.clone()).unwrap_or_default(),
            auto_start: true,
            session: Default::default(),
        };
        let already_configured =
            is_candidate_configured(&rig, DiscoveredRigStatus::Installed, &options.existing_rigs);
        discovered.push(ObservatoryDiscoveredRig {
            rig,
            status: DiscoveredRigStatus::Installed,
            detail: format!("Installed at {exe} (not currently running)"),
            already_configured,
        });
        if !plugin_installed {
            warnings.push(NINA_PLUGIN_MISSING_WARNING.to_string());
        }
    }

    for live in ascom_results.into_iter().flatten() {
        let parsed_port = reqwest::Url::parse(&live.base_url)
            .ok()
            .and_then(|u| u.port())
            .map(|p| format!("ascom-{p}"))
            .unwrap_or_else(|| "ascom".to_string());
        let detail = format!(
            "{} at {}{}",
            live.server_name,
            live.base_url,
            live.device_count
                .map(|c| format!(" ({c} device{})", if c == 1 { "" } else { "s" }))
                .unwrap_or_default()
        );
        let rig = RigConfig::Ascom {
            id: parsed_port,
            name: live.server_name,
            base_url: live.base_url,
            devices: None,
        };
        if !is_loopback_rig(&rig) {
            if let RigConfig::Ascom { ref name, ref base_url, .. } = rig {
                warnings.push(format!(
                    "Discovered remote ASCOM Alpaca server {name} at {base_url} — add it manually in Rigs if you trust this device (not auto-added)."
                ));
            }
        }
        let already_configured =
            is_candidate_configured(&rig, DiscoveredRigStatus::Online, &options.existing_rigs);
        discovered.push(ObservatoryDiscoveredRig {
            rig,
            status: DiscoveredRigStatus::Online,
            detail,
            already_configured,
        });
    }

    for (port, online) in indi_results {
        if !online {
            continue;
        }
        let id = if port == INDI_DEFAULT_PORT {
            "indi".to_string()
        } else {
            format!("indi-{port}")
        };
        let name = if port == INDI_DEFAULT_PORT {
            "INDI Server".to_string()
        } else {
            format!("INDI Server ({port})")
        };
        let rig = RigConfig::Indi {
            id,
            name,
            host: "127.0.0.1".to_string(),
            port,
            devices: None,
            session: None,
        };
        let already_configured =
            is_candidate_configured(&rig, DiscoveredRigStatus::Online, &options.existing_rigs);
        discovered.push(ObservatoryDiscoveredRig {
            rig,
            status: DiscoveredRigStatus::Online,
            detail: format!("INDI TCP server listening on 127.0.0.1:{port}"),
            already_configured,
        });
    }

    ObservatoryDiscoveryReport {
        rigs: discovered,
        nina: ObservatoryNinaDetection {
            executables,
            profiles,
            plugin_installed,
            running_ports,
            configured_ports,
        },
        warnings,
    }
}

fn allocate_unique_id(base_id: &str, used_ids: &mut HashSet<String>) -> String {
    let mut sanitized: String = base_id
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    if sanitized.is_empty() {
        sanitized = "rig".to_string();
    }
    if used_ids.insert(sanitized.clone()) {
        return sanitized;
    }
    let mut suffix = 2usize;
    loop {
        let candidate = format!("{sanitized}-{suffix}");
        if used_ids.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

pub fn is_loopback_rig(rig: &RigConfig) -> bool {
    let is_loopback_host = |host: &str| -> bool {
        let trimmed = host.trim().trim_start_matches('[').trim_end_matches(']');
        trimmed.eq_ignore_ascii_case("localhost")
            || trimmed
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    };
    match rig {
        RigConfig::Nina { host, .. } | RigConfig::Indi { host, .. } => is_loopback_host(host),
        RigConfig::Simulator { .. } => true,
        RigConfig::Ascom { base_url, .. } => reqwest::Url::parse(base_url)
            .ok()
            .and_then(|u| u.host_str().map(is_loopback_host))
            .unwrap_or(false),
    }
}

pub fn merge_discovered_rigs(
    current: &ObservatorySettings,
    report: &ObservatoryDiscoveryReport,
    replace: bool,
) -> (ObservatorySettings, Vec<RigConfig>) {
    let mut merged: Vec<RigConfig> = if replace {
        Vec::new()
    } else {
        current.rigs.clone()
    };
    let mut used_ids: HashSet<String> = merged.iter().map(|r| r.id().to_string()).collect();
    let mut added = Vec::new();

    for candidate in &report.rigs {
        if !is_loopback_rig(&candidate.rig) {
            continue;
        }
        if is_candidate_configured(&candidate.rig, candidate.status, &merged) {
            continue;
        }
        let id = allocate_unique_id(candidate.rig.id(), &mut used_ids);
        let rig = candidate.rig.with_id(id);
        merged.push(rig.clone());
        added.push(rig);
    }

    let next_default = if replace || current.default_rig_id.is_none() {
        merged.first().map(|r| r.id().to_string())
    } else if let Some(ref existing_default) = current.default_rig_id {
        if merged.iter().any(|r| r.id() == existing_default) {
            Some(existing_default.clone())
        } else {
            merged.first().map(|r| r.id().to_string())
        }
    } else {
        None
    };

    let observatory = ObservatorySettings {
        rigs: merged,
        default_rig_id: next_default,
        pier_camera_rtsp_url: current.pier_camera_rtsp_url.clone(),
        camera_server: current.camera_server.clone(),
        sequences: current.sequences.clone(),
        auto_update: current.auto_update,
    };

    (observatory, added)
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConnectUrl {
    pub label: String,
    pub url: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectUrls {
    pub local_url: String,
    pub remote_urls: Vec<RemoteConnectUrl>,
}

fn is_tailscale_cgnat(ip: std::net::Ipv4Addr) -> bool {
    let octets = ip.octets();
    octets[0] == 100 && (64..=127).contains(&octets[1])
}

fn is_virtual_adapter(name: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)loopback|vethernet|wsl|hyper-v|docker|virtualbox|vmware").unwrap()
    });
    re.is_match(name)
}

pub fn build_connect_urls(port: u16, host: &str, token: &str) -> ConnectUrls {
    let hash = format!("#token={}", url_encode_component(token));
    let normalized_host = host.trim();
    let is_wildcard =
        normalized_host.is_empty() || normalized_host == "0.0.0.0" || normalized_host == "::";
    let local_host = if is_wildcard || is_loopback_host(normalized_host) {
        "127.0.0.1"
    } else {
        normalized_host
    };
    let local_url = format!("http://{local_host}:{port}/{hash}");

    if !is_wildcard && is_loopback_host(normalized_host) {
        return ConnectUrls {
            local_url,
            remote_urls: Vec::new(),
        };
    }

    let mut remote_urls = Vec::new();
    if !is_wildcard {
        let label = match normalized_host.parse::<std::net::Ipv4Addr>() {
            Ok(v4) if is_tailscale_cgnat(v4) => "Tailscale",
            _ => "LAN",
        };
        remote_urls.push(RemoteConnectUrl {
            label: label.to_string(),
            url: format!("http://{normalized_host}:{port}/{hash}"),
        });
        return ConnectUrls {
            local_url,
            remote_urls,
        };
    }

    let mut tailscale_ips = Vec::new();
    let mut seen_tailscale = HashSet::new();
    let mut physical_lan_ips = Vec::new();
    let mut seen_physical = HashSet::new();
    let mut virtual_lan_ips = Vec::new();
    let mut seen_virtual = HashSet::new();

    if let Ok(netifas) = local_ip_address::list_afinet_netifas() {
        for (name, ip) in netifas {
            let std::net::IpAddr::V4(v4) = ip else {
                continue;
            };
            if v4.is_loopback() || v4.is_link_local() {
                continue;
            }
            if is_tailscale_cgnat(v4) {
                if seen_tailscale.insert(v4) {
                    tailscale_ips.push(v4);
                }
            } else if is_virtual_adapter(&name) {
                if seen_virtual.insert(v4) {
                    virtual_lan_ips.push(v4);
                }
            } else if seen_physical.insert(v4) {
                physical_lan_ips.push(v4);
            }
        }
    }

    for ip in tailscale_ips {
        remote_urls.push(RemoteConnectUrl {
            label: "Tailscale".to_string(),
            url: format!("http://{ip}:{port}/{hash}"),
        });
    }
    let lan_candidates = if !physical_lan_ips.is_empty() {
        physical_lan_ips
    } else {
        virtual_lan_ips
    };
    for ip in lan_candidates {
        remote_urls.push(RemoteConnectUrl {
            label: "LAN".to_string(),
            url: format!("http://{ip}:{port}/{hash}"),
        });
    }

    ConnectUrls {
        local_url,
        remote_urls,
    }
}

pub fn format_rig_summary(rig: &RigConfig) -> String {
    match rig {
        RigConfig::Nina {
            name,
            host,
            port,
            profile_id,
            ..
        } => format!(
            "{name} [NINA {host}:{port}{}]",
            if profile_id.is_empty() {
                String::new()
            } else {
                format!(", profile {profile_id}")
            }
        ),
        RigConfig::Ascom { name, base_url, .. } => format!("{name} [ASCOM {base_url}]"),
        RigConfig::Indi {
            name, host, port, ..
        } => format!("{name} [INDI {host}:{port}]"),
        RigConfig::Simulator { name, fail_percent, .. } => format!("{name} [Simulator, {fail_percent}% failures]"),
    }
}

#[allow(dead_code)]
fn _unused(_: &Path, _: SystemTime) {}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{extract::Query, routing::get, Json, Router};
    use tokio::net::TcpListener;

    async fn start_fake_nina(version: &str, profile_name: &str, profile_id: &str) -> u16 {
        let v = version.to_string();
        let pn = profile_name.to_string();
        let pid = profile_id.to_string();
        let app = Router::new()
            .route(
                "/v2/api/version",
                get({
                    let v = v.clone();
                    move || async move { Json(serde_json::json!({"Success": true, "Response": v})) }
                }),
            )
            .route(
                "/v2/api/profile/show",
                get({
                    let pn = pn.clone();
                    let pid = pid.clone();
                    move |Query(_): Query<HashMap<String, String>>| async move {
                        Json(serde_json::json!({
                            "Success": true,
                            "Response": { "Name": pn, "Id": pid }
                        }))
                    }
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        port
    }

    #[tokio::test]
    async fn detects_dual_live_nina_instances() {
        let port_a = start_fake_nina("3.1.2.0", "Widefield Pier", "prof-a").await;
        let port_b = start_fake_nina("3.2.0.0", "DeepSky C8", "prof-b").await;

        let report = discover_local_observatories(DiscoverLocalOptions {
            env: Some(HashMap::new()),
            nina_ports: Some(vec![port_a, port_b]),
            ascom_ports: Some(vec![]),
            indi_ports: Some(vec![]),
            skip_udp_discovery: true,
            probe_timeout_ms: Some(1000),
            existing_rigs: Vec::new(),
        })
        .await;

        assert_eq!(report.nina.running_ports, vec![port_a, port_b]);
        assert_eq!(report.rigs.len(), 2);
        assert_eq!(report.rigs[0].status, DiscoveredRigStatus::Online);
        assert_eq!(report.rigs[0].rig.name(), "Widefield Pier");
        assert_eq!(report.rigs[1].rig.name(), "DeepSky C8");
        assert!(report.warnings.is_empty());
    }

    #[tokio::test]
    async fn detects_installed_nina_profiles_custom_port_and_plugin() {
        let temp = tempfile::tempdir().unwrap();
        let program_files = temp.path().join("ProgramFiles");
        let nina_dir = program_files.join("N.I.N.A. - Nighttime Imaging 'N' Astronomy");
        let nina_exe = nina_dir.join("NINA.exe");
        let local_app_data = temp.path().join("LocalAppData");
        let profiles_dir = local_app_data.join("NINA").join("Profiles");
        let user_cfg_dir = local_app_data
            .join("NINA")
            .join("NINA.exe_Url_abc")
            .join("3.1.0.0");

        tokio::fs::create_dir_all(&nina_dir).await.unwrap();
        tokio::fs::write(&nina_exe, b"").await.unwrap();
        tokio::fs::create_dir_all(&profiles_dir).await.unwrap();
        tokio::fs::create_dir_all(&user_cfg_dir).await.unwrap();

        tokio::fs::write(
            profiles_dir.join("old-id.profile"),
            r#"<?xml version="1.0"?><Profile><Name>Older Scope</Name><LastUsed>2026-01-01T00:00:00Z</LastUsed></Profile>"#,
        )
        .await
        .unwrap();
        tokio::fs::write(
            profiles_dir.join("new-id.profile"),
            r#"<?xml version="1.0"?><Profile><Name>Active Scope</Name><LastUsed>2026-12-01T00:00:00Z</LastUsed></Profile>"#,
        )
        .await
        .unwrap();
        tokio::fs::write(
            user_cfg_dir.join("user.config"),
            r#"<configuration><userSettings><setting name="Port" serializeAs="String"><value>1999</value></setting></userSettings></configuration>"#,
        )
        .await
        .unwrap();

        let mut env = HashMap::new();
        env.insert(
            "ProgramFiles".to_string(),
            program_files.to_string_lossy().to_string(),
        );
        env.insert(
            "LOCALAPPDATA".to_string(),
            local_app_data.to_string_lossy().to_string(),
        );

        let without_plugin = discover_local_observatories(DiscoverLocalOptions {
            env: Some(env.clone()),
            nina_ports: Some(vec![]),
            ascom_ports: Some(vec![]),
            indi_ports: Some(vec![]),
            skip_udp_discovery: true,
            probe_timeout_ms: Some(150),
            existing_rigs: Vec::new(),
        })
        .await;

        assert_eq!(without_plugin.nina.plugin_installed, false);
        assert_eq!(without_plugin.nina.configured_ports, vec![1999]);
        assert_eq!(
            without_plugin.nina.profiles,
            vec![
                NinaProfileSummary {
                    id: "new-id".to_string(),
                    name: "Active Scope".to_string()
                },
                NinaProfileSummary {
                    id: "old-id".to_string(),
                    name: "Older Scope".to_string()
                },
            ]
        );
        assert_eq!(
            without_plugin.warnings,
            vec![NINA_PLUGIN_MISSING_WARNING.to_string()]
        );
        assert_eq!(without_plugin.rigs.len(), 1);
        assert_eq!(without_plugin.rigs[0].status, DiscoveredRigStatus::Installed);

        let plugin_dir = local_app_data.join("NINA").join("Plugins").join("AdvancedAPI");
        tokio::fs::create_dir_all(&plugin_dir).await.unwrap();
        tokio::fs::write(plugin_dir.join("ninaAPI.dll"), b"").await.unwrap();

        let with_plugin = discover_local_observatories(DiscoverLocalOptions {
            env: Some(env),
            nina_ports: Some(vec![]),
            ascom_ports: Some(vec![]),
            indi_ports: Some(vec![]),
            skip_udp_discovery: true,
            probe_timeout_ms: Some(150),
            existing_rigs: Vec::new(),
        })
        .await;
        assert!(with_plugin.nina.plugin_installed);
        assert!(with_plugin.warnings.is_empty());
    }

    #[tokio::test]
    async fn detects_ascom_and_indi_and_merges_idempotently() {
        let ascom_app = Router::new()
            .route(
                "/management/apiversions",
                get(|| async { Json(serde_json::json!({"Value": [1], "ErrorNumber": 0})) }),
            )
            .route(
                "/management/v1/description",
                get(|| async { Json(serde_json::json!({"Value": {"ServerName": "Alpaca Sim"}, "ErrorNumber": 0})) }),
            )
            .route(
                "/management/v1/configureddevices",
                get(|| async { Json(serde_json::json!({"Value": [{"DeviceType": "Telescope", "DeviceNumber": 0}], "ErrorNumber": 0})) }),
            );
        let ascom_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ascom_port = ascom_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(ascom_listener, ascom_app).await;
        });

        let indi_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let indi_port = indi_listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((_sock, _)) = indi_listener.accept().await {}
        });

        let report = discover_local_observatories(DiscoverLocalOptions {
            env: Some(HashMap::new()),
            nina_ports: Some(vec![]),
            ascom_ports: Some(vec![ascom_port]),
            indi_ports: Some(vec![indi_port]),
            skip_udp_discovery: true,
            probe_timeout_ms: Some(1000),
            existing_rigs: Vec::new(),
        })
        .await;

        assert_eq!(report.rigs.len(), 2);
        let settings = ObservatorySettings::default();
        let (merged1, added1) = merge_discovered_rigs(&settings, &report, false);
        assert_eq!(added1.len(), 2);
        assert_eq!(merged1.default_rig_id.as_deref(), Some(added1[0].id()));

        let (merged2, added2) = merge_discovered_rigs(&merged1, &report, false);
        assert!(added2.is_empty());
        assert_eq!(merged2.rigs.len(), 2);
    }

    #[test]
    fn builds_fragment_connect_urls_never_query_string() {
        let urls = build_connect_urls(3790, "0.0.0.0", "abc+/=123");
        assert_eq!(urls.local_url, "http://127.0.0.1:3790/#token=abc%2B%2F%3D123");
        assert!(!urls.local_url.contains("?token="));
        for remote in &urls.remote_urls {
            assert!(remote.url.contains("#token=abc%2B%2F%3D123"));
            assert!(!remote.url.contains("?token="));
        }

        let loopback = build_connect_urls(3790, "127.0.0.1", "secret");
        assert_eq!(loopback.local_url, "http://127.0.0.1:3790/#token=secret");
        assert!(loopback.remote_urls.is_empty());
    }

    #[test]
    fn merge_discovered_rigs_skips_non_loopback_lan_ascom_rigs() {
        let local_ascom = RigConfig::Ascom {
            id: "local-ascom".to_string(),
            name: "Local Alpaca".to_string(),
            base_url: "http://127.0.0.1:11111".to_string(),
            devices: None,
        };
        let remote_ascom = RigConfig::Ascom {
            id: "lan-ascom".to_string(),
            name: "LAN Alpaca".to_string(),
            base_url: "http://192.168.1.50:11111".to_string(),
            devices: None,
        };
        assert!(is_loopback_rig(&local_ascom));
        assert!(!is_loopback_rig(&remote_ascom));

        let report = ObservatoryDiscoveryReport {
            rigs: vec![
                ObservatoryDiscoveredRig {
                    rig: local_ascom,
                    status: DiscoveredRigStatus::Online,
                    detail: "local".into(),
                    already_configured: false,
                },
                ObservatoryDiscoveredRig {
                    rig: remote_ascom,
                    status: DiscoveredRigStatus::Online,
                    detail: "remote".into(),
                    already_configured: false,
                },
            ],
            nina: ObservatoryNinaDetection {
                executables: Vec::new(),
                profiles: Vec::new(),
                plugin_installed: false,
                running_ports: Vec::new(),
                configured_ports: Vec::new(),
            },
            warnings: Vec::new(),
        };

        let (_, added) = merge_discovered_rigs(&ObservatorySettings::default(), &report, false);
        assert_eq!(added.len(), 1);
        assert_eq!(added[0].id(), "local-ascom");
    }
}
