//! The safety net behind "every step is reversible" (rules.md §6).
//!
//! Before the agent overwrites a file it copies the original here; instead of
//! deleting a file it moves it here (quarantine). Undo restores from here.
//! Retention: entries expire after `max_age_secs` (default 30 days) and the
//! store is capped at `max_bytes` (default 5 GB), evicting oldest first.
//!
//! Each op gets one entry directory `<root>/<op_id>/` containing the saved
//! payload plus a `manifest.json` describing how to restore it.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub const DEFAULT_MAX_AGE_SECS: u64 = 30 * 24 * 60 * 60;
pub const DEFAULT_MAX_BYTES: u64 = 5 * 1024 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    /// Original content saved before an overwrite; restore = copy back.
    Backup,
    /// File moved out of the way instead of deleted; restore = move back.
    Quarantine,
    /// The agent created this path; restore = remove it again.
    Created,
    /// The agent moved a file; restore = move it back from `moved_to`.
    Moved,
    /// A `cmd.run` system change; undo = run the stored undo command. Not
    /// restored by `restore()` (the executor runs the command), but its
    /// manifest + any saved payload (e.g. a reg export) live in the entry dir.
    Command,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Manifest {
    pub op_id: String,
    pub kind: EntryKind,
    /// Original absolute path on the endpoint.
    pub original_path: String,
    /// File name of the saved payload inside the entry dir (empty for
    /// Created/Moved, which store no payload).
    #[serde(default)]
    pub payload: String,
    pub bytes: u64,
    pub created_secs: u64,
    /// For Moved: where the file now lives.
    #[serde(default)]
    pub moved_to: Option<String>,
    /// For Command: the shell command that reverses the change.
    #[serde(default)]
    pub undo_command: Option<String>,
}

pub struct BackupStore {
    root: PathBuf,
    pub max_age_secs: u64,
    pub max_bytes: u64,
}

impl BackupStore {
    pub fn new(root: impl Into<PathBuf>) -> io::Result<Self> {
        let root = root.into();
        fs::create_dir_all(&root)?;
        Ok(Self { root, max_age_secs: DEFAULT_MAX_AGE_SECS, max_bytes: DEFAULT_MAX_BYTES })
    }

    fn entry_dir(&self, op_id: &str) -> PathBuf {
        self.root.join(op_id)
    }

    /// Copy the original file aside before an overwrite. No-op-safe if the file
    /// does not exist yet (returns None: nothing to restore).
    pub fn backup_before_write(&self, op_id: &str, path: &Path, now_secs: u64) -> io::Result<Option<Manifest>> {
        if !path.exists() {
            return Ok(None);
        }
        self.store(op_id, path, EntryKind::Backup, /*move_file=*/ false, now_secs).map(Some)
    }

    /// Move the file into quarantine instead of deleting it.
    pub fn quarantine(&self, op_id: &str, path: &Path, now_secs: u64) -> io::Result<Manifest> {
        self.store(op_id, path, EntryKind::Quarantine, /*move_file=*/ true, now_secs)
    }

