//! v0.6 file transfer (rules.md §17, messages.md §9.4).
//!
//! Push: the host streams `file.chunk` envelopes into the agent's own staging
//! folder (harmless: nothing outside the agent's data changes), then sends the
//! `file_push` op, whose signed params carry the SHA-256 and size. Only a
//! staged file that matches both is placed at the target.
//! Pull: `file_pull` returns one base64 chunk of a file per op.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

pub const CHUNK_MAX_RAW: usize = 1024 * 1024 + 1024;
pub const STAGING_KEEP_SECS: u64 = 24 * 3600;

pub fn valid_transfer_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

pub struct Staging {
    pub dir: PathBuf,
}

impl Staging {
    fn part(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.part"))
    }
    fn broken(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.broken"))
    }

    /// Append one `file.chunk`. Errors are remembered (the later `file_push`
    /// reports them) rather than answered: chunks have no reply.
    pub fn chunk(&self, body: &Value, max_total: u64) -> Result<(), String> {
        use base64::Engine;
        let id = body.get("transferId").and_then(|v| v.as_str()).unwrap_or("");
        if !valid_transfer_id(id) {
            return Err("bad transferId".into());
        }
        let r = (|| {
            let offset = body.get("offset").and_then(|v| v.as_u64()).ok_or("chunk without offset")?;
            let data = body.get("data").and_then(|v| v.as_str()).unwrap_or("");
            let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|e| format!("chunk is not base64: {e}"))?;
            if bytes.len() > CHUNK_MAX_RAW {
                return Err("chunk too large".to_string());
            }
            std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
            let part = self.part(id);
            if offset == 0 {
                let _ = std::fs::remove_file(self.broken(id));
                std::fs::write(&part, &bytes).map_err(|e| e.to_string())?;
                return Ok(());
            }
            let have = std::fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
            if have != offset {
                return Err(format!("chunk at {offset} but {have} bytes staged"));
            }
            if have + bytes.len() as u64 > max_total {
                return Err("transfer larger than the limit".into());
            }
            let mut f = std::fs::OpenOptions::new().append(true).open(&part).map_err(|e| e.to_string())?;
            f.write_all(&bytes).map_err(|e| e.to_string())
        })();
        if let Err(e) = &r {
            let _ = std::fs::write(self.broken(id), e.as_bytes());
            let _ = std::fs::remove_file(self.part(id));
        }
        r
    }

    /// The staged file for a `file_push`, checked against the signed size and
    /// SHA-256. Returns its path.
    pub fn take_verified(&self, id: &str, size: u64, sha256_hex: &str) -> Result<PathBuf, String> {
        if !valid_transfer_id(id) {
            return Err("bad transferId".into());
        }
        if let Ok(why) = std::fs::read_to_string(self.broken(id)) {
            return Err(format!("the upload broke: {why}"));
        }
        let part = self.part(id);
        let have = std::fs::metadata(&part).map(|m| m.len()).map_err(|_| "nothing was uploaded for this transfer".to_string())?;
        if have != size {
            return Err(format!("uploaded {have} bytes, expected {size}"));
        }
        let digest = sha256_file(&part)?;
        if !digest.eq_ignore_ascii_case(sha256_hex) {
            return Err("the uploaded file does not match its SHA-256".into());
        }
        Ok(part)
    }

    /// Delete staging older than a day.
    pub fn prune(&self) {
        if let Ok(rd) = std::fs::read_dir(&self.dir) {
            for e in rd.flatten() {
                let old = e.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).is_some_and(|d| d.as_secs() > STAGING_KEEP_SECS);
                if old {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
    }
}

pub fn sha256_file(p: &Path) -> Result<String, String> {
    let mut f = std::fs::File::open(p).map_err(|e| e.to_string())?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

/// Move a verified staged file into place (copy across volumes).
pub fn place(staged: &Path, target: &Path) -> Result<u64, String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if target.exists() {
        std::fs::remove_file(target).map_err(|e| format!("cannot replace {}: {e}", target.display()))?;
    }
    if std::fs::rename(staged, target).is_err() {
        std::fs::copy(staged, target).map_err(|e| format!("cannot write {}: {e}", target.display()))?;
        let _ = std::fs::remove_file(staged);
    }
    std::fs::metadata(target).map(|m| m.len()).map_err(|e| e.to_string())
}

/// `file_pull`: one chunk as base64.
pub fn pull(path: &str, offset: u64, length: u64, max: u64) -> Result<Value, String> {
    use base64::Engine;
    let p = Path::new(path);
    let meta = std::fs::metadata(p).map_err(|e| format!("cannot read {path}: {e}"))?;
    if meta.is_dir() {
        return Err(format!("{path} is a folder; use fs_list"));
    }
    let size = meta.len();
    let start = offset.min(size);
    let len = length.clamp(1, max).min(size - start);
    let mut buf = vec![0u8; len as usize];
    let mut f = std::fs::File::open(p).map_err(|e| format!("cannot open {path}: {e}"))?;
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    f.read_exact(&mut buf).map_err(|e| e.to_string())?;
    Ok(json!({
        "size": size, "offset": start, "length": len, "eof": start + len >= size,
        "data": base64::engine::general_purpose::STANDARD.encode(&buf),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    fn b64(b: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(b)
    }

    #[test]
    fn chunks_assemble_and_verify() {
        let tmp = tempfile::tempdir().unwrap();
        let s = Staging { dir: tmp.path().join("staging") };
        s.chunk(&json!({ "transferId": "t1", "offset": 0, "data": b64(b"hello ") }), 1 << 30).unwrap();
        s.chunk(&json!({ "transferId": "t1", "offset": 6, "data": b64(b"world") }), 1 << 30).unwrap();
        let sha = hex::encode(Sha256::digest(b"hello world"));
        let staged = s.take_verified("t1", 11, &sha).unwrap();
        let target = tmp.path().join("out").join("f.txt");
        assert_eq!(place(&staged, &target).unwrap(), 11);
        assert_eq!(std::fs::read(&target).unwrap(), b"hello world");
    }

    #[test]
    fn a_gap_or_wrong_hash_is_refused() {
        let tmp = tempfile::tempdir().unwrap();
        let s = Staging { dir: tmp.path().to_path_buf() };
        s.chunk(&json!({ "transferId": "t2", "offset": 0, "data": b64(b"abc") }), 1 << 30).unwrap();
        assert!(s.chunk(&json!({ "transferId": "t2", "offset": 5, "data": b64(b"x") }), 1 << 30).is_err());
        assert!(s.take_verified("t2", 3, "00").unwrap_err().contains("broke"));
        // A fresh start clears the broken mark; a wrong hash is still refused.
        s.chunk(&json!({ "transferId": "t2", "offset": 0, "data": b64(b"abc") }), 1 << 30).unwrap();
        assert!(s.take_verified("t2", 3, "00").unwrap_err().contains("SHA-256"));
        assert!(s.take_verified("t2", 4, "00").unwrap_err().contains("expected 4"));
    }

    #[test]
    fn transfer_ids_cannot_escape_the_staging_folder() {
        assert!(valid_transfer_id("t_1-a"));
        assert!(!valid_transfer_id("..\\x"));
        assert!(!valid_transfer_id("A"));
        assert!(!valid_transfer_id(""));
        let s = Staging { dir: PathBuf::from(r"C:\nowhere") };
        assert!(s.chunk(&json!({ "transferId": "../x", "offset": 0, "data": "" }), 10).is_err());
    }

    #[test]
    fn the_size_limit_is_enforced() {
        let tmp = tempfile::tempdir().unwrap();
        let s = Staging { dir: tmp.path().to_path_buf() };
        s.chunk(&json!({ "transferId": "t3", "offset": 0, "data": b64(b"abcd") }), 5).unwrap();
        assert!(s.chunk(&json!({ "transferId": "t3", "offset": 4, "data": b64(b"ef") }), 5).is_err());
    }

    #[test]
    fn pull_pages_through_a_file() {
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("a.bin");
        std::fs::write(&f, b"0123456789").unwrap();
        let p = f.to_string_lossy();
        let a = pull(&p, 0, 4, 4).unwrap();
        assert_eq!(a["length"], 4);
        assert_eq!(a["eof"], false);
        let b = pull(&p, 8, 100, 4).unwrap();
        assert_eq!(b["length"], 2);
        assert_eq!(b["eof"], true);
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(b["data"].as_str().unwrap()).unwrap(), b"89");
        assert!(pull(&tmp.path().to_string_lossy(), 0, 1, 4).is_err());
    }
}
