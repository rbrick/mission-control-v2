//! Self-update from the latest GitHub Release: the platform binary is downloaded, checked against
//! the release's SHA256SUMS.txt, and swapped in for the running executable.

use std::path::{Path, PathBuf};

use serde::Deserialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

pub const DEFAULT_REPO: &str = "rcw-io/mission-control";

#[derive(Debug, Deserialize)]
struct Release {
    tag_name: String,
    assets: Vec<Asset>,
}

#[derive(Debug, Deserialize)]
struct Asset {
    name: String,
    /// The API url; with `Accept: application/octet-stream` it serves the file, also for private repos.
    url: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum UpdateOutcome {
    UpToDate { version: String },
    Available { current: String, latest: String },
    Updated { from: String, to: String, path: PathBuf },
}

/// The release asset holding this platform's bare executable of `binary`
/// (`mission-control-node` or `mission-control-server`).
pub fn platform_asset(binary: &str) -> Option<String> {
    let suffix = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => "windows-x64.exe",
        ("linux", "x86_64") => "linux-x64",
        ("linux", "aarch64") => "linux-arm64",
        ("macos", "aarch64") => "macos-arm64",
        _ => return None,
    };
    Some(format!("{binary}-{suffix}"))
}

fn parse_version(raw: &str) -> Option<(u64, u64, u64)> {
    let mut parts = raw.trim().trim_start_matches('v').split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.split(['-', '+']).next()?.parse().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer(latest: &str, current: &str) -> bool {
    match (parse_version(latest), parse_version(current)) {
        (Some(l), Some(c)) => l > c,
        _ => false,
    }
}

/// Finds `name`'s hash in a `sha256sum`-style listing (`<hex>  <name>` or `<hex> *<name>`).
pub fn expected_sha256(sums: &str, name: &str) -> Option<String> {
    sums.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let hash = parts.next()?;
        let file = parts.next()?.trim_start_matches('*');
        (file == name || file.ends_with(&format!("/{name}"))).then(|| hash.to_ascii_lowercase())
    })
}

pub fn validate_repo_slug(repo: &str) -> Result<(&str, &str), String> {
    let trimmed = repo.trim();
    let Some((owner, name)) = trimmed.split_once('/') else {
        return Err("Update repository must be formatted as owner/repo.".into());
    };
    if name.contains('/') {
        return Err("Update repository must be formatted as owner/repo.".into());
    }
    let valid_part = |part: &str| {
        !part.is_empty()
            && part.len() <= 100
            && part != "."
            && part != ".."
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    if !valid_part(owner) || !valid_part(name) {
        return Err("Update repository contains invalid characters.".into());
    }
    Ok((owner, name))
}

fn is_allowed_github_download_host(host: &str) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    lower == "api.github.com"
        || lower == "github.com"
        || lower == "objects.githubusercontent.com"
        || lower == "release-assets.githubusercontent.com"
        || lower.ends_with(".githubusercontent.com")
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("mission-control-node/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())
}

fn with_auth(req: reqwest::RequestBuilder, token: Option<&str>) -> reqwest::RequestBuilder {
    match token {
        Some(t) => req.bearer_auth(t),
        None => req,
    }
}

async fn download(
    http: &reqwest::Client,
    asset: &Asset,
    token: Option<&str>,
) -> Result<Vec<u8>, String> {
    let mut url = reqwest::Url::parse(&asset.url)
        .map_err(|e| format!("Invalid download URL for {}: {e}", asset.name))?;
    for _hop in 0..4 {
        if url.scheme() != "https" {
            return Err(format!("Refusing non-HTTPS download URL for {}.", asset.name));
        }
        let Some(host) = url.host_str() else {
            return Err(format!("Download URL for {} has no host.", asset.name));
        };
        if !is_allowed_github_download_host(host) {
            return Err(format!(
                "Refusing asset download from untrusted host '{host}'."
            ));
        }
        let mut req = http
            .get(url.clone())
            .header("accept", "application/octet-stream");
        if host.eq_ignore_ascii_case("api.github.com") {
            req = with_auth(req, token);
        }
        let res = req
            .send()
            .await
            .map_err(|e| format!("Downloading {} failed: {e}", asset.name))?;
        if res.status().is_redirection() {
            let Some(location) = res
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
            else {
                return Err(format!(
                    "Downloading {} failed: redirect missing Location header.",
                    asset.name
                ));
            };
            url = url.join(location).map_err(|e| {
                format!("Downloading {} failed: invalid redirect URL: {e}", asset.name)
            })?;
            continue;
        }
        if !res.status().is_success() {
            return Err(format!(
                "Downloading {} failed: HTTP {}",
                asset.name,
                res.status()
            ));
        }
        return res
            .bytes()
            .await
            .map(|b| b.to_vec())
            .map_err(|e| format!("Downloading {} failed: {e}", asset.name));
    }
    Err(format!("Too many redirects while downloading {}.", asset.name))
}

/// Puts `bytes` in place of the executable at `target`. Windows can rename a running exe but not
/// overwrite it, so the old one moves aside to `.old` first.
pub async fn replace_executable(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let staged = target.with_extension("new");
    tokio::fs::write(&staged, bytes)
        .await
        .map_err(|e| format!("Could not write {}: {e}", staged.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tokio::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))
            .await
            .map_err(|e| e.to_string())?;
    }
    #[cfg(windows)]
    {
        let old = target.with_extension("old");
        let _ = tokio::fs::remove_file(&old).await;
        tokio::fs::rename(target, &old)
            .await
            .map_err(|e| format!("Could not move the current executable aside: {e}"))?;
    }
    tokio::fs::rename(&staged, target)
        .await
        .map_err(|e| format!("Could not install the new executable: {e}"))
}

