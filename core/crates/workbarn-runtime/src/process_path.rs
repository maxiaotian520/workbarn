use std::collections::HashSet;
use std::ffi::OsString;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::OnceLock;
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// Budget for the login-shell PATH probe, covering both reading the output
/// and waiting for the shell to exit.
const LOGIN_SHELL_PATH_TIMEOUT: Duration = Duration::from_secs(3);
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(5);

/// Tool directories under the home directory, in lookup order.
const HOME_TOOL_DIRS: [&[&str]; 7] = [
    &[".cargo", "bin"],
    &["go", "bin"],
    &[".deno", "bin"],
    &[".bun", "bin"],
    &[".local", "bin"],
    &[".volta", "bin"],
    &[".mimocode", "bin"],
];

static PROBE_REPORT: OnceLock<ShellProbeReport> = OnceLock::new();

/// Outcome of the login-shell PATH probe.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellProbeStatus {
    Ok,
    Skipped,
    SpawnFailed,
    TimedOut,
    Unusable,
}

impl ShellProbeStatus {
    /// Stable identifier used in log fields.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Skipped => "skipped",
            Self::SpawnFailed => "spawn_failed",
            Self::TimedOut => "timed_out",
            Self::Unusable => "unusable",
        }
    }
}

/// What happened during the login-shell PATH probe. Deliberately carries no
/// PATH content so it is safe to log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShellProbeReport {
    pub status: ShellProbeStatus,
    pub elapsed_ms: u64,
}

/// Merges the login shell's PATH, the current PATH and well-known tool
/// directories, stores the result in this process's `PATH` and returns it.
///
/// A backend launched from a desktop icon does not inherit the PATH the user
/// sees in a terminal; this is what lets it find their command-line tools.
///
/// # Safety
///
/// Modifies the process environment. Must be called while no other thread
/// exists (in practice: at the top of `main`, before any runtime is built).
pub unsafe fn enhance_process_path() -> String {
    let (login_path, report) = probe_login_shell_path();
    // Only the first probe is kept; it is replayed once logging is up.
    let _ = PROBE_REPORT.set(report);

    let current = std::env::var("PATH").unwrap_or_default();
    let extra = extra_tool_dirs(dirs::home_dir().as_deref(), &|name| std::env::var_os(name), cfg!(windows));
    let merged = merge_path_lists(login_path.as_deref().unwrap_or_default(), &current, &extra);

    // SAFETY: the caller guarantees that no other thread is running.
    unsafe { std::env::set_var("PATH", &merged) };
    merged.to_string_lossy().into_owned()
}

/// The report of the probe run by [`enhance_process_path`], if it has run.
pub fn login_shell_probe_report() -> Option<ShellProbeReport> {
    PROBE_REPORT.get().copied()
}

/// The user's login shell, when it is known and usable for probing.
pub(crate) fn login_shell() -> Option<PathBuf> {
    if !cfg!(unix) {
        return None;
    }
    login_shell_from(std::env::var_os("SHELL"))
}

fn login_shell_from(value: Option<OsString>) -> Option<PathBuf> {
    let shell = PathBuf::from(value?);
    shell.is_absolute().then_some(shell)
}

/// Joins the three sources in priority order, dropping empty entries and
/// keeping only the first occurrence of each directory. The login shell goes
/// first so the Node version the user picked in their terminal wins over
/// versions that are merely found by scanning.
fn merge_path_lists(login: &str, current: &str, extra: &[PathBuf]) -> OsString {
    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    let entries = std::env::split_paths(login)
        .chain(std::env::split_paths(current))
        .chain(extra.iter().cloned());
    for entry in entries {
        if entry.as_os_str().is_empty() {
            continue;
        }
        // Entries are compared verbatim: no case folding, no symlink resolution.
        if seen.insert(entry.as_os_str().to_owned()) {
            merged.push(entry);
        }
    }
    std::env::join_paths(merged).unwrap_or_default()
}