    fn store(&self, op_id: &str, path: &Path, kind: EntryKind, move_file: bool, now_secs: u64) -> io::Result<Manifest> {
        let dir = self.entry_dir(op_id);
        fs::create_dir_all(&dir)?;
        let payload_name = path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "payload".into());
        let dest = dir.join(&payload_name);
        let bytes = fs::metadata(path)?.len();
        if move_file {
            // rename is atomic within a volume; fall back to copy+remove across volumes.
            if fs::rename(path, &dest).is_err() {
                fs::copy(path, &dest)?;
                fs::remove_file(path)?;
            }
        } else {
            fs::copy(path, &dest)?;
        }
        let manifest = Manifest {
            op_id: op_id.to_string(),
            kind,
            original_path: path.to_string_lossy().into_owned(),
            payload: payload_name,
            bytes,
            created_secs: now_secs,
            moved_to: None,
            undo_command: None,
        };
        self.write_manifest(&dir, &manifest)?;
        Ok(manifest)
    }

    fn write_manifest(&self, dir: &Path, m: &Manifest) -> io::Result<()> {
        fs::write(dir.join("manifest.json"), serde_json::to_vec_pretty(m)?)
    }

    /// Record that the agent created `path`, so undo can remove it.
    pub fn record_creation(&self, op_id: &str, path: &Path, now_secs: u64) -> io::Result<Manifest> {
        let dir = self.entry_dir(op_id);
        fs::create_dir_all(&dir)?;
        let m = Manifest {
            op_id: op_id.to_string(),
            kind: EntryKind::Created,
            original_path: path.to_string_lossy().into_owned(),
            payload: String::new(),
            bytes: 0,
            created_secs: now_secs,
            moved_to: None,
            undo_command: None,
        };
        self.write_manifest(&dir, &m)?;
        Ok(m)
    }

    /// Record that the agent moved `from` to `to`, so undo can move it back.
    pub fn record_move(&self, op_id: &str, from: &Path, to: &Path, now_secs: u64) -> io::Result<Manifest> {
        let dir = self.entry_dir(op_id);
        fs::create_dir_all(&dir)?;
        let m = Manifest {
            op_id: op_id.to_string(),
            kind: EntryKind::Moved,
            original_path: from.to_string_lossy().into_owned(),
            payload: String::new(),
            bytes: 0,
            created_secs: now_secs,
            moved_to: Some(to.to_string_lossy().into_owned()),
            undo_command: None,
        };
        self.write_manifest(&dir, &m)?;
        Ok(m)
    }

    /// Create (and return) the entry directory for a `cmd.run` op, so its
    /// backup command can save state into it (e.g. `reg export ... %BACKUP%`).
    pub fn command_entry_dir(&self, op_id: &str) -> io::Result<std::path::PathBuf> {
        let dir = self.entry_dir(op_id);
        fs::create_dir_all(&dir)?;
        Ok(dir)
    }

    /// Record the undo command for a `cmd.run` op.
    pub fn record_command(&self, op_id: &str, undo_command: Option<String>, now_secs: u64) -> io::Result<Manifest> {
        let dir = self.command_entry_dir(op_id)?;
        let m = Manifest {
            op_id: op_id.to_string(),
            kind: EntryKind::Command,
            original_path: String::new(),
            payload: String::new(),
            bytes: 0,
            created_secs: now_secs,
            moved_to: None,
            undo_command,
        };
        self.write_manifest(&dir, &m)?;
        Ok(m)
    }

    pub fn load_manifest(&self, op_id: &str) -> io::Result<Manifest> {
        let data = fs::read(self.entry_dir(op_id).join("manifest.json"))?;
        serde_json::from_slice(&data).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
    }

    /// Restore a saved entry to its original path. For a backup this copies the
    /// original content back (overwriting); for quarantine it moves the file
    /// back. Returns the original path restored to.
    pub fn restore(&self, op_id: &str) -> io::Result<String> {
        let m = self.load_manifest(op_id)?;
        let src = self.entry_dir(op_id).join(&m.payload);
        let dest = PathBuf::from(&m.original_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        match m.kind {
            EntryKind::Backup => {
                fs::copy(&src, &dest)?;
            }
            EntryKind::Quarantine => {
                if fs::rename(&src, &dest).is_err() {
                    fs::copy(&src, &dest)?;
                    fs::remove_file(&src)?;
                }
            }
            EntryKind::Created => {
                // Undo of a creation: remove the file the agent made.
                if dest.exists() {
                    fs::remove_file(&dest)?;
                }
            }
            EntryKind::Moved => {
                // Undo of a move: bring it back from where we moved it to.
                if let Some(to) = &m.moved_to {
                    let to = PathBuf::from(to);
                    if fs::rename(&to, &dest).is_err() {
                        fs::copy(&to, &dest)?;
                        fs::remove_file(&to)?;
                    }
                }
            }
            EntryKind::Command => {
                // Command undo is executed by the executor (it runs a shell
                // command), not restored here.
                return Err(io::Error::other("command entries are undone by the executor"));
            }
        }
        Ok(m.original_path)
    }

    /// Permanently drop one entry (e.g. after a confirmed, non-undoable op or
    /// after its retention window).
    pub fn drop_entry(&self, op_id: &str) -> io::Result<()> {
        let dir = self.entry_dir(op_id);
        if dir.exists() {
            fs::remove_dir_all(dir)?;
        }
        Ok(())
    }

    fn entries(&self) -> io::Result<Vec<Manifest>> {
        let mut out = Vec::new();
        if !self.root.exists() {
            return Ok(out);
        }
        for e in fs::read_dir(&self.root)? {
            let e = e?;
            if e.file_type()?.is_dir() {
                if let Ok(m) = self.load_manifest(&e.file_name().to_string_lossy()) {
                    out.push(m);
                }
            }
        }
        Ok(out)
    }

    /// Enforce age and size caps. Expired entries go first; then, if still over
    /// the size cap, the oldest remaining entries are evicted. Returns how many
    /// entries were removed.
    pub fn enforce_retention(&self, now_secs: u64) -> io::Result<usize> {
        let mut entries = self.entries()?;
        let mut removed = 0;

        // 1. Age.
        for m in &entries {
            if now_secs.saturating_sub(m.created_secs) > self.max_age_secs {
                self.drop_entry(&m.op_id)?;
                removed += 1;
            }
        }
        entries.retain(|m| now_secs.saturating_sub(m.created_secs) <= self.max_age_secs);

        // 2. Size: evict oldest until under cap.
        entries.sort_by_key(|m| m.created_secs);
        let mut total: u64 = entries.iter().map(|m| m.bytes).sum();
        for m in &entries {
            if total <= self.max_bytes {
                break;
            }
            self.drop_entry(&m.op_id)?;
            total = total.saturating_sub(m.bytes);
            removed += 1;
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_file(path: &Path, content: &[u8]) {
        if let Some(p) = path.parent() {
            fs::create_dir_all(p).unwrap();
        }
        let mut f = fs::File::create(path).unwrap();
        f.write_all(content).unwrap();
    }

    #[test]
    fn backup_then_restore_recovers_original() {
        let tmp = tempfile::tempdir().unwrap();
        let store = BackupStore::new(tmp.path().join("backups")).unwrap();
        let target = tmp.path().join("work").join("a.txt");
        write_file(&target, b"original");

        store.backup_before_write("op_1", &target, 1000).unwrap().unwrap();
        // Simulate the agent overwriting the file.
        write_file(&target, b"MODIFIED");
        assert_eq!(fs::read(&target).unwrap(), b"MODIFIED");

        store.restore("op_1").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"original");
    }

    #[test]
    fn backup_of_missing_file_is_none() {
        let tmp = tempfile::tempdir().unwrap();
        let store = BackupStore::new(tmp.path().join("backups")).unwrap();
        let target = tmp.path().join("nope.txt");
        assert!(store.backup_before_write("op_x", &target, 1000).unwrap().is_none());
    }

    #[test]
    fn quarantine_removes_then_restore_brings_back() {
        let tmp = tempfile::tempdir().unwrap();
        let store = BackupStore::new(tmp.path().join("backups")).unwrap();
        let target = tmp.path().join("doc.txt");
        write_file(&target, b"keep me");

        store.quarantine("op_del", &target, 1000).unwrap();
        assert!(!target.exists(), "delete should move file out of the way");

        store.restore("op_del").unwrap();
        assert!(target.exists());
        assert_eq!(fs::read(&target).unwrap(), b"keep me");
    }

    #[test]
    fn retention_drops_expired_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let mut store = BackupStore::new(tmp.path().join("backups")).unwrap();
        store.max_age_secs = 100;
        let target = tmp.path().join("old.txt");
        write_file(&target, b"x");
        store.backup_before_write("old_op", &target, 0).unwrap();

        let removed = store.enforce_retention(1000).unwrap(); // 1000 > 100 age
        assert_eq!(removed, 1);
        assert!(store.load_manifest("old_op").is_err());
    }

    #[test]
    fn retention_caps_total_size_oldest_first() {
        let tmp = tempfile::tempdir().unwrap();
        let mut store = BackupStore::new(tmp.path().join("backups")).unwrap();
        store.max_bytes = 10; // tiny cap

        let a = tmp.path().join("a.bin");
        write_file(&a, &[0u8; 8]);
        store.backup_before_write("op_old", &a, 100).unwrap();

        let b = tmp.path().join("b.bin");
        write_file(&b, &[0u8; 8]);
        store.backup_before_write("op_new", &b, 200).unwrap();

        // 16 bytes total > 10 cap: oldest (op_old) evicted, newest kept.
        let removed = store.enforce_retention(300).unwrap();
        assert_eq!(removed, 1);
        assert!(store.load_manifest("op_old").is_err());
        assert!(store.load_manifest("op_new").is_ok());
    }
}
