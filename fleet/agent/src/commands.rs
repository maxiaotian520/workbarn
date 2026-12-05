//! Read-only command handling for `cmd.readonly` (rules.md §2.1).
//!
//! These commands run with no operator approval, so the gate here must be
//! strict. We accept only a single command (no pipelines, redirection, or
//! shell operators) whose leading token is on the allowlist, reject the
//! state-changing arguments of otherwise-read-only tools (e.g. `ipconfig
//! /release`), and refuse any command that names a sensitive path — those must
//! go through the approval-gated `read_sensitive` instead.
//!
//! Best-effort note: string screening is defense in depth, not a sandbox. The
//! stronger guarantee for file reads is `fs_read`, which the policy engine
//! path-checks directly. `cmd.readonly` is a convenience with conservative
//! validation on top.

use crate::policy::is_sensitive_path;
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Leading tokens allowed for `cmd.readonly`, lowercased. Mirrors rules.md §2.1.
const ALLOWLIST: &[&str] = &[
    "get-computerinfo",
    "systeminfo",
    "get-hotfix",
    "get-process",
    "get-service",
    "get-ciminstance",
    "get-itemproperty",
    "get-childitem",
    "get-content",
    "get-winevent",
    "get-netipconfiguration",
    "get-netadapter",
    "get-dnsclientserveraddress",
    "ipconfig",
    "test-netconnection",
    "resolve-dnsname",
    "test-path",
    "get-printer",
    "whoami",
    "get-volume",
    "get-pnpdevice",
    "get-printjob",
    "get-nettcpconnection",
    "tracert",
    "get-netfirewallrule",
    "get-mpcomputerstatus",
    "get-scheduledtask",
    "get-localuser",
    "get-localgroupmember",
    "gpresult",
    "get-appxpackage",
    "winget",
];

/// Shell metacharacters that could chain, redirect, or substitute a second
/// command. Any of these makes a "read-only" command untrusted.
const FORBIDDEN: &[&str] = &["|", "&", ";", ">", "<", "`", "$(", "&&", "||", "\n", "\r"];

#[derive(Debug, PartialEq, Eq)]
pub enum CmdError {
    Empty,
    ForbiddenOperator(&'static str),
    NotAllowlisted(String),
    DisallowedArgs(&'static str),
    SensitivePath,
}

/// Validate a `cmd.readonly` command string. Returns Ok only for a single,
/// genuinely read-only, allowlisted command that touches no sensitive path.
pub fn validate_readonly(cmd: &str) -> Result<(), CmdError> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return Err(CmdError::Empty);
    }
    for f in FORBIDDEN {
        if trimmed.contains(f) {
            return Err(CmdError::ForbiddenOperator(f));
        }
    }
    // (...), {...}, $..., @(...), [type]::M() would run code inside arguments.
    if crate::tiers::readonly_unsafe(trimmed) {
        return Err(CmdError::ForbiddenOperator("readonly-unsafe-syntax"));
    }

    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    let head = tokens[0].to_lowercase();
    if !ALLOWLIST.contains(&head.as_str()) {
        return Err(CmdError::NotAllowlisted(head));
    }

    // State-changing arguments of otherwise read-only tools.
    let args_lower: Vec<String> = tokens[1..].iter().map(|t| t.to_lowercase()).collect();
    match head.as_str() {
        "ipconfig" => {
            // Allow bare `ipconfig` or `ipconfig /all`; reject /release /renew /flushdns etc.
            let ok = args_lower.is_empty() || (args_lower.len() == 1 && args_lower[0] == "/all");
            if !ok {
                return Err(CmdError::DisallowedArgs("ipconfig only allows /all"));
            }
        }
        "winget" => {
            // Only inventory subcommands.
            match args_lower.first().map(|s| s.as_str()) {
                Some("list") | Some("search") => {}
                _ => return Err(CmdError::DisallowedArgs("winget only allows list/search")),
            }
        }
        _ => {}
    }

    // Reject any token that resolves to a sensitive location.
    for t in &tokens[1..] {
        let unq = t.trim_matches(|c| c == '"' || c == '\'');
        if (unq.contains('\\') || unq.contains('/') || unq.contains(':')) && is_sensitive_path(unq) {
            return Err(CmdError::SensitivePath);
        }
    }

    Ok(())
}

/// messages.md §8.7: every PowerShell command is killed after this long.
pub const CMD_TIMEOUT: Duration = Duration::from_secs(300);
/// messages.md §8.7: stdout+stderr kept per command.
pub const OUTPUT_CAP: usize = 1024 * 1024;
/// Appended when output was cut at `OUTPUT_CAP`.
pub const TRUNCATED_MARKER: &str = "\n[output truncated at 1 MB]";
/// Run child processes with no console window (Windows CREATE_NO_WINDOW).
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// What a bounded child run produced.
#[derive(Debug, Default)]
pub struct Captured {
    pub success: bool,
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// Some output was dropped because of the cap.
    pub truncated: bool,
}

