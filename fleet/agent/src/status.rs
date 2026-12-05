//! Background facts reported with every heartbeat (messages.md §8.4) and the
//! Tailscale background retry (§8.5). Everything slow (disk/memory queries,
//! `tailscale status`, PowerShell for the console user, joining the tailnet)
//! runs on its own threads and only writes into `SharedStatus`; the
//! connection loop just copies the latest values, so it is never blocked.

use crate::commands::run_bounded;
use crate::tailscale;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Debug, Clone, Default)]
pub struct Shared {
    /// Heartbeat `metrics` (numbers only); `Null` until first measured.
    pub metrics: serde_json::Value,
    /// `info.tailscale`; empty until first checked.
    pub tailscale: String,
    /// Signed-in console user and SID (service mode).
    pub account: String,
    pub account_sid: String,
}

pub type SharedStatus = Arc<Mutex<Shared>>;

pub fn new_shared() -> SharedStatus {
    Arc::new(Mutex::new(Shared::default()))
}

pub const METRICS_EVERY: Duration = Duration::from_secs(60);
pub const TAILSCALE_EVERY: Duration = Duration::from_secs(300);
pub const ACCOUNT_EVERY: Duration = Duration::from_secs(300);
pub const RETRY_FIRST_AFTER: Duration = Duration::from_secs(120);
pub const RETRY_EVERY: Duration = Duration::from_secs(15 * 60);

/// `error: <reason>` with the key redacted, short enough for the fleet page.
pub fn short_error(reason: &str, authkey: &str) -> String {
    let r = tailscale::redact(reason.trim(), authkey);
    let r: String = r.split_whitespace().collect::<Vec<_>>().join(" ");
    let r: String = r.chars().take(160).collect();
    format!("error: {r}")
}

/// Map `tailscale status --json` to the §8.4 vocabulary.
pub fn tailscale_state_from_json(json: &str, authkey: &str) -> String {
    let v: serde_json::Value = match serde_json::from_str(json) {
        Ok(v) => v,
        Err(_) => return short_error("unreadable tailscale status", authkey),
    };
    match v.get("BackendState").and_then(|s| s.as_str()).unwrap_or("") {
        "Running" => "running".into(),
        "NeedsLogin" | "NeedsMachineAuth" => "needs-login".into(),
        "Stopped" => "stopped".into(),
        "" => short_error("no backend state", authkey),
        other => short_error(&format!("state {other}"), authkey),
    }
}

/// Current Tailscale state. Not installed: `no-key` when this agent was not
/// configured for Tailscale, otherwise `not-installed`.
pub fn query_tailscale(authkey: &str) -> String {
    if !tailscale::is_installed() {
        return if authkey.trim().is_empty() { "no-key".into() } else { "not-installed".into() };
    }
    let mut cmd = Command::new(tailscale::cli_path());
    cmd.args(["status", "--json"]);
    match run_bounded(cmd, Duration::from_secs(20), 1 << 20) {
        Ok(c) if !c.stdout.is_empty() => tailscale_state_from_json(&String::from_utf8_lossy(&c.stdout), authkey),
        Ok(c) => short_error(&String::from_utf8_lossy(&c.stderr), authkey),
        Err(e) => short_error(&format!("tailscale status: {e}"), authkey),
    }
}

/// Retry only when this agent should be on the tailnet and is not.
pub fn should_retry(state: &str, authkey: &str) -> bool {
    !authkey.trim().is_empty() && state != "running"
}

fn set(shared: &SharedStatus, f: impl FnOnce(&mut Shared)) {
    if let Ok(mut s) = shared.lock() {
        f(&mut s);
    }
}