pub async fn run_update(
    binary: &str,
    repo: &str,
    token: Option<&str>,
    check_only: bool,
) -> Result<UpdateOutcome, String> {
    let (owner, repo_name) = validate_repo_slug(repo)?;
    let current = env!("CARGO_PKG_VERSION").to_string();
    let asset_name = platform_asset(binary)
        .ok_or_else(|| "No prebuilt release for this platform; build from source.".to_string())?;
    let asset_name = asset_name.as_str();
    let http = client()?;
    let res = with_auth(
        http.get(format!("https://api.github.com/repos/{owner}/{repo_name}/releases/latest")),
        token,
    )
    .header("accept", "application/vnd.github+json")
    .send()
    .await
    .map_err(|e| format!("Could not reach GitHub: {e}"))?;
    if res.status() == reqwest::StatusCode::NOT_FOUND && token.is_none() {
        return Err(format!(
            "No release found for {repo}. If the repository is private, set GH_TOKEN or pass --token."
        ));
    }
    if !res.status().is_success() {
        return Err(format!("GitHub returned HTTP {} for the latest release.", res.status()));
    }
    let release: Release = res.json().await.map_err(|e| e.to_string())?;
    let latest = release.tag_name.trim_start_matches('v').to_string();
    if !is_newer(&latest, &current) {
        return Ok(UpdateOutcome::UpToDate { version: current });
    }
    if check_only {
        return Ok(UpdateOutcome::Available { current, latest });
    }

    let find = |name: &str| release.assets.iter().find(|a| a.name == name);
    let binary = find(asset_name)
        .ok_or_else(|| format!("Release {} has no {asset_name}.", release.tag_name))?;
    let sums = find("SHA256SUMS.txt")
        .ok_or_else(|| format!("Release {} has no SHA256SUMS.txt.", release.tag_name))?;
    let sums_text = String::from_utf8(download(&http, sums, token).await?)
        .map_err(|_| "SHA256SUMS.txt is not text.".to_string())?;
    let expected = expected_sha256(&sums_text, asset_name)
        .ok_or_else(|| format!("SHA256SUMS.txt does not list {asset_name}."))?
        .to_ascii_lowercase();
    let bytes = download(&http, binary, token).await?;
    let actual = format!("{:x}", Sha256::digest(&bytes));
    let digest_ok = expected.len() == 64
        && actual.len() == expected.len()
        && bool::from(actual.as_bytes().ct_eq(expected.as_bytes()));
    if !digest_ok {
        return Err(format!(
            "Checksum mismatch for {asset_name}: expected {expected}, got {actual}. Nothing was changed."
        ));
    }

    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    replace_executable(&exe, &bytes).await?;
    Ok(UpdateOutcome::Updated {
        from: current,
        to: latest,
        path: exe,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions_numerically() {
        assert!(is_newer("v0.1.10", "0.1.9"));
        assert!(is_newer("1.0.0", "0.9.9"));
        assert!(!is_newer("0.1.2", "0.1.2"));
        assert!(!is_newer("0.1.1", "0.1.2"));
        assert!(!is_newer("nightly", "0.1.2"));
    }

    #[test]
    fn reads_checksums_in_both_sha256sum_formats() {
        let sums = "AAAA  mission-control-node-linux-x64\nbbbb *dist/mission-control-node-windows-x64.exe\n";
        assert_eq!(
            expected_sha256(sums, "mission-control-node-linux-x64").as_deref(),
            Some("aaaa")
        );
        assert_eq!(
            expected_sha256(sums, "mission-control-node-windows-x64.exe").as_deref(),
            Some("bbbb")
        );
        assert_eq!(expected_sha256(sums, "missing"), None);
    }

    #[tokio::test]
    async fn swaps_the_executable_in_place() {
        let dir = std::env::temp_dir().join(format!("mc-update-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let exe = dir.join("mission-control-node.exe");
        tokio::fs::write(&exe, b"old").await.unwrap();
        replace_executable(&exe, b"new").await.unwrap();
        assert_eq!(tokio::fs::read(&exe).await.unwrap(), b"new");
        assert!(!exe.with_extension("new").exists());
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[test]
    fn validates_repo_slugs_and_download_hosts() {
        assert_eq!(validate_repo_slug("rcw-io/mission-control").unwrap(), ("rcw-io", "mission-control"));
        assert!(validate_repo_slug("bad").is_err());
        assert!(validate_repo_slug("owner/repo/extra").is_err());
        assert!(validate_repo_slug("../evil").is_err());
        assert!(validate_repo_slug("owner/repo?x=1").is_err());

        assert!(is_allowed_github_download_host("api.github.com"));
        assert!(is_allowed_github_download_host("objects.githubusercontent.com"));
        assert!(!is_allowed_github_download_host("evil.example.com"));
    }
}
