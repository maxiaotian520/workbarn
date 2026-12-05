//! Bundling Tailscale into the sub-ship install, as a plain tailnet node.
//!
//! Why: when the operator (the Workbarn host) is temporarily away from the
//! company LAN, the endpoint should still be reachable for remote IT support.
//! Joining the operator's tailnet gives a stable address that works off-LAN.
//!
//! This endpoint joins as an ORDINARY node only. It is never an exit node, a
//! subnet router, or the tailnet "host" — the host stays on the Workbarn box.
//! That is enforced here by deliberately passing none of the advertise flags.
//!
//! Installing the MSI and bringing the node up both need elevation, so `main`
//! runs this through a single elevated re-launch (one UAC prompt). The argument
//! builders below are pure and unit-tested; the two `run_*` wrappers shell out
//! and are exercised only on a real machine.

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Run child processes with no console window (Windows CREATE_NO_WINDOW).
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Standard install location of the Tailscale CLI on Windows.
pub fn cli_path() -> PathBuf {
    PathBuf::from(r"C:\Program Files\Tailscale\tailscale.exe")
}

/// True if the Tailscale CLI is already present (already installed).
pub fn is_installed() -> bool {
    cli_path().exists()
}

/// The MSI the generated bundle ships next to the agent exe (offline install).
pub fn msi_path(beside: &Path) -> PathBuf {
    beside.join("tailscale.msi")
}

/// `msiexec` arguments to silently install the bundled MSI.
/// `TS_UNATTENDEDMODE=always` makes tailscaled start before any user logs in,
/// so an unattended endpoint reconnects to the tailnet at boot on its own.
pub fn msi_args(msi: &Path) -> Vec<String> {
    vec![
        "/i".to_string(),
        msi.to_string_lossy().into_owned(),
        "/quiet".to_string(),
        "/norestart".to_string(),
        "TS_UNATTENDEDMODE=always".to_string(),
    ]
}

/// Tag every fleet endpoint joins with when the operator supplies an OAuth
/// client secret. The operator creates it once in the tailnet policy
/// (`tagOwners`) and assigns it to the OAuth client.
pub const FLEET_TAG: &str = "tag:fleet";

/// How long `tailscale up` may wait before giving up. Its default (0s) blocks
/// forever, e.g. on a tailnet that requires device approval.
pub const UP_TIMEOUT: &str = "60s";

/// OAuth client secrets never expire (plain auth keys last at most 90 days), so
/// they are the long-lived choice. Tailscale requires them to register tagged,
/// non-ephemeral, pre-approved nodes; see tailscale.com/kb/1215/oauth-clients.
pub fn is_oauth_secret(authkey: &str) -> bool {
    authkey.trim().starts_with("tskey-client-")
}

/// `tailscale up` arguments that join the tailnet as a PLAIN node.
///
/// A plain auth key carries the tag the operator set; an OAuth client secret
/// gets `?ephemeral=false&preauthorized=true` and `--advertise-tags=tag:fleet`.
/// `--unattended` keeps the link up with no interactive user. We pass NO
/// `--advertise-exit-node` and NO `--advertise-routes`, so this endpoint is only
/// ever a leaf node, never a host or relay for anyone else. `--reset` clears any
/// stale advertise flags a prior run might have set, keeping the "plain node"
/// guarantee even on re-join.
pub fn up_args(authkey: &str, hostname: &str) -> Vec<String> {
    let authkey = authkey.trim();
    let oauth = is_oauth_secret(authkey);
    let key = if oauth && !authkey.contains('?') { format!("{authkey}?ephemeral=false&preauthorized=true") } else { authkey.to_string() };
    let mut a = vec![
        "up".to_string(),
        "--reset".to_string(),
        format!("--auth-key={key}"),
        "--unattended".to_string(),
        "--accept-routes=false".to_string(),
        format!("--timeout={UP_TIMEOUT}"),
    ];
    if oauth {
        a.push(format!("--advertise-tags={FLEET_TAG}"));
    }
    let label = dns_label(hostname);
    if !label.is_empty() {
        a.push(format!("--hostname={label}"));
    }
    a
}

/// Make a Windows computer name usable as a Tailscale hostname. Tailscale only
/// takes a DNS label (letters, digits, '-', at most 63 chars, no '-' at either
/// end), but Windows names may contain '_' (e.g. "OFFICE_PC"), which made
/// `tailscale up` fail outright. Every other character becomes '-'.
pub fn dns_label(hostname: &str) -> String {
    let mapped: String = hostname
        .trim()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let mut label = String::new();
    for c in mapped.chars() {
        if c == '-' && (label.is_empty() || label.ends_with('-')) {
            continue;
        }
        label.push(c);
    }
    label.truncate(63);
    label.trim_end_matches('-').to_string()
}

/// Remove the auth key from CLI output before it is logged.
pub fn redact(text: &str, authkey: &str) -> String {
    let k = authkey.trim();
    if k.is_empty() { text.to_string() } else { text.replace(k, "tskey-***") }
}

/// Install the bundled MSI. Must run in an elevated context. Ok on msiexec exit 0.
pub fn run_msi_install(msi: &Path) -> Result<(), String> {
    if !msi.exists() {
        return Err(format!("tailscale.msi not found at {}", msi.display()));
    }
    let status = Command::new("msiexec")
        .args(msi_args(msi))
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|e| format!("launch msiexec: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("msiexec exited with {status}"))
    }
}

