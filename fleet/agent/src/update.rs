//! Self-update (messages.md §8.6, rules.md §15.6).
//!
//! The host sends the stock fleet-agent.exe, signed with the same Ed25519 key
//! that signs approvals, over `fleet-agent-update|<version>|<sha256>|<deviceId>`.
//! The agent checks signature, fingerprint, size and that the version is
//! strictly newer, re-attaches its own configuration (so identity and settings
//! survive), swaps the exe next to the running one with a rollback on any
//! failure, replies, and exits non-zero so the service manager restarts it on
//! the new binary.
//!
//! The checks and the file swap are plain functions tested on temp folders;
//! only `apply` touches the real install.

use crate::config::{Config, EMBED_MARKER};
use base64::Engine;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

pub const EXE_NAME: &str = "fleet-agent.exe";
pub const NEW_NAME: &str = "fleet-agent.new.exe";
pub const OLD_NAME: &str = "fleet-agent.old.exe";
/// Process exit code after a successful update; any non-zero code while the
/// service reports Running makes the service manager restart it.
pub const EXIT_UPDATED: i32 = 3;

/// What the running agent needs to update itself (service mode only).
#[derive(Debug, Clone)]
pub struct UpdateCtx {
    /// The running exe (`<install_dir>\fleet-agent.exe`).
    pub exe: PathBuf,
    /// The effective configuration this process runs with.
    pub config: Config,
}

/// The exact bytes the host signs.
pub fn update_message(version: &str, sha256: &str, device_id: &str) -> String {
    format!("fleet-agent-update|{version}|{sha256}|{device_id}")
}

/// `MAJOR.MINOR.PATCH`, numbers only.
pub fn parse_version(v: &str) -> Option<[u64; 3]> {
    let parts: Vec<&str> = v.trim().split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let mut out = [0u64; 3];
    for (i, p) in parts.iter().enumerate() {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        out[i] = p.parse().ok()?;
    }
    Some(out)
}

/// Is `candidate` strictly newer than `current` (numeric, not lexical)?
pub fn is_newer(candidate: &str, current: &str) -> Result<bool, String> {
    let c = parse_version(candidate).ok_or_else(|| format!("bad version '{candidate}'"))?;
    let cur = parse_version(current).ok_or_else(|| format!("bad own version '{current}'"))?;
    Ok(c > cur)
}

/// A checked update: the version and the stock exe bytes.
#[derive(Debug)]
pub struct Verified {
    pub version: String,
    pub data: Vec<u8>,
}

fn field<'a>(body: &'a serde_json::Value, key: &str) -> Result<&'a str, String> {
    body.get(key).and_then(|v| v.as_str()).ok_or_else(|| format!("missing {key}"))
}

/// Every check of §8.6 before anything is written.
pub fn verify(body: &serde_json::Value, device_id: &str, host_pubkey_hex: &str, current_version: &str) -> Result<Verified, String> {
    let version = field(body, "version")?.trim().to_string();
    let sha = field(body, "sha256")?.trim().to_lowercase();
    let sig = field(body, "sig")?;
    let data_b64 = field(body, "data")?;
    let size = body.get("size").and_then(|v| v.as_u64()).ok_or("missing size")?;
    if device_id.is_empty() {
        return Err("this agent has no device id yet".into());
    }
    crate::crypto::verify_host_sig(host_pubkey_hex, update_message(&version, &sha, device_id).as_bytes(), sig)
        .map_err(|e| format!("bad signature ({e:?})"))?;
    if !is_newer(&version, current_version)? {
        return Err(format!("version {version} is not newer than {current_version}"));
    }
    let data = base64::engine::general_purpose::STANDARD.decode(data_b64.trim()).map_err(|e| format!("bad data encoding: {e}"))?;
    if data.len() as u64 != size {
        return Err(format!("size mismatch: got {} bytes, expected {size}", data.len()));
    }
    let got = hex::encode(Sha256::digest(&data));
    if got != sha {
        return Err("sha256 mismatch".into());
    }
    if !data.starts_with(b"MZ") {
        return Err("data is not a Windows program".into());
    }
    Ok(Verified { version, data })
}

/// The new exe: stock bytes + `EMBED_MARKER` + this agent's config with its
/// device id and without the spent one-time enrollment code.
pub fn payload(stock: &[u8], cfg: &Config, device_id: &str) -> Result<Vec<u8>, String> {
    let mut c = cfg.clone();
    c.device_id = device_id.to_string();
    c.enrollment_code.clear();
    let json = serde_json::to_vec(&c).map_err(|e| format!("config: {e}"))?;
    let mut out = Vec::with_capacity(stock.len() + EMBED_MARKER.len() + json.len());
    out.extend_from_slice(stock);
    out.extend_from_slice(EMBED_MARKER);
    out.extend_from_slice(&json);
    Ok(out)
}

