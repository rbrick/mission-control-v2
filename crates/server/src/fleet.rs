//! The rig nodes this server has paired: pairing, forgetting, and what each one reports.

use std::path::PathBuf;
use std::time::{Duration, SystemTime};

use futures_util::future::join_all;
use mission_control_node::types::ObservatoryRigSummary;
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::config::{config_path, load_server_config, save_server_config, PairedNode, ServerConfig};

#[derive(Debug, Clone, PartialEq, Eq)]
struct ConfigStamp {
    modified: Option<SystemTime>,
    len: u64,
    #[cfg(unix)]
    ino: u64,
}

fn stamp_from_metadata(meta: &std::fs::Metadata) -> ConfigStamp {
    #[cfg(unix)]
    use std::os::unix::fs::MetadataExt;
    ConfigStamp {
        modified: meta.modified().ok(),
        len: meta.len(),
        #[cfg(unix)]
        ino: meta.ino(),
    }
}

const NODE_TIMEOUT: Duration = Duration::from_secs(4);

/// What the app sees of a paired node; the node's own token stays on the server.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeView {
    pub id: String,
    pub url: String,
    pub reachable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub rigs: Vec<ObservatoryRigSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Deserialize)]
struct NodeHealth {
    version: String,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    rigs: Vec<ObservatoryRigSummary>,
}

pub struct Fleet {
    base_dir: PathBuf,
    config: RwLock<ServerConfig>,
    cached_stamp: RwLock<Option<ConfigStamp>>,
    http: reqwest::Client,
}