/// Wait until tailscaled answers. Right after the MSI installs, the service may
/// still be starting and `tailscale up` would fail. `status --json` succeeds as
/// soon as the daemon is reachable, even when logged out.
pub fn wait_for_daemon(max_secs: u64) -> bool {
    for _ in 0..max_secs.max(1) {
        let ok = Command::new(cli_path())
            .args(["status", "--json"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .is_ok_and(|o| o.status.success());
        if ok {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    false
}

/// This node's tailnet IPv4, if it has joined.
pub fn ipv4() -> Option<String> {
    let o = Command::new(cli_path()).args(["ip", "-4"]).creation_flags(CREATE_NO_WINDOW).output().ok()?;
    let ip = String::from_utf8_lossy(&o.stdout).trim().to_string();
    (o.status.success() && !ip.is_empty()).then_some(ip)
}

/// Bring the node up with the auth key. Must run in an elevated context.
/// On failure the error carries Tailscale's own message (key redacted), so the
/// log says why (expired key, missing tag, approval needed...).
pub fn run_up(authkey: &str, hostname: &str) -> Result<(), String> {
    let cli = cli_path();
    if !cli.exists() {
        return Err(format!("tailscale CLI not found at {}", cli.display()));
    }
    let out = Command::new(&cli)
        .args(up_args(authkey, hostname))
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("launch tailscale up: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    let text = format!("{} {}", String::from_utf8_lossy(&out.stdout).trim(), String::from_utf8_lossy(&out.stderr).trim());
    Err(format!("tailscale up exited with {}: {}", out.status, redact(text.trim(), authkey)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_path_points_at_tailscale_exe() {
        assert!(cli_path().ends_with("tailscale.exe"));
    }

    #[test]
    fn msi_path_sits_beside_the_agent() {
        let p = msi_path(Path::new(r"C:\some\dir"));
        assert!(p.ends_with("tailscale.msi"));
        assert!(p.starts_with(r"C:\some\dir"));
    }

    #[test]
    fn msi_args_are_silent_and_unattended() {
        let args = msi_args(Path::new(r"C:\x\tailscale.msi"));
        assert!(args.contains(&"/quiet".to_string()));
        assert!(args.contains(&"/norestart".to_string()));
        assert!(args.iter().any(|a| a.contains("TS_UNATTENDEDMODE=always")));
        assert!(args.iter().any(|a| a.ends_with("tailscale.msi")));
    }

    #[test]
    fn up_args_join_as_plain_node_never_a_host() {
        let args = up_args("tskey-abc123", "WS-42");
        // Authenticates unattended with the given key and a friendly hostname.
        assert!(args.contains(&"up".to_string()));
        assert!(args.contains(&"--auth-key=tskey-abc123".to_string()));
        assert!(args.contains(&"--unattended".to_string()));
        assert!(args.contains(&"--hostname=WS-42".to_string()));
        // Never blocks forever (default 0s), and a plain key adds no tags.
        assert!(args.contains(&format!("--timeout={UP_TIMEOUT}")));
        assert!(!args.iter().any(|a| a.starts_with("--advertise-tags")));
        // CRITICAL: never advertises itself as an exit node or subnet router.
        assert!(!args.iter().any(|a| a.contains("advertise-exit-node")));
        assert!(!args.iter().any(|a| a.contains("advertise-routes")));
    }

    #[test]
    fn hostname_with_underscore_becomes_a_valid_dns_label() {
        assert_eq!(dns_label("OFFICE_PC"), "OFFICE-PC");
        assert_eq!(dns_label("WS-114-ABC"), "WS-114-ABC");
        assert_eq!(dns_label("_A__B._"), "A-B");
        assert_eq!(dns_label("___"), "");
        assert_eq!(dns_label(&"x".repeat(80)).len(), 63);
        let args = up_args("tskey-abc123", "OFFICE_PC");
        assert!(args.contains(&"--hostname=OFFICE-PC".to_string()));
        assert!(!up_args("tskey-abc123", "___").iter().any(|a| a.starts_with("--hostname")));
    }

    #[test]
    fn up_args_omit_hostname_when_unknown() {
        let args = up_args("tskey-abc123", "");
        assert!(!args.iter().any(|a| a.starts_with("--hostname")));
    }

    #[test]
    fn oauth_secret_joins_tagged_preauthorized_and_permanent() {
        let args = up_args("tskey-client-k123-SECRET", "WS-42");
        assert!(args.contains(&"--auth-key=tskey-client-k123-SECRET?ephemeral=false&preauthorized=true".to_string()));
        assert!(args.contains(&format!("--advertise-tags={FLEET_TAG}")));
        assert!(!args.iter().any(|a| a.contains("advertise-exit-node") || a.contains("advertise-routes")));
        // Parameters the operator already wrote are kept as-is.
        let args = up_args("tskey-client-k1-S?ephemeral=false", "");
        assert!(args.contains(&"--auth-key=tskey-client-k1-S?ephemeral=false".to_string()));
    }

    #[test]
    fn redact_hides_the_key_in_logged_output() {
        let s = redact("backend error: invalid key: tskey-auth-abc not valid", "tskey-auth-abc");
        assert!(!s.contains("tskey-auth-abc"));
        assert!(s.contains("tskey-***"));
    }

    #[test]
    fn run_up_errors_clearly_when_cli_missing() {
        // On CI/dev boxes without Tailscale the CLI path should be absent; the
        // error must name the missing CLI rather than panic.
        if !is_installed() {
            let err = run_up("tskey-x", "h").unwrap_err();
            assert!(err.contains("tailscale CLI not found"));
        }
    }
}