/// Swap `<dir>\fleet-agent.exe` for `bytes`: write `.new`, move the current
/// exe to `.old` (an older `.old` is deleted first), move `.new` into place.
/// Any failure puts the original back and removes `.new`.
pub fn swap_in(dir: &Path, bytes: &[u8]) -> Result<(), String> {
    let (cur, new, old) = (dir.join(EXE_NAME), dir.join(NEW_NAME), dir.join(OLD_NAME));
    let _ = fs::remove_file(&new);
    fs::write(&new, bytes).map_err(|e| format!("write {NEW_NAME}: {e}"))?;
    if old.exists() && fs::remove_file(&old).is_err() {
        // Still in use (a tray started before the last update runs from it):
        // move it aside under a unique name; `cleanup_old` removes it later.
        let aside = dir.join(format!("fleet-agent.old-{}.exe", crate::clock::now_unix_secs()));
        if let Err(e) = fs::rename(&old, &aside) {
            let _ = fs::remove_file(&new);
            return Err(format!("remove old {OLD_NAME}: {e}"));
        }
    }
    if let Err(e) = fs::rename(&cur, &old) {
        let _ = fs::remove_file(&new);
        return Err(format!("rename current exe: {e}"));
    }
    if let Err(e) = fs::rename(&new, &cur) {
        let back = fs::rename(&old, &cur);
        let _ = fs::remove_file(&new);
        return Err(format!("move new exe into place: {e}{}", if back.is_err() { " (rollback failed)" } else { "" }));
    }
    Ok(())
}

/// At start: delete the previous exe(s) left by updates. One a tray still runs
/// stays until a later start. Returns whether anything was removed.
pub fn cleanup_old(dir: &Path) -> bool {
    let Ok(rd) = fs::read_dir(dir) else { return false };
    let mut removed = false;
    for e in rd.flatten() {
        let n = e.file_name().to_string_lossy().to_lowercase();
        let leftover = n == OLD_NAME || (n.starts_with("fleet-agent.old-") && n.ends_with(".exe"));
        if leftover && e.file_type().is_ok_and(|t| t.is_file()) && fs::remove_file(e.path()).is_ok() {
            removed = true;
        }
    }
    removed
}

