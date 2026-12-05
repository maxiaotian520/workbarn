//! Tracks what the agent itself created (so it may modify/delete those without
//! asking) and which approval nonces have been spent (so a token can't be
//! replayed). Mirrors protocol/rules.md §3 and messages.md §5.
//!
//! The in-memory core is storage-agnostic; `save_to`/`load_from` persist it to
//! the agent's data dir as JSON so a restart does not forget which files the
//! agent owns or which approval nonces have already been spent.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::Path;

#[derive(Default, Serialize, Deserialize)]
pub struct Ledger {
    /// normalized path -> fingerprint the agent last wrote.
    created: HashMap<String, String>,
    /// paths known to have been changed outside the agent (fingerprint stale).
    externally_changed: HashSet<String>,
    spent_nonces: HashSet<String>,
}

fn norm(p: &str) -> String {
    p.replace('/', "\\").to_lowercase()
}

impl Ledger {
    pub fn in_memory() -> Self {
        Ledger::default()
    }

    /// Record a file the agent just created or wrote, with its content
    /// fingerprint (e.g. sha256 hex).
    pub fn record_created(&mut self, path: &str, fingerprint: &str) {
        let k = norm(path);
        self.created.insert(k.clone(), fingerprint.to_string());
        self.externally_changed.remove(&k);
    }

    /// Mark that a tracked file no longer matches its recorded fingerprint,
    /// i.e. someone else touched it. It then counts as user data again.
    pub fn note_external_change(&mut self, path: &str) {
        self.externally_changed.insert(norm(path));
    }

    /// True only if the agent created this file and it has not been changed by
    /// anyone else since. Such files may be modified/deleted without approval.
    pub fn is_agent_owned_unchanged(&self, path: &str) -> bool {
        let k = norm(path);
        self.created.contains_key(&k) && !self.externally_changed.contains(&k)
    }

    /// Verify the current on-disk fingerprint against what we recorded; if it
    /// differs, flag it as externally changed. Returns whether it still matches.
    pub fn verify_fingerprint(&mut self, path: &str, current_fingerprint: &str) -> bool {
        let k = norm(path);
        match self.created.get(&k) {
            Some(recorded) if recorded == current_fingerprint => true,
            Some(_) => {
                self.externally_changed.insert(k);
                false
            }
            None => false,
        }
    }

    pub fn forget(&mut self, path: &str) {
        let k = norm(path);
        self.created.remove(&k);
        self.externally_changed.remove(&k);
    }

    pub fn is_nonce_spent(&self, nonce: &str) -> bool {
        self.spent_nonces.contains(nonce)
    }

    pub fn mark_nonce_spent(&mut self, nonce: &str) {
        self.spent_nonces.insert(nonce.to_string());
    }

    /// Write the ledger to disk atomically (temp file + rename) so a crash
    /// mid-write cannot corrupt it.
    pub fn save_to(&self, path: &Path) -> io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self)?)?;
        std::fs::rename(&tmp, path)
    }

    /// Load from disk; a missing file yields an empty ledger (first run).
    pub fn load_from(path: &Path) -> io::Result<Self> {
        match std::fs::read(path) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Ledger::default()),
            Err(e) => Err(e),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn created_file_is_owned() {
        let mut l = Ledger::in_memory();
        l.record_created(r"C:\Temp\A.txt", "f1");
        assert!(l.is_agent_owned_unchanged(r"c:\temp\a.txt")); // case-insensitive
    }

    #[test]
    fn external_change_revokes_ownership() {
        let mut l = Ledger::in_memory();
        l.record_created(r"C:\Temp\A.txt", "f1");
        assert!(!l.verify_fingerprint(r"C:\Temp\A.txt", "DIFFERENT"));
        assert!(!l.is_agent_owned_unchanged(r"C:\Temp\A.txt"));
    }

    #[test]
    fn rewriting_reclaims_ownership() {
        let mut l = Ledger::in_memory();
        l.record_created(r"C:\Temp\A.txt", "f1");
        l.note_external_change(r"C:\Temp\A.txt");
        assert!(!l.is_agent_owned_unchanged(r"C:\Temp\A.txt"));
        l.record_created(r"C:\Temp\A.txt", "f2"); // agent writes again
        assert!(l.is_agent_owned_unchanged(r"C:\Temp\A.txt"));
    }

    #[test]
    fn nonce_spend_is_tracked() {
        let mut l = Ledger::in_memory();
        assert!(!l.is_nonce_spent("n1"));
        l.mark_nonce_spent("n1");
        assert!(l.is_nonce_spent("n1"));
    }

    #[test]
    fn survives_save_and_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("state").join("ledger.json");
        let mut l = Ledger::in_memory();
        l.record_created(r"C:\Temp\A.txt", "f1");
        l.mark_nonce_spent("n1");
        l.save_to(&path).unwrap();

        let reloaded = Ledger::load_from(&path).unwrap();
        assert!(reloaded.is_agent_owned_unchanged(r"C:\Temp\A.txt"));
        assert!(reloaded.is_nonce_spent("n1"), "spent nonces must survive restart");
    }

    #[test]
    fn missing_file_is_empty_ledger() {
        let tmp = tempfile::tempdir().unwrap();
        let l = Ledger::load_from(&tmp.path().join("nope.json")).unwrap();
        assert!(!l.is_nonce_spent("n1"));
    }
}
