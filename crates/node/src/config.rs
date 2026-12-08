use std::path::{Path, PathBuf};

use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tokio::fs;
use uuid::Uuid;

use crate::types::ObservatorySettings;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeServerConfig {
    #[serde(default = "default_version")]
    pub version: u8,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub observatory: ObservatorySettings,
}

fn default_version() -> u8 {
    1
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawNodeServerConfig {
    version: Option<u8>,
    token: Option<String>,
    observatory: Option<serde_json::Value>,
}

pub fn default_node_dir() -> PathBuf {
    if let Ok(raw) = std::env::var("MISSION_CONTROL_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".mission-control")
}

pub fn config_file_path(base_dir: &Path) -> PathBuf {
    base_dir.join("config.json")
}

pub fn generate_node_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub fn is_valid_bearer_token(expected: &str, authorization_or_token: Option<&str>) -> bool {
    if expected.is_empty() {
        return false;
    }
    let Some(raw) = authorization_or_token else {
        return false;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let candidate = trimmed
        .split_once(char::is_whitespace)
        .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("bearer"))
        .map(|(_, rest)| rest.trim())
        .unwrap_or(trimmed);
    if candidate.is_empty() {
        return false;
    }
    let expected_bytes = expected.as_bytes();
    let candidate_bytes = candidate.as_bytes();
    if expected_bytes.len() != candidate_bytes.len() {
        return false;
    }
    expected_bytes.ct_eq(candidate_bytes).into()
}

async fn atomic_write_json(target_path: &Path, config: &NodeServerConfig) -> std::io::Result<()> {
    let dir = target_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(dir).await?;
    let temp_path = dir.join(format!(
        ".config.{}.{}.tmp",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    let mut payload = serde_json::to_string_pretty(config)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    payload.push('\n');

    #[cfg(unix)]
    {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true).mode(0o600);
        let mut file = opts.open(&temp_path).await?;
        use tokio::io::AsyncWriteExt;
        file.write_all(payload.as_bytes()).await?;
        file.flush().await?;
    }

    #[cfg(not(unix))]
    {
        fs::write(&temp_path, payload.as_bytes()).await?;
    }

    fs::rename(&temp_path, target_path).await
}

pub async fn load_node_config(base_dir: &Path) -> Result<NodeServerConfig, String> {
    let file = config_file_path(base_dir);
    match fs::read_to_string(&file).await {
        Ok(raw_text) => {
            let parsed: RawNodeServerConfig =
                serde_json::from_str(&raw_text).map_err(|err| err.to_string())?;
            let token_missing = parsed
                .token
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .is_none();
            let token = parsed
                .token
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .unwrap_or_else(generate_node_token);
            let mut observatory: ObservatorySettings = match parsed.observatory {
                Some(val) => serde_json::from_value(val).map_err(|err| err.to_string())?,
                None => ObservatorySettings::default(),
            };
            observatory.normalize_and_validate()?;
            let config = NodeServerConfig {
                version: 1,
                token,
                observatory,
            };
            if token_missing || parsed.version != Some(1) {
                atomic_write_json(&file, &config)
                    .await
                    .map_err(|err| err.to_string())?;
            }
            Ok(config)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let initial = NodeServerConfig {
                version: 1,
                token: generate_node_token(),
                observatory: ObservatorySettings::default(),
            };
            atomic_write_json(&file, &initial)
                .await
                .map_err(|write_err| write_err.to_string())?;
            Ok(initial)
        }
        Err(err) => Err(err.to_string()),
    }
}

pub async fn save_node_config(
    base_dir: &Path,
    config: NodeServerConfig,
) -> Result<NodeServerConfig, String> {
    let token = {
        let trimmed = config.token.trim();
        if trimmed.is_empty() {
            generate_node_token()
        } else {
            trimmed.to_string()
        }
    };
    let mut observatory = config.observatory;
    observatory.normalize_and_validate()?;
    let normalized = NodeServerConfig {
        version: 1,
        token,
        observatory,
    };
    atomic_write_json(&config_file_path(base_dir), &normalized)
        .await
        .map_err(|err| err.to_string())?;
    Ok(normalized)
}

pub async fn update_node_observatory_settings(
    base_dir: &Path,
    patch: serde_json::Value,
) -> Result<NodeServerConfig, String> {
    let current = load_node_config(base_dir).await?;
    let next_value = match patch {
        serde_json::Value::Object(patch_map) => {
            let mut merged = serde_json::to_value(&current.observatory)
                .map_err(|err| err.to_string())?
                .as_object()
                .cloned()
                .unwrap_or_default();
            for (key, value) in patch_map {
                merged.insert(key, value);
            }
            serde_json::Value::Object(merged)
        }
        other => other,
    };
    let mut observatory: ObservatorySettings =
        serde_json::from_value(next_value).map_err(|err| err.to_string())?;
    observatory.normalize_and_validate()?;
    save_node_config(
        base_dir,
        NodeServerConfig {
            version: 1,
            token: current.token,
            observatory,
        },
    )
    .await
}

pub async fn rotate_node_token(base_dir: &Path) -> Result<NodeServerConfig, String> {
    let current = load_node_config(base_dir).await?;
    save_node_config(
        base_dir,
        NodeServerConfig {
            version: 1,
            token: generate_node_token(),
            observatory: current.observatory,
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn creates_loads_patches_and_rotates_config() {
        let dir = tempfile::tempdir().expect("tempdir");
        let cfg1 = load_node_config(dir.path()).await.expect("initial config");
        assert!(!cfg1.token.is_empty());
        assert_eq!(cfg1.version, 1);

        assert!(is_valid_bearer_token(&cfg1.token, Some(&format!("Bearer {}", cfg1.token))));
        assert!(is_valid_bearer_token(&cfg1.token, Some(&cfg1.token)));
        assert!(!is_valid_bearer_token(&cfg1.token, Some("wrong")));

        let patched = update_node_observatory_settings(
            dir.path(),
            serde_json::json!({ "pierCameraRtspUrl": "rtsp://127.0.0.1:8554/piercam" }),
        )
        .await
        .expect("patch config");
        assert_eq!(patched.token, cfg1.token);
        assert_eq!(
            patched.observatory.pier_camera_rtsp_url,
            "rtsp://127.0.0.1:8554/piercam"
        );

        let rotated = rotate_node_token(dir.path()).await.expect("rotate");
        assert_ne!(rotated.token, cfg1.token);
        assert_eq!(
            rotated.observatory.pier_camera_rtsp_url,
            "rtsp://127.0.0.1:8554/piercam"
        );
    }
}