/// Shared buffer filled by a reader thread; bytes beyond the cap are read
/// and dropped so the child never blocks on a full pipe.
#[derive(Default)]
struct Sink {
    data: Vec<u8>,
    truncated: bool,
    done: bool,
}

fn pump(mut from: impl Read + Send + 'static, sink: Arc<Mutex<Sink>>, cap: usize) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match from.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Ok(mut s) = sink.lock() {
                        let room = cap.saturating_sub(s.data.len());
                        s.data.extend_from_slice(&buf[..n.min(room)]);
                        if n > room {
                            s.truncated = true;
                        }
                    }
                }
            }
        }
        if let Ok(mut s) = sink.lock() {
            s.done = true;
        }
    });
}

/// Kill the child and everything it started (best-effort).
fn kill_tree(child: &mut Child) {
    let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &child.id().to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

/// Run `cmd` with no window, a hard `timeout` (the process tree is killed and
/// `Err("timeout")` returned) and stdout/stderr each capped at `cap` bytes.
pub fn run_bounded(mut cmd: Command, timeout: Duration, cap: usize) -> Result<Captured, String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|e| format!("spawn failed: {e}"))?;
    let (out, err) = (Arc::new(Mutex::new(Sink::default())), Arc::new(Mutex::new(Sink::default())));
    if let Some(s) = child.stdout.take() {
        pump(s, out.clone(), cap);
    }
    if let Some(s) = child.stderr.take() {
        pump(s, err.clone(), cap);
    }
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) if start.elapsed() >= timeout => {
                kill_tree(&mut child);
                return Err("timeout".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(e) => return Err(format!("wait failed: {e}")),
        }
    };
    // A grandchild may still hold the pipes open; wait briefly, never forever.
    let drained = Instant::now();
    while drained.elapsed() < Duration::from_secs(2) {
        let done = out.lock().map(|s| s.done).unwrap_or(true) && err.lock().map(|s| s.done).unwrap_or(true);
        if done {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let take = |s: &Arc<Mutex<Sink>>| s.lock().map(|mut g| (std::mem::take(&mut g.data), g.truncated)).unwrap_or_default();
    let ((stdout, t1), (stderr, t2)) = (take(&out), take(&err));
    Ok(Captured { success: status.success(), code: status.code(), stdout, stderr, truncated: t1 || t2 })
}

/// Keep at most `cap` bytes of text (on a char boundary), adding the marker
/// when anything was cut.
pub fn cap_text(text: &str, cap: usize, already_truncated: bool) -> String {
    if text.len() <= cap && !already_truncated {
        return text.to_string();
    }
    let mut end = text.len().min(cap.saturating_sub(TRUNCATED_MARKER.len()));
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{TRUNCATED_MARKER}", &text[..end])
}

fn powershell(cmd: &str) -> Command {
    let mut c = Command::new("powershell");
    c.args(["-NoProfile", "-NonInteractive", "-Command", cmd]);
    c
}

/// Run PowerShell within the §8.7 limits: stdout on success, otherwise the
/// exit code with the output; `Err("timeout")` when it was killed.
fn run_powershell(cmd: &str, include_stdout_in_error: bool) -> Result<String, String> {
    let c = run_bounded(powershell(cmd), CMD_TIMEOUT, OUTPUT_CAP)?;
    let stdout = String::from_utf8_lossy(&c.stdout);
    let stderr = String::from_utf8_lossy(&c.stderr);
    if c.success {
        Ok(cap_text(&stdout, OUTPUT_CAP, c.truncated))
    } else {
        let text = if include_stdout_in_error {
            format!("exit {}: {} {}", c.code.unwrap_or(-1), stdout, stderr)
        } else {
            format!("exit {}: {}", c.code.unwrap_or(-1), stderr)
        };
        Err(cap_text(&text, OUTPUT_CAP, c.truncated))
    }
}

/// Run a validated read-only command via a non-interactive, profile-less
/// PowerShell and return its stdout. Caller MUST have called `validate_readonly`
/// first; this re-validates defensively.
pub fn run_readonly(cmd: &str) -> Result<String, String> {
    validate_readonly(cmd).map_err(|e| format!("rejected: {e:?}"))?;
    run_powershell(cmd, false)
}

/// Run an arbitrary command. Unlike `run_readonly` this does NOT validate the
/// command — it is only ever reached after the policy gate has verified an
/// operator-signed approval for this exact `cmd.run` operation. Returns stdout
/// on success, or a combined error string.
pub fn run_command(cmd: &str) -> Result<String, String> {
    run_powershell(cmd, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_plain_readonly() {
        assert_eq!(validate_readonly("Get-Process"), Ok(()));
        assert_eq!(validate_readonly("get-service"), Ok(())); // case-insensitive
        assert_eq!(validate_readonly("ipconfig /all"), Ok(()));
        assert_eq!(validate_readonly("winget list"), Ok(()));
        assert_eq!(validate_readonly("whoami"), Ok(()));
    }

    #[test]
    fn rejects_unknown_command() {
        assert!(matches!(validate_readonly("Remove-Item C:\\x"), Err(CmdError::NotAllowlisted(_))));
        assert!(matches!(validate_readonly("Set-ItemProperty foo"), Err(CmdError::NotAllowlisted(_))));
    }

    #[test]
    fn rejects_pipes_and_chaining() {
        assert!(matches!(
            validate_readonly("Get-ChildItem C:\\ | Remove-Item"),
            Err(CmdError::ForbiddenOperator("|"))
        ));
        assert!(matches!(
            validate_readonly("Get-Process; Stop-Process -Name x"),
            Err(CmdError::ForbiddenOperator(";"))
        ));
        assert!(matches!(
            validate_readonly("whoami && del C:\\x"),
            Err(CmdError::ForbiddenOperator(_))
        ));
    }

    #[test]
    fn rejects_redirection_and_substitution() {
        assert!(matches!(
            validate_readonly("Get-Content a.txt > b.txt"),
            Err(CmdError::ForbiddenOperator(">"))
        ));
        assert!(matches!(
            validate_readonly("Get-Process $(Remove-Item x)"),
            Err(CmdError::ForbiddenOperator(_))
        ));
    }

    #[test]
    fn rejects_code_hidden_inside_arguments() {
        // rules.md §16.1: PowerShell would run these before the allowlisted command.
        for cmd in [
            "Get-Service (Start-Process notepad)",
            "Get-Item -Path [IO.File]::Delete('C:\\x')",
            "Get-ChildItem C:\\ -Filter {x}",
            "Get-Content $env:TEMP\\a.txt",
            "Get-Process -Name @(\"a\")",
            "Get-Volume --% C",
        ] {
            assert!(validate_readonly(cmd).is_err(), "{cmd}");
        }
        assert!(validate_readonly("Get-Service Tailscale").is_ok());
        assert!(validate_readonly("Test-Path 'C:\\Program Files\\Tailscale\\tailscale.exe'").is_ok());
    }

    #[test]
    fn rejects_state_changing_args() {
        assert!(matches!(
            validate_readonly("ipconfig /release"),
            Err(CmdError::DisallowedArgs(_))
        ));
        assert!(matches!(
            validate_readonly("ipconfig /flushdns"),
            Err(CmdError::DisallowedArgs(_))
        ));
        assert!(matches!(
            validate_readonly("winget install Foo"),
            Err(CmdError::DisallowedArgs(_))
        ));
    }

    #[test]
    fn rejects_reading_sensitive_paths() {
        assert!(matches!(
            validate_readonly(r"Get-Content C:\Users\w\.ssh\id_rsa"),
            Err(CmdError::SensitivePath)
        ));
        assert!(matches!(
            validate_readonly(r"Get-Content C:\Users\w\Documents\salary.xlsx"),
            Err(CmdError::SensitivePath)
        ));
    }

    #[test]
    fn allows_reading_nonsensitive_config() {
        assert_eq!(
            validate_readonly(r"Get-Content C:\Users\w\AppData\Roaming\App\config.ini"),
            Ok(())
        );
    }

    #[test]
    fn empty_is_rejected() {
        assert_eq!(validate_readonly("   "), Err(CmdError::Empty));
    }

    #[test]
    fn long_output_is_capped_with_a_marker() {
        let s = "\u{4e2d}".repeat(100);
        let capped = cap_text(&s, 64, false);
        assert!(capped.len() <= 64 && capped.ends_with(TRUNCATED_MARKER));
        assert_eq!(cap_text("short", 64, false), "short");
        assert!(cap_text("short", 64, true).ends_with(TRUNCATED_MARKER));
    }

    #[test]
    fn bounded_run_kills_on_timeout_and_caps_output() {
        let r = run_bounded(powershell("Start-Sleep -Seconds 20"), Duration::from_secs(1), 1024);
        assert_eq!(r.unwrap_err(), "timeout");
        let c = run_bounded(powershell("'x' * 5000"), Duration::from_secs(60), 1000).unwrap();
        assert!(c.success && c.truncated && c.stdout.len() == 1000);
    }

    #[cfg(windows)]
    #[test]
    fn whoami_actually_runs() {
        let out = run_readonly("whoami").expect("whoami should run on Windows");
        assert!(!out.trim().is_empty());
    }
}