fn join_segments(base: &Path, segments: &[&str]) -> PathBuf {
    let mut path = base.to_path_buf();
    path.extend(segments);
    path
}

/// Existing directories where developer tools commonly live but which a
/// desktop-launched process may not have on its PATH.
fn extra_tool_dirs(home: Option<&Path>, env: &dyn Fn(&str) -> Option<OsString>, windows: bool) -> Vec<PathBuf> {
    let mut candidates = Vec::new();

    if let Some(home) = home {
        candidates.extend(HOME_TOOL_DIRS.iter().map(|segments| join_segments(home, segments)));
        candidates.extend(nvm_bin_dirs(home));
    }

    if windows {
        let dir = |name: &str| env(name).filter(|value| !value.is_empty()).map(PathBuf::from);
        if let Some(app_data) = dir("APPDATA") {
            candidates.push(app_data.join("npm"));
        }
        if let Some(local) = dir("LOCALAPPDATA") {
            let tools: [&[&str]; 5] = [
                &["pnpm"],
                &["fnm_multishells"],
                &["Microsoft", "WinGet", "Links"],
                &["Yarn", "bin"],
                &["omp"],
            ];
            candidates.extend(tools.iter().map(|segments| join_segments(&local, segments)));
        }
        if let Some(program_files) = dir("ProgramFiles") {
            let tools: [&[&str]; 3] = [&["Git", "cmd"], &["Git", "bin"], &["nodejs"]];
            candidates.extend(tools.iter().map(|segments| join_segments(&program_files, segments)));
        }
        if let Some(program_files_x86) = dir("ProgramFiles(x86)") {
            candidates.push(program_files_x86.join("nodejs"));
        }
        match dir("SCOOP") {
            Some(scoop) => candidates.push(scoop.join("shims")),
            None => candidates.extend(home.map(|home| join_segments(home, &["scoop", "shims"]))),
        }
    }

    candidates.retain(|dir| dir.is_dir());
    candidates
}

/// `bin` directories of every nvm-installed Node, newest-looking first.
fn nvm_bin_dirs(home: &Path) -> Vec<PathBuf> {
    let versions = join_segments(home, &[".nvm", "versions", "node"]);
    let Ok(entries) = std::fs::read_dir(versions) else {
        return Vec::new();
    };
    let mut bins: Vec<PathBuf> = entries.flatten().map(|entry| entry.path().join("bin")).collect();
    bins.sort();
    bins.reverse();
    bins
}

