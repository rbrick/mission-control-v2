//! The server's own settings: the token clients pair with, and the rig nodes it has paired.

use std::path::{Path, PathBuf};

use mission_control_node::config::generate_node_token;
use serde::{Deserialize, Serialize};
use tokio::fs;
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

/// A rig node this server controls. Its token never leaves the server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairedNode {
    pub id: String,
    pub url: String,
    pub token: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub nodes: Vec<PairedNode>,
}

pub fn default_server_dir() -> PathBuf {
    if let Ok(raw) = std::env::var("MISSION_CONTROL_SERVER_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".mission-control-server")
}

pub fn config_path(base_dir: &Path) -> PathBuf {
    base_dir.join("server.json")
}

/// Loads the config, creating it (with a fresh client token) on first run.
pub async fn load_server_config(base_dir: &Path) -> Result<ServerConfig, String> {
    let path = config_path(base_dir);
    let mut config = match fs::read_to_string(&path).await {
        Ok(text) => serde_json::from_str::<ServerConfig>(&text)
            .map_err(|e| format!("{} is not valid: {e}", path.display()))?,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => ServerConfig::default(),
        Err(err) => return Err(format!("Could not read {}: {err}", path.display())),
    };
    if config.token.trim().is_empty() {
        config.token = generate_node_token();
        save_server_config(base_dir, &config).await?;
    }
    Ok(config)
}

pub async fn save_server_config(base_dir: &Path, config: &ServerConfig) -> Result<(), String> {
    fs::create_dir_all(base_dir)
        .await
        .map_err(|e| format!("Could not create {}: {e}", base_dir.display()))?;
    let path = config_path(base_dir);
    let staged = base_dir.join(format!(".server.{}.{}.tmp", std::process::id(), Uuid::new_v4().simple()));
    let mut text = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    text.push('\n');
    let write_res: std::io::Result<()> = async {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let mut file = opts.open(&staged).await?;
        file.write_all(text.as_bytes()).await?;
        file.flush().await
    }
    .await;
    write_res.map_err(|e| format!("Could not write {}: {e}", staged.display()))?;
    fs::rename(&staged, &path)
        .await
        .map_err(|e| format!("Could not save {}: {e}", path.display()))
}

pub async fn rotate_server_token(base_dir: &Path) -> Result<ServerConfig, String> {
    let mut config = load_server_config(base_dir).await?;
    config.token = generate_node_token();
    save_server_config(base_dir, &config).await?;
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn creates_a_token_once_and_keeps_nodes() {
        let dir = tempfile::tempdir().unwrap();
        let first = load_server_config(dir.path()).await.unwrap();
        assert!(!first.token.is_empty());
        let mut config = first.clone();
        config.nodes.push(PairedNode {
            id: "a1".into(),
            url: "http://rig:3790".into(),
            token: "t".into(),
        });
        save_server_config(dir.path(), &config).await.unwrap();
        let again = load_server_config(dir.path()).await.unwrap();
        assert_eq!(again, config);
        let rotated = rotate_server_token(dir.path()).await.unwrap();
        assert_ne!(rotated.token, first.token);
        assert_eq!(rotated.nodes, config.nodes);
    }
}