/// Accepts a node's pairing link (`http://host:3790/#token=…`) or a bare URL plus token.
pub fn parse_node_link(url: &str, token: Option<&str>) -> Result<(String, String), String> {
    let (base, fragment) = url.trim().split_once('#').unwrap_or((url.trim(), ""));
    let link_token = fragment
        .split('&')
        .find_map(|pair| pair.strip_prefix("token="))
        .map(str::to_string);
    let token = token
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .or(link_token)
        .ok_or_else(|| "Paste the node's pairing link, or its URL and token.".to_string())?;
    let parsed = reqwest::Url::parse(base.trim())
        .map_err(|_| "The node URL must start with http:// or https://.".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("The node URL must start with http:// or https://.".into());
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err("The node URL must include a host.".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("The node URL must not contain credentials.".into());
    }
    if parsed.query().is_some() || (parsed.path() != "" && parsed.path() != "/") {
        return Err("The node URL must be an origin without a path or query.".into());
    }
    Ok((parsed.origin().ascii_serialization(), token))
}

impl Fleet {
    pub fn new(base_dir: PathBuf, config: ServerConfig) -> Self {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("fleet http client");
        let stamp = std::fs::metadata(config_path(&base_dir))
            .ok()
            .map(|m| stamp_from_metadata(&m));
        Self {
            base_dir,
            config: RwLock::new(config),
            cached_stamp: RwLock::new(stamp),
            http,
        }
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    async fn refresh_if_changed(&self) {
        let path = config_path(&self.base_dir);
        let Ok(meta) = tokio::fs::metadata(&path).await else {
            return;
        };
        let next_stamp = stamp_from_metadata(&meta);
        let matches = self
            .cached_stamp
            .read()
            .await
            .as_ref()
            .is_some_and(|cached| *cached == next_stamp);
        if matches {
            return;
        }
        if let Ok(fresh) = load_server_config(&self.base_dir).await {
            let latest_stamp = tokio::fs::metadata(&path)
                .await
                .ok()
                .map(|m| stamp_from_metadata(&m))
                .unwrap_or(next_stamp);
            *self.config.write().await = fresh;
            *self.cached_stamp.write().await = Some(latest_stamp);
        }
    }

    pub async fn token(&self) -> String {
        self.refresh_if_changed().await;
        self.config.read().await.token.clone()
    }

    pub async fn node(&self, id: &str) -> Option<PairedNode> {
        self.config.read().await.nodes.iter().find(|n| n.id == id).cloned()
    }

    pub async fn nodes(&self) -> Vec<PairedNode> {
        self.config.read().await.nodes.clone()
    }

    /// The token is optional for /health; sending it tells the node it is paired.
    async fn health(&self, url: &str, token: &str) -> Result<NodeHealth, String> {
        let res = self
            .http
            .get(format!("{url}/health"))
            .bearer_auth(token)
            .timeout(NODE_TIMEOUT)
            .send()
            .await
            .map_err(|e| format!("Could not reach {url}: {e}"))?;
        if !res.status().is_success() {
            return Err(format!("{url} answered HTTP {}.", res.status()));
        }
        res.json()
            .await
            .map_err(|_| format!("{url} is not a Mission Control rig node."))
    }

    async fn view(&self, node: &PairedNode) -> NodeView {
        match self.health(&node.url, &node.token).await {
            Ok(health) => NodeView {
                id: node.id.clone(),
                url: node.url.clone(),
                reachable: true,
                version: Some(health.version),
                rigs: health.rigs,
                error: None,
            },
            Err(error) => NodeView {
                id: node.id.clone(),
                url: node.url.clone(),
                reachable: false,
                version: None,
                rigs: Vec::new(),
                error: Some(error),
            },
        }
    }

    /// Every paired node with its rigs, checked in parallel.
    pub async fn list(&self) -> Vec<NodeView> {
        let nodes = self.nodes().await;
        join_all(nodes.iter().map(|node| self.view(node))).await
    }

    /// Checks the node answers with this token, then remembers it. Re-pairing a known URL keeps its id.
    pub async fn pair(&self, url: &str, token: Option<&str>) -> Result<NodeView, String> {
        let (url, token) = parse_node_link(url, token)?;
        let health = self.health(&url, &token).await?;
        if health.role.as_deref() == Some("server") {
            return Err(format!(
                "{url} is a Mission Control server, not a rig node. Pair the rig PC's node link instead."
            ));
        }
        let res = self
            .http
            .get(format!("{url}/api/observatory/config"))
            .bearer_auth(&token)
            .timeout(NODE_TIMEOUT)
            .send()
            .await
            .map_err(|e| format!("Could not reach {url}: {e}"))?;
        if res.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err("The node rejected that token. Run `mission-control-node pair` on the rig PC for a fresh link.".into());
        }
        if !res.status().is_success() {
            return Err(format!("{url} answered HTTP {}.", res.status()));
        }

        let mut config = self.config.write().await;
        let node = match config.nodes.iter_mut().find(|n| n.url == url) {
            Some(existing) => {
                existing.token = token;
                existing.clone()
            }
            None => {
                let node = PairedNode {
                    id: Uuid::new_v4().simple().to_string()[..8].to_string(),
                    url: url.clone(),
                    token,
                };
                config.nodes.push(node.clone());
                node
            }
        };
        save_server_config(&self.base_dir, &config).await?;
        let new_stamp = tokio::fs::metadata(config_path(&self.base_dir))
            .await
            .ok()
            .map(|m| stamp_from_metadata(&m));
        *self.cached_stamp.write().await = new_stamp;
        drop(config);
        Ok(NodeView {
            id: node.id,
            url: node.url,
            reachable: true,
            version: Some(health.version),
            rigs: health.rigs,
            error: None,
        })
    }

    pub async fn forget(&self, id: &str) -> Result<bool, String> {
        let mut config = self.config.write().await;
        let before = config.nodes.len();
        config.nodes.retain(|n| n.id != id);
        if config.nodes.len() == before {
            return Ok(false);
        }
        save_server_config(&self.base_dir, &config).await?;
        let new_stamp = tokio::fs::metadata(config_path(&self.base_dir))
            .await
            .ok()
            .map(|m| stamp_from_metadata(&m));
        *self.cached_stamp.write().await = new_stamp;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pairing_links_and_bare_urls() {
        assert_eq!(
            parse_node_link("http://rig:3790/#token=abc", None).unwrap(),
            ("http://rig:3790".to_string(), "abc".to_string())
        );
        assert_eq!(
            parse_node_link("http://rig:3790/", Some(" xyz ")).unwrap(),
            ("http://rig:3790".to_string(), "xyz".to_string())
        );
        assert_eq!(
            parse_node_link("http://[::1]:3790/", Some("xyz")).unwrap(),
            ("http://[::1]:3790".to_string(), "xyz".to_string())
        );
        assert!(parse_node_link("http://rig:3790", None).is_err());
        assert!(parse_node_link("rig:3790#token=a", None).is_err());
        assert!(parse_node_link("http://user:pass@rig:3790/#token=a", None).is_err());
        assert!(parse_node_link("http://rig:3790/extra?x=1#token=a", None).is_err());
        assert!(parse_node_link("ftp://rig:3790/#token=a", None).is_err());
    }
}