fn probe_login_shell_path() -> (Option<String>, ShellProbeReport) {
    let skipped = ShellProbeReport {
        status: ShellProbeStatus::Skipped,
        elapsed_ms: 0,
    };
    if !cfg!(unix) {
        return (None, skipped);
    }

    let started = Instant::now();
    let (path, status) = match login_shell() {
        None => (None, ShellProbeStatus::Skipped),
        Some(shell) => {
            let mut command = Command::new(shell);
            command.args(["-l", "-i", "-c", r#"printf %s "$PATH""#]);
            run_path_probe(command, LOGIN_SHELL_PATH_TIMEOUT)
        }
    };
    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    (path, ShellProbeReport { status, elapsed_ms })
}

/// Runs `command` and returns its trimmed stdout, giving up after `limit`.
///
/// An interactive login shell runs the user's startup files, and anything
/// they leave in the background (ssh-agent and friends) inherits the stdout
/// pipe and keeps it open forever. So the pipe is drained on a helper thread
/// and this thread only ever waits with a deadline. Draining cannot be
/// postponed until after the exit either: a long PATH would fill the pipe
/// buffer and block the shell.
fn run_path_probe(mut command: Command, limit: Duration) -> (Option<String>, ShellProbeStatus) {
    let deadline = Instant::now() + limit;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let Ok(mut child) = command.spawn() else {
        return (None, ShellProbeStatus::SpawnFailed);
    };
    let Some(mut stdout) = child.stdout.take() else {
        reap(&mut child);
        return (None, ShellProbeStatus::SpawnFailed);
    };

    let (sender, receiver) = mpsc::channel::<io::Result<Vec<u8>>>();
    let reader = std::thread::Builder::new()
        .name("login-shell-path-probe".to_owned())
        .spawn(move || {
            let mut bytes = Vec::new();
            let result = stdout.read_to_end(&mut bytes).map(|_| bytes);
            // The receiver is gone after a timeout; nothing to do then.
            let _ = sender.send(result);
        });
    if reader.is_err() {
        reap(&mut child);
        return (None, ShellProbeStatus::SpawnFailed);
    }

    // On timeout the reader thread is left behind; it ends when the pipe closes.
    let Ok(read) = receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())) else {
        reap(&mut child);
        return (None, ShellProbeStatus::TimedOut);
    };
    let exit = match wait_until(&mut child, deadline) {
        Ok(Some(exit)) => exit,
        Ok(None) => {
            reap(&mut child);
            return (None, ShellProbeStatus::TimedOut);
        }
        Err(_) => {
            reap(&mut child);
            return (None, ShellProbeStatus::Unusable);
        }
    };

    let Ok(bytes) = read else {
        return (None, ShellProbeStatus::Unusable);
    };
    let text = String::from_utf8_lossy(&bytes);
    let text = text.trim();
    if !exit.success() || text.is_empty() {
        return (None, ShellProbeStatus::Unusable);
    }
    (Some(text.to_owned()), ShellProbeStatus::Ok)
}

fn wait_until(child: &mut Child, deadline: Instant) -> io::Result<Option<ExitStatus>> {
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        if Instant::now() >= deadline {
            return Ok(None);
        }
        std::thread::sleep(EXIT_POLL_INTERVAL);
    }
}

