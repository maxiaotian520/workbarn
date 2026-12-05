//! Clean-browser session (rules.md §8, option A).
//!
//! When the operator approves `browser.open`, the agent launches a brand-new
//! Edge window on an isolated, throwaway profile — no employee logins, history,
//! passwords or bookmarks — and relays its DevTools control port to the host so
//! the host's AI can drive it. The employee's own browser is never touched. The
//! throwaway profile directory is agent-created, so cleaning it up needs no
//! approval. Sessions auto-expire (default 30 min).
//!
//! This module owns the launch arguments (pure, tested) and the profile
//! directory lifecycle (tested). The DevTools byte relay rides the existing
//! `tunnel.data` envelopes over the already-authenticated channel and is wired
//! at integration time against a running host.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Child;

pub const DEFAULT_MAX_SECS: u64 = 30 * 60;

/// Launch flags for a disposable, isolated browser window. Deliberately NO
/// profile-import flags, so the window starts with nothing of the employee's.
pub fn clean_browser_args(user_data_dir: &Path, debug_port: u16) -> Vec<String> {
    vec![
        format!("--user-data-dir={}", user_data_dir.display()),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--new-window".into(),
        "--remote-debugging-address=127.0.0.1".into(),
        format!("--remote-debugging-port={debug_port}"),
        "about:blank".into(),
    ]
}

/// A live clean-browser session.
pub struct BrowserSession {
    pub user_data_dir: PathBuf,
    pub opened_secs: u64,
    pub max_secs: u64,
    child: Option<Child>,
}

impl BrowserSession {
    /// Create the throwaway profile directory under `parent`. Does not launch a
    /// browser (see `launch`), so it is unit-testable without a GUI.
    pub fn prepare(parent: &Path, op_id: &str, now_secs: u64, max_secs: u64) -> io::Result<Self> {
        let dir = parent.join(format!("browser-{op_id}"));
        fs::create_dir_all(&dir)?;
        Ok(BrowserSession { user_data_dir: dir, opened_secs: now_secs, max_secs, child: None })
    }

    /// Launch Edge against this session's isolated profile. Integration path:
    /// not exercised by unit tests (needs a real browser).
    pub fn launch(&mut self, debug_port: u16) -> io::Result<()> {
        let args = clean_browser_args(&self.user_data_dir, debug_port);
        // `msedge` is registered under App Paths, which CreateProcess does not
        // search: use the real path.
        let edge = edge_path().ok_or_else(|| io::Error::other("Microsoft Edge is not installed"))?;
        let child = std::process::Command::new(edge).args(&args).spawn()?;
        self.child = Some(child);
        Ok(())
    }

    pub fn is_expired(&self, now_secs: u64) -> bool {
        now_secs.saturating_sub(self.opened_secs) >= self.max_secs
    }

    /// Kill the browser (if launched) and delete the throwaway profile.
    pub fn close(&mut self) -> io::Result<()> {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
            // Edge hands off to a new main process: stop that one too.
            if let Some(script) = kill_by_profile_script(&self.user_data_dir) {
                use std::os::windows::process::CommandExt;
                let _ = std::process::Command::new("powershell")
                    .args(["-NoProfile", "-NonInteractive", "-Command", &script])
                    .creation_flags(0x0800_0000)
                    .output();
            }
        }
        let mut last = Ok(());
        for _ in 0..10 {
            if !self.user_data_dir.exists() {
                return Ok(());
            }
            last = fs::remove_dir_all(&self.user_data_dir);
            if last.is_ok() {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(300));
        }
        last?;
        Ok(())
    }
}