fn measure_metrics() -> serde_json::Value {
    crate::sysinfo::metrics_json(crate::sysinfo::disk_space(Path::new(r"C:\")), crate::sysinfo::memory())
}

/// Refresh metrics (60 s), Tailscale state (5 min) and, in service mode, the
/// console user (5 min) forever on a background thread.
pub fn spawn_monitor(shared: SharedStatus, authkey: String, console_user: bool) {
    std::thread::spawn(move || {
        let tick = Duration::from_secs(5);
        let (mut since_metrics, mut since_ts, mut since_user) = (METRICS_EVERY, TAILSCALE_EVERY, ACCOUNT_EVERY);
        loop {
            if since_metrics >= METRICS_EVERY {
                since_metrics = Duration::ZERO;
                let m = measure_metrics();
                set(&shared, |s| s.metrics = m);
            }
            if since_ts >= TAILSCALE_EVERY {
                since_ts = Duration::ZERO;
                let t = query_tailscale(&authkey);
                set(&shared, |s| s.tailscale = t);
            }
            if console_user && since_user >= ACCOUNT_EVERY {
                since_user = Duration::ZERO;
                if let Some((user, sid)) = crate::console_user() {
                    set(&shared, |s| {
                        s.account = user;
                        s.account_sid = sid;
                    });
                }
            }
            std::thread::sleep(tick);
            since_metrics += tick;
            since_ts += tick;
            since_user += tick;
        }
    });
}

/// One join attempt, as the installer does it (§8.5). Returns the new state.
fn join_once(authkey: &str, hostname: &str, msi_dirs: &[PathBuf], log_dir: &Path) -> String {
    if !tailscale::is_installed() {
        let Some(msi) = msi_dirs.iter().map(|d| tailscale::msi_path(d)).find(|m| m.exists()) else {
            crate::log(log_dir, "tailscale retry: not installed and no tailscale.msi next to the agent or in its data folder");
            return "not-installed".into();
        };
        match tailscale::run_msi_install(&msi) {
            Ok(()) => crate::log(log_dir, "tailscale retry: MSI installed"),
            Err(e) => {
                crate::log(log_dir, &format!("tailscale retry: MSI install failed: {e}"));
                return short_error(&format!("install failed: {e}"), authkey);
            }
        }
        if !tailscale::wait_for_daemon(30) {
            crate::log(log_dir, "tailscale retry: service did not answer within 30s; trying to join anyway");
        }
    }
    match tailscale::run_up(authkey, hostname) {
        Ok(()) => {
            crate::log(log_dir, &format!("tailscale retry: joined; ip={}", tailscale::ipv4().unwrap_or_else(|| "?".into())));
            query_tailscale(authkey)
        }
        Err(e) => {
            // run_up already redacts; redact again in case of any other echo.
            let msg = tailscale::redact(&e, authkey);
            crate::log(log_dir, &format!("tailscale retry: join failed: {msg}"));
            short_error(&msg, authkey)
        }
    }
}

/// Service mode with a configured key: 2 minutes after start and then every
/// 15 minutes, join again while the state is not `running`.
pub fn spawn_tailscale_retry(shared: SharedStatus, authkey: String, hostname: String, msi_dirs: Vec<PathBuf>, log_dir: PathBuf) {
    if authkey.trim().is_empty() {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(RETRY_FIRST_AFTER);
        loop {
            let state = query_tailscale(&authkey);
            set(&shared, |s| s.tailscale = state.clone());
            if should_retry(&state, &authkey) {
                crate::log(&log_dir, &format!("tailscale retry: state '{state}', joining again"));
                let after = join_once(&authkey, &hostname, &msi_dirs, &log_dir);
                set(&shared, |s| s.tailscale = after);
            }
            std::thread::sleep(RETRY_EVERY);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backend_states_map_to_the_contract_words() {
        assert_eq!(tailscale_state_from_json(r#"{"BackendState":"Running"}"#, ""), "running");
        assert_eq!(tailscale_state_from_json(r#"{"BackendState":"NeedsLogin"}"#, ""), "needs-login");
        assert_eq!(tailscale_state_from_json(r#"{"BackendState":"Stopped"}"#, ""), "stopped");
        assert!(tailscale_state_from_json("not json", "").starts_with("error: "));
        assert_eq!(tailscale_state_from_json(r#"{"BackendState":"Starting"}"#, ""), "error: state Starting");
    }

    #[test]
    fn errors_never_carry_the_key_and_stay_short() {
        let key = "tskey-auth-SECRET123";
        let e = short_error(&format!("invalid key {key}\n{}", "x".repeat(500)), key);
        assert!(e.starts_with("error: ") && !e.contains("SECRET123"));
        assert!(e.chars().count() <= 170);
    }

    #[test]
    fn retry_only_with_a_key_and_when_not_running() {
        assert!(should_retry("needs-login", "tskey-x"));
        assert!(should_retry("not-installed", "tskey-x"));
        assert!(!should_retry("running", "tskey-x"));
        assert!(!should_retry("not-installed", " "));
    }

    #[test]
    fn tailscale_state_is_one_of_the_contract_values_on_this_machine() {
        let s = query_tailscale("");
        let ok = ["running", "needs-login", "stopped", "not-installed", "no-key"].contains(&s.as_str()) || s.starts_with("error: ");
        assert!(ok, "{s}");
    }
}
