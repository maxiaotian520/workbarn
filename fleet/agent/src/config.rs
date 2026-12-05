//! Agent configuration, written into the installer at package time and read at
//! startup. Holds only what the agent needs to find and authenticate the host;
//! never any model keys or employee credentials.

use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    /// Candidate host addresses (`host:port`), tried in order.
    pub hosts: Vec<String>,
    /// SHA-256 of the host's TLS certificate (lowercase hex) that the agent pins.
    pub pinned_fingerprint: String,
    /// The host's Ed25519 signing public key (hex) used to verify approvals.
    /// Empty on older configs (connectivity still works; approvals won't).
    #[serde(default)]
    pub host_pubkey: String,
    /// One-time enrollment code, used only until the host assigns a device id.
    #[serde(default)]
    pub enrollment_code: String,
    /// Assigned at enrollment; empty on first run.
    #[serde(default)]
    pub device_id: String,
    /// Optional Tailscale pre-authorized, reusable, tagged auth key. When present,
    /// the installer silently installs Tailscale and joins the operator's tailnet
    /// as a plain node (no exit node, no subnet routes), so the host can still
    /// reach this endpoint when both are off the company LAN. Empty = skip
    /// Tailscale entirely (LAN-only, unchanged behavior).
    #[serde(default)]
    pub tailscale_authkey: String,
    /// Where the agent keeps its data (ledger, backups). On endpoints this is
    /// under C:\ProgramData\Workbarn Fleet Agent.
    pub data_dir: String,
    /// The agent's own install tree, which is off-limits to remote changes.
    pub install_dir: String,
    #[serde(default = "default_heartbeat")]
    pub heartbeat_secs: u64,
}

fn default_heartbeat() -> u64 {
    30
}

/// Marker that separates the stock exe bytes from an appended config payload,
/// so the host can produce a single self-configured fleet-agent.exe. Appending
/// bytes after a PE image does not affect execution.
pub const EMBED_MARKER: &[u8] = b"__FLEET_CFG_v1__";

impl Config {
    pub fn load_from(path: &Path) -> io::Result<Self> {
        let bytes = std::fs::read(path)?;
        serde_json::from_slice(&bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
    }

    /// Resolve config in priority order: a `fleet-config.json` next to the exe,
    /// then config embedded in the exe itself (single-file installer), then the
    /// ProgramData location. Returns the source for logging.
    pub fn load_effective(exe_dir: &Path) -> io::Result<(Self, &'static str)> {
        let beside = exe_dir.join("fleet-config.json");
        if beside.exists() {
            return Self::load_from(&beside).map(|c| (c, "beside-exe"));
        }
        if let Some(c) = Self::from_embedded() {
            return Ok((c, "embedded"));
        }
        Self::load_from(Path::new(r"C:\ProgramData\Workbarn Fleet Agent\fleet-config.json")).map(|c| (c, "programdata"))
    }

    /// Read config appended to this executable after `EMBED_MARKER`.
    fn from_embedded() -> Option<Self> {
        let exe = std::env::current_exe().ok()?;
        let data = std::fs::read(exe).ok()?;
        let pos = data.windows(EMBED_MARKER.len()).rposition(|w| w == EMBED_MARKER)?;
        let json = &data[pos + EMBED_MARKER.len()..];
        serde_json::from_slice(json).ok()
    }

    pub fn save_to(&self, path: &Path) -> io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, serde_json::to_vec_pretty(self)?)
    }

    pub fn ledger_path(&self) -> PathBuf {
        Path::new(&self.data_dir).join("ledger.json")
    }
    pub fn backup_dir(&self) -> PathBuf {
        Path::new(&self.data_dir).join("backups")
    }
    pub fn browser_dir(&self) -> PathBuf {
        Path::new(&self.data_dir).join("browser-profiles")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_defaults_heartbeat() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("config.json");
        // Write a config missing heartbeat_secs; it should default to 30.
        std::fs::write(
            &path,
            br#"{"hosts":["office-host:47800"],"pinned_fingerprint":"ab","data_dir":"C:\\PD","install_dir":"C:\\PF"}"#,
        )
        .unwrap();
        let c = Config::load_from(&path).unwrap();
        assert_eq!(c.heartbeat_secs, 30);
        assert_eq!(c.hosts, vec!["office-host:47800".to_string()]);

        let c2 = Config {
            device_id: "dev_9".into(),
            ..c.clone()
        };
        c2.save_to(&path).unwrap();
        let back = Config::load_from(&path).unwrap();
        assert_eq!(back.device_id, "dev_9");
        assert!(back.ledger_path().ends_with("ledger.json"));
    }
}