/// Where Edge is installed (machine-wide installs).
pub fn edge_path() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    for var in ["ProgramFiles(x86)", "ProgramFiles"] {
        if let Ok(base) = std::env::var(var) {
            candidates.push(PathBuf::from(base).join(r"Microsoft\Edge\Application\msedge.exe"));
        }
    }
    candidates.push(PathBuf::from(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"));
    candidates.into_iter().find(|p| p.exists())
}

/// A clean browser started on the employee's desktop by the service
/// (v0.6: no tray needed). Its throwaway profile lives under the employee's
/// LOCALAPPDATA, created by the same PowerShell that starts Edge as them.
pub struct UserBrowser {
    pub pid: u32,
    pub profile: PathBuf,
    pub port: u16,
    pub until: u64,
}

/// PowerShell (run as the employee) that creates the throwaway profile,
/// starts Edge on it with the DevTools port on 127.0.0.1 and prints
/// `<pid>|<profile dir>`.
pub fn user_launch_script(op_id: &str, port: u16) -> String {
    let id: String = op_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').take(60).collect();
    format!(
        "$d = Join-Path $env:LOCALAPPDATA 'Workbarn Fleet Agent\\browser-{id}'; \
         New-Item -ItemType Directory -Force -Path $d | Out-Null; \
         $e = @((Join-Path ${{env:ProgramFiles(x86)}} 'Microsoft\\Edge\\Application\\msedge.exe'), (Join-Path $env:ProgramFiles 'Microsoft\\Edge\\Application\\msedge.exe')) | Where-Object {{ Test-Path $_ }} | Select-Object -First 1; \
         if (-not $e) {{ Write-Output 'ERROR|Microsoft Edge is not installed'; exit 1 }}; \
         $p = Start-Process -FilePath $e -PassThru -ArgumentList @(('--user-data-dir=\"' + $d + '\"'), '--no-first-run', '--no-default-browser-check', '--new-window', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port={port}', 'about:blank'); \
         Write-Output ('' + $p.Id + '|' + $d)"
    )
}

/// PowerShell that stops every Edge process started on this throwaway
/// profile. Only a `browser-<id>` folder name (letters, digits, `_`, `-`) is
/// accepted, so nothing else can be matched and nothing can be injected.
pub fn kill_by_profile_script(profile: &Path) -> Option<String> {
    let name = profile.file_name()?.to_str()?;
    let ok = name.starts_with("browser-") && name.len() > 8 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !ok {
        return None;
    }
    Some(format!(
        "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object {{ $_.CommandLine -like '*\\{name}*' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}; exit 0"
    ))
}

/// Parse the launch script's last `<pid>|<dir>` line.
pub fn parse_user_launch(output: &str) -> Result<(u32, PathBuf), String> {
    let line = output.lines().map(str::trim).rfind(|l| l.contains('|')).ok_or_else(|| format!("browser did not start: {}", output.trim()))?;
    let (a, b) = line.split_once('|').unwrap_or_default();
    if a == "ERROR" {
        return Err(b.to_string());
    }
    let pid: u32 = a.parse().map_err(|_| format!("browser did not start: {line}"))?;
    Ok((pid, PathBuf::from(b)))
}

impl UserBrowser {
    pub fn is_expired(&self, now_secs: u64) -> bool {
        now_secs >= self.until
    }

    /// Kill the browser (as SYSTEM) and delete its throwaway profile. Edge's
    /// launcher process hands off to a new main process and exits, so the
    /// browser is found by its unique profile folder, not by the launch pid.
    pub fn close(&self) {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill").args(["/T", "/F", "/PID", &self.pid.to_string()]).creation_flags(0x0800_0000).output();
        if let Some(script) = kill_by_profile_script(&self.profile) {
            let _ = std::process::Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", &script])
                .creation_flags(0x0800_0000)
                .output();
        }
        // Edge releases its profile files a moment after it exits.
        for _ in 0..10 {
            if !self.profile.exists() || fs::remove_dir_all(&self.profile).is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_matches_only_a_throwaway_profile_folder() {
        let s = kill_by_profile_script(Path::new(r"C:\Users\w\AppData\Local\Workbarn Fleet Agent\browser-op_1")).unwrap();
        assert!(s.contains(r"-like '*\browser-op_1*'"));
        assert!(kill_by_profile_script(Path::new(r"C:\Users\w\AppData\Local\Microsoft\Edge\User Data")).is_none());
        assert!(kill_by_profile_script(Path::new(r"C:\x\browser-a'b")).is_none());
        assert!(kill_by_profile_script(Path::new(r"C:\x\browser-")).is_none());
        // It parses in a real PowerShell and harms nothing when nothing matches.
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &kill_by_profile_script(Path::new(r"C:\x\browser-nothing_runs_here")).unwrap()])
            .output()
            .unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    }

    #[test]
    fn user_launch_output_is_parsed() {
        let (pid, dir) = parse_user_launch("noise\n1234|C:\\Users\\w\\AppData\\Local\\Workbarn Fleet Agent\\browser-op_1\n[exit 0]").unwrap();
        assert_eq!(pid, 1234);
        assert!(dir.ends_with("browser-op_1"));
        assert!(parse_user_launch("ERROR|Microsoft Edge is not installed").unwrap_err().contains("Edge"));
        assert!(parse_user_launch("").is_err());
    }

    #[test]
    fn user_launch_script_keeps_the_profile_isolated_and_parses() {
        let s = user_launch_script("op_x/../y", 9333);
        assert!(s.contains("browser-op_xy"));
        assert!(s.contains("--remote-debugging-address=127.0.0.1"));
        assert!(s.contains("--remote-debugging-port=9333"));
        assert!(!s.contains("import"));
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("l.ps1");
        std::fs::write(&f, &s).unwrap();
        let wrapper = format!(
            "$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('{}', [ref]$null, [ref]$e); exit $e.Count",
            f.display()
        );
        let out = std::process::Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &wrapper]).output().unwrap();
        assert!(out.status.success(), "script must parse");
    }

    #[test]
    fn args_isolate_profile_and_blank_start() {
        let dir = Path::new(r"C:\Temp\browser-op1");
        let args = clean_browser_args(dir, 9333);
        assert!(args.iter().any(|a| a.starts_with("--user-data-dir=")));
        assert!(args.contains(&"about:blank".to_string()));
        assert!(args.contains(&"--no-first-run".to_string()));
        assert!(args.iter().any(|a| a == "--remote-debugging-port=9333"));
        // Must NOT import the employee's existing profile.
        assert!(!args.iter().any(|a| a.contains("import")));
    }

    #[test]
    fn prepare_creates_then_close_removes_profile() {
        let tmp = tempfile::tempdir().unwrap();
        let mut s = BrowserSession::prepare(tmp.path(), "op_b", 100, DEFAULT_MAX_SECS).unwrap();
        assert!(s.user_data_dir.exists());
        s.close().unwrap();
        assert!(!s.user_data_dir.exists(), "closing must delete the throwaway profile");
    }

    #[test]
    fn session_expires_after_max() {
        let tmp = tempfile::tempdir().unwrap();
        let s = BrowserSession::prepare(tmp.path(), "op_b", 100, 1800).unwrap();
        assert!(!s.is_expired(1000)); // 900s elapsed
        assert!(s.is_expired(100 + 1800));
    }
}