/// Verify and install an update for the running agent. Returns the version.
pub fn apply(ctx: &UpdateCtx, body: &serde_json::Value, device_id: &str, host_pubkey_hex: &str) -> Result<String, String> {
    let name = ctx.exe.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if name != EXE_NAME {
        return Err(format!("running exe is '{name}', not {EXE_NAME}"));
    }
    let dir = ctx.exe.parent().ok_or("no install folder")?;
    let v = verify(body, device_id, host_pubkey_hex, env!("CARGO_PKG_VERSION"))?;
    let bytes = payload(&v.data, &ctx.config, device_id)?;
    swap_in(dir, &bytes)?;
    Ok(v.version)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    fn cfg() -> Config {
        serde_json::from_value(json!({
            "hosts": ["h:1"], "pinned_fingerprint": "ab", "host_pubkey": "cd", "enrollment_code": "ONE-TIME",
            "data_dir": "C:\\PD", "install_dir": "C:\\PF"
        }))
        .unwrap()
    }

    fn signed_body(sk: &SigningKey, version: &str, data: &[u8], device: &str) -> serde_json::Value {
        let sha = hex::encode(Sha256::digest(data));
        let sig = hex::encode(sk.sign(update_message(version, &sha, device).as_bytes()).to_bytes());
        json!({ "version": version, "sha256": sha, "size": data.len(), "data": base64::engine::general_purpose::STANDARD.encode(data), "sig": sig })
    }

    #[test]
    fn signed_message_has_the_contract_shape() {
        assert_eq!(update_message("0.2.1", "ab12", "dev_9"), "fleet-agent-update|0.2.1|ab12|dev_9");
    }

    #[test]
    fn versions_compare_numerically() {
        assert!(is_newer("0.10.0", "0.9.9").unwrap());
        assert!(is_newer("0.2.1", "0.2.0").unwrap());
        assert!(!is_newer("0.2.0", "0.2.0").unwrap());
        assert!(!is_newer("0.1.9", "0.2.0").unwrap());
        assert!(is_newer("1.0", "0.2.0").is_err());
        assert!(is_newer("0.2.x", "0.2.0").is_err());
        assert!(is_newer("v0.3.0", "0.2.0").is_err());
    }

    #[test]
    fn a_correct_update_verifies_and_every_tampering_is_caught() {
        let sk = SigningKey::from_bytes(&[3u8; 32]);
        let pk = hex::encode(sk.verifying_key().to_bytes());
        let exe = b"MZ fake program".to_vec();
        let body = signed_body(&sk, "0.2.1", &exe, "dev_9");
        let v = verify(&body, "dev_9", &pk, "0.2.0").unwrap();
        assert_eq!((v.version.as_str(), v.data.as_slice()), ("0.2.1", exe.as_slice()));

        // Signed for another device.
        assert!(verify(&body, "dev_8", &pk, "0.2.0").unwrap_err().contains("signature"));
        // Another key.
        let other = hex::encode(SigningKey::from_bytes(&[4u8; 32]).verifying_key().to_bytes());
        assert!(verify(&body, "dev_9", &other, "0.2.0").is_err());
        // Not newer (downgrade or same).
        assert!(verify(&body, "dev_9", &pk, "0.2.1").unwrap_err().contains("not newer"));
        // Data swapped after signing.
        let mut b = body.clone();
        b["data"] = json!(base64::engine::general_purpose::STANDARD.encode(b"MZ evil program"));
        assert!(verify(&b, "dev_9", &pk, "0.2.0").unwrap_err().contains("sha256"));
        // Size lies.
        let mut b = body.clone();
        b["size"] = json!(1);
        assert!(verify(&b, "dev_9", &pk, "0.2.0").unwrap_err().contains("size"));
        // Version relabelled after signing.
        let mut b = body.clone();
        b["version"] = json!("9.9.9");
        assert!(verify(&b, "dev_9", &pk, "0.2.0").unwrap_err().contains("signature"));
        // Not a program at all, even if properly signed.
        let junk = signed_body(&sk, "0.2.1", b"hello", "dev_9");
        assert!(verify(&junk, "dev_9", &pk, "0.2.0").unwrap_err().contains("not a Windows program"));
    }

    #[test]
    fn payload_keeps_identity_and_drops_the_enrollment_code() {
        let p = payload(b"MZstock", &cfg(), "dev_9").unwrap();
        assert!(p.starts_with(b"MZstock"));
        let pos = p.windows(EMBED_MARKER.len()).rposition(|w| w == EMBED_MARKER).unwrap();
        let c: Config = serde_json::from_slice(&p[pos + EMBED_MARKER.len()..]).unwrap();
        assert_eq!(c.device_id, "dev_9");
        assert!(c.enrollment_code.is_empty());
        assert_eq!(c.hosts, vec!["h:1".to_string()]);
        assert_eq!(c.host_pubkey, "cd");
    }

    #[test]
    fn swap_replaces_the_exe_and_keeps_the_old_one_aside() {
        let tmp = tempfile::tempdir().unwrap();
        let d = tmp.path();
        fs::write(d.join(EXE_NAME), b"v1").unwrap();
        fs::write(d.join(OLD_NAME), b"v0").unwrap();
        swap_in(d, b"v2").unwrap();
        assert_eq!(fs::read(d.join(EXE_NAME)).unwrap(), b"v2");
        assert_eq!(fs::read(d.join(OLD_NAME)).unwrap(), b"v1");
        assert!(!d.join(NEW_NAME).exists());
        assert!(cleanup_old(d));
        assert!(!d.join(OLD_NAME).exists());
        assert!(!cleanup_old(d));
    }

    #[test]
    fn a_failed_swap_leaves_the_original_in_place() {
        let tmp = tempfile::tempdir().unwrap();
        let d = tmp.path();
        // No current exe: the rename step fails, and nothing is left behind.
        assert!(swap_in(d, b"v2").is_err());
        assert!(!d.join(NEW_NAME).exists() && !d.join(EXE_NAME).exists());
        assert!(!cleanup_old(d));
    }

    #[test]
    fn an_old_exe_still_in_use_is_moved_aside_and_cleaned_later() {
        let tmp = tempfile::tempdir().unwrap();
        let d = tmp.path();
        fs::write(d.join(EXE_NAME), b"v2").unwrap();
        // A running image (like a tray started before the last update) cannot
        // be deleted but can be renamed. Use a copy of ping as that image.
        let ping = Path::new(r"C:\Windows\System32\PING.EXE");
        if fs::copy(ping, d.join(OLD_NAME)).is_err() {
            eprintln!("skipping: no PING.EXE to stand in for a running image");
            return;
        }
        let running = std::process::Command::new(d.join(OLD_NAME))
            .args(["-n", "30", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        let Ok(mut child) = running else {
            eprintln!("skipping: cannot start the stand-in image");
            return;
        };
        std::thread::sleep(std::time::Duration::from_millis(300));
        let swapped = swap_in(d, b"v3");
        let _ = child.kill();
        let _ = child.wait();
        swapped.unwrap();
        assert_eq!(fs::read(d.join(EXE_NAME)).unwrap(), b"v3");
        assert_eq!(fs::read(d.join(OLD_NAME)).unwrap(), b"v2");
        let aside: Vec<_> = fs::read_dir(d).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with("fleet-agent.old-")).collect();
        assert_eq!(aside.len(), 1);
        // Once that process ended, start-up removes both leftovers.
        assert!(cleanup_old(d));
        assert_eq!(fs::read_dir(d).unwrap().count(), 1, "only fleet-agent.exe remains");
    }

    #[test]
    fn apply_refuses_when_not_running_as_fleet_agent_exe() {
        let ctx = UpdateCtx { exe: PathBuf::from(r"C:\x\other.exe"), config: cfg() };
        assert!(apply(&ctx, &json!({}), "dev_9", "00").unwrap_err().contains("not fleet-agent.exe"));
    }
}