/// Kills and waits, so no zombie is left behind on any return path.
fn reap(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(dirs: &[&str]) -> String {
        std::env::join_paths(dirs).unwrap().into_string().unwrap()
    }

    fn no_env(_: &str) -> Option<OsString> {
        None
    }

    #[test]
    fn login_shell_entries_come_first_then_current_then_extra() {
        let merged = merge_path_lists(&list(&["/b", "/d"]), &list(&["/a", "/b", "/c"]), &[PathBuf::from("/e")]);

        assert_eq!(merged, OsString::from(list(&["/b", "/d", "/a", "/c", "/e"])));
    }

    #[test]
    fn the_login_shell_node_version_stays_ahead_of_newer_scanned_ones() {
        let chosen = "/home/u/.nvm/versions/node/v18.0.0/bin";
        let newer = "/home/u/.nvm/versions/node/v22.0.0/bin";

        let merged = merge_path_lists(&list(&[chosen, "/usr/bin"]), &list(&["/usr/bin"]), &[PathBuf::from(newer)]);

        assert_eq!(merged, OsString::from(list(&[chosen, "/usr/bin", newer])));
    }

    #[test]
    fn empty_entries_are_dropped() {
        let separator = if cfg!(windows) { ';' } else { ':' };
        let current = format!("{separator}/a{separator}{separator}/b{separator}");

        assert_eq!(merge_path_lists("", &current, &[]), OsString::from(list(&["/a", "/b"])));
        assert_eq!(merge_path_lists("", "", &[]), OsString::new());
        assert_eq!(merge_path_lists("", &separator.to_string(), &[PathBuf::new()]), OsString::new());
    }

    #[test]
    fn only_existing_tool_directories_are_listed() {
        let home = tempfile::tempdir().unwrap();
        let existing = [
            join_segments(home.path(), &[".cargo", "bin"]),
            join_segments(home.path(), &[".bun", "bin"]),
            join_segments(home.path(), &[".mimocode", "bin"]),
        ];
        let nvm_old = join_segments(home.path(), &[".nvm", "versions", "node", "v18.20.0", "bin"]);
        let nvm_new = join_segments(home.path(), &[".nvm", "versions", "node", "v22.3.0", "bin"]);
        for dir in existing.iter().chain([&nvm_old, &nvm_new]) {
            std::fs::create_dir_all(dir).unwrap();
        }
        // A version directory without `bin` is not a tool directory.
        std::fs::create_dir_all(join_segments(home.path(), &[".nvm", "versions", "node", "v20.0.0"])).unwrap();

        let dirs = extra_tool_dirs(Some(home.path()), &no_env, false);

        let mut expected = existing.to_vec();
        expected.extend([nvm_new, nvm_old]);
        assert_eq!(dirs, expected);
    }

    #[test]
    fn a_missing_home_directory_is_tolerated() {
        assert!(extra_tool_dirs(None, &no_env, false).is_empty());
        assert!(extra_tool_dirs(None, &no_env, true).is_empty());
    }

    #[test]
    fn windows_tool_directories_follow_the_home_ones() {
        let home = tempfile::tempdir().unwrap();
        let roaming = tempfile::tempdir().unwrap();
        let local = tempfile::tempdir().unwrap();
        let program_files = tempfile::tempdir().unwrap();
        let cargo = join_segments(home.path(), &[".cargo", "bin"]);
        let npm = roaming.path().join("npm");
        let winget = join_segments(local.path(), &["Microsoft", "WinGet", "Links"]);
        let git = join_segments(program_files.path(), &["Git", "cmd"]);
        let scoop = join_segments(home.path(), &["scoop", "shims"]);
        for dir in [&cargo, &npm, &winget, &git, &scoop] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let env = |name: &str| match name {
            "APPDATA" => Some(roaming.path().as_os_str().to_owned()),
            "LOCALAPPDATA" => Some(local.path().as_os_str().to_owned()),
            "ProgramFiles" => Some(program_files.path().as_os_str().to_owned()),
            "SCOOP" => Some(OsString::new()),
            _ => None,
        };

        assert_eq!(extra_tool_dirs(Some(home.path()), &env, true), vec![cargo.clone(), npm, winget, git, scoop]);
        assert_eq!(extra_tool_dirs(Some(home.path()), &env, false), vec![cargo]);
    }

    #[test]
    fn a_configured_scoop_root_replaces_the_home_fallback() {
        let home = tempfile::tempdir().unwrap();
        let scoop = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(join_segments(home.path(), &["scoop", "shims"])).unwrap();
        std::fs::create_dir_all(scoop.path().join("shims")).unwrap();
        let env = |name: &str| (name == "SCOOP").then(|| scoop.path().as_os_str().to_owned());

        assert_eq!(extra_tool_dirs(Some(home.path()), &env, true), vec![scoop.path().join("shims")]);
    }

    #[test]
    fn status_names_are_stable() {
        assert_eq!(ShellProbeStatus::Ok.as_str(), "ok");
        assert_eq!(ShellProbeStatus::Skipped.as_str(), "skipped");
        assert_eq!(ShellProbeStatus::SpawnFailed.as_str(), "spawn_failed");
        assert_eq!(ShellProbeStatus::TimedOut.as_str(), "timed_out");
        assert_eq!(ShellProbeStatus::Unusable.as_str(), "unusable");
    }

    #[test]
    fn only_absolute_shells_are_probed() {
        assert_eq!(login_shell_from(None), None);
        assert_eq!(login_shell_from(Some(OsString::from("sh"))), None);
        assert_eq!(login_shell_from(Some(OsString::new())), None);

        let absolute = if cfg!(windows) { r"C:\bin\sh" } else { "/bin/sh" };
        assert_eq!(login_shell_from(Some(OsString::from(absolute))), Some(PathBuf::from(absolute)));
    }

    #[test]
    fn a_program_that_cannot_start_reports_spawn_failed() {
        let command = Command::new("workbarn-no-such-command-5d0c1e");

        assert_eq!(run_path_probe(command, Duration::from_secs(5)), (None, ShellProbeStatus::SpawnFailed));
    }

    #[cfg(windows)]
    mod windows {
        use super::*;

        fn cmd(script: &str) -> Command {
            let mut command = Command::new("cmd");
            command.args(["/d", "/c", script]);
            command
        }

        #[test]
        fn output_is_trimmed_and_exit_status_is_checked() {
            let (path, status) = run_path_probe(cmd("echo   C:\\tools  "), Duration::from_secs(20));
            assert_eq!(status, ShellProbeStatus::Ok);
            assert_eq!(path.as_deref(), Some(r"C:\tools"));

            assert_eq!(run_path_probe(cmd("exit 3"), Duration::from_secs(20)), (None, ShellProbeStatus::Unusable));
            assert_eq!(run_path_probe(cmd("rem"), Duration::from_secs(20)), (None, ShellProbeStatus::Unusable));
        }

        #[test]
        fn a_probe_that_outlives_the_limit_times_out() {
            let mut command = Command::new("ping");
            command.args(["-n", "30", "127.0.0.1"]);
            let started = Instant::now();

            let outcome = run_path_probe(command, Duration::from_millis(500));

            assert_eq!(outcome, (None, ShellProbeStatus::TimedOut));
            assert!(started.elapsed() < Duration::from_secs(10));
        }
    }

    #[cfg(unix)]
    mod unix {
        use super::*;

        fn sh(script: &str) -> Command {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", script]);
            command
        }

        #[test]
        fn a_posix_shell_reports_a_path() {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", r#"printf %s "$PATH""#]);

            let (path, status) = run_path_probe(command, Duration::from_secs(20));

            assert_eq!(status, ShellProbeStatus::Ok);
            assert!(!path.unwrap().is_empty());
        }

        #[test]
        fn a_lingering_background_process_cannot_hang_the_probe() {
            // The shell exits at once, but `sleep` keeps the stdout pipe open.
            let started = Instant::now();

            let outcome = run_path_probe(sh("printf /usr/bin; sleep 20 &"), Duration::from_millis(500));

            assert_eq!(outcome, (None, ShellProbeStatus::TimedOut));
            assert!(started.elapsed() < Duration::from_secs(10));
        }

        #[test]
        fn a_shell_that_closes_stdout_but_keeps_running_times_out() {
            let started = Instant::now();

            let outcome = run_path_probe(sh("printf /usr/bin; exec >&-; sleep 20"), Duration::from_millis(500));

            assert_eq!(outcome, (None, ShellProbeStatus::TimedOut));
            assert!(started.elapsed() < Duration::from_secs(10));
        }

        #[test]
        fn output_larger_than_the_pipe_buffer_is_read_completely() {
            let script = "i=0; while [ $i -lt 3000 ]; do printf '/opt/tool-directory-%046d:' $i; i=$((i+1)); done";

            let (path, status) = run_path_probe(sh(script), Duration::from_secs(30));

            assert_eq!(status, ShellProbeStatus::Ok);
            let path = path.unwrap();
            assert!(path.len() > 128 * 1024, "only {} bytes", path.len());
            assert!(path.starts_with("/opt/tool-directory-"));
            assert!(path.ends_with("2999:"));
        }

        #[test]
        fn output_is_trimmed() {
            let (path, status) = run_path_probe(sh(r"printf '\n  /usr/bin:/bin \n\n'"), Duration::from_secs(20));

            assert_eq!(status, ShellProbeStatus::Ok);
            assert_eq!(path.as_deref(), Some("/usr/bin:/bin"));
        }

        #[test]
        fn failures_and_empty_output_are_unusable() {
            assert_eq!(
                run_path_probe(sh("printf /usr/bin; exit 3"), Duration::from_secs(20)),
                (None, ShellProbeStatus::Unusable)
            );
            assert_eq!(run_path_probe(sh("printf '  \n'"), Duration::from_secs(20)), (None, ShellProbeStatus::Unusable));
        }
    }
}
