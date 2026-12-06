use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};

use tokio::process::{Child, Command};

use crate::command_lookup::resolve_command_path;
use crate::runtime_command::ResolvedCommand;

/// Variables that describe this process (debugger settings, the "running
/// inside Claude Code" marker) and must not reach child processes.
pub(crate) const STRIPPED_ENV: [&str; 4] = ["NODE_OPTIONS", "NODE_INSPECT", "NODE_DEBUG", "CLAUDECODE"];

/// A thin wrapper around [`tokio::process::Command`] that applies the
/// process-wide spawn policy: environment scrubbing, kill-on-drop, a dedicated
/// process group on Unix and script wrapping on Windows.
pub struct Builder {
    command: Command,
}

impl Builder {
    /// For long-running children whose stdio the caller manages itself.
    pub fn new<S: AsRef<OsStr>>(program: S) -> Self {
        Self::prepare(&resolve_program(program.as_ref()))
    }

    /// For short commands whose output is read back: no stdin, piped output,
    /// colour and terminal features disabled.
    pub fn clean_cli<S: AsRef<OsStr>>(program: S) -> Self {
        let mut builder = Self::prepare(&resolve_program(program.as_ref()));
        builder
            .command
            .env("NO_COLOR", "1")
            .env("TERM", "dumb")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        builder
    }

    /// For a command that has already been resolved; the program is used as is.
    pub fn from_resolved(resolved: &ResolvedCommand) -> Self {
        let mut builder = Self::prepare(resolved.program.as_os_str());
        builder.command.args(&resolved.args_prefix);
        builder
            .command
            .envs(resolved.env.iter().map(|(key, value)| (key, value)));
        builder
    }

    fn prepare(program: &OsStr) -> Self {
        let plan = plan_launch(program, cfg!(windows));
        let mut command = Command::new(&plan.program);
        command.args(&plan.leading_args);
        command.kill_on_drop(true);
        for name in STRIPPED_ENV {
            command.env_remove(name);
        }
        // The child leads its own process group (pgid == pid), which is what
        // `kill_process_tree` and the process supervisors signal.
        #[cfg(unix)]
        command.process_group(0);
        Self { command }
    }

    pub fn arg<S: AsRef<OsStr>>(&mut self, arg: S) -> &mut Self {
        self.command.arg(arg);
        self
    }

    pub fn args<I, S>(&mut self, args: I) -> &mut Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        self.command.args(args);
        self
    }

    pub fn env<K, V>(&mut self, key: K, val: V) -> &mut Self
    where
        K: AsRef<OsStr>,
        V: AsRef<OsStr>,
    {
        self.command.env(key, val);
        self
    }

    pub fn envs<I, K, V>(&mut self, vars: I) -> &mut Self
    where
        I: IntoIterator<Item = (K, V)>,
        K: AsRef<OsStr>,
        V: AsRef<OsStr>,
    {
        self.command.envs(vars);
        self
    }

    pub fn env_clear(&mut self) -> &mut Self {
        self.command.env_clear();
        self
    }

    pub fn current_dir<P: AsRef<Path>>(&mut self, dir: P) -> &mut Self {
        self.command.current_dir(dir);
        self
    }

    pub fn stdin<T: Into<Stdio>>(&mut self, cfg: T) -> &mut Self {
        self.command.stdin(cfg);
        self
    }

    pub fn stdout<T: Into<Stdio>>(&mut self, cfg: T) -> &mut Self {
        self.command.stdout(cfg);
        self
    }

    pub fn stderr<T: Into<Stdio>>(&mut self, cfg: T) -> &mut Self {
        self.command.stderr(cfg);
        self
    }

    pub fn spawn(mut self) -> io::Result<Child> {
        self.command.spawn()
    }

    pub async fn output(mut self) -> io::Result<Output> {
        self.command.output().await
    }
}

/// Bare program names are resolved through `PATH` up front; anything that
/// looks like a path (or is not valid Unicode) is passed through untouched.
/// A missing program surfaces later, as the spawn error.
fn resolve_program(program: &OsStr) -> OsString {
    match program.to_str() {
        Some(name) if !name.is_empty() && !name.contains(['/', '\\']) => resolve_command_path(name)
            .map(PathBuf::into_os_string)
            .unwrap_or_else(|| program.to_owned()),
        _ => program.to_owned(),
    }
}

#[derive(Debug, PartialEq, Eq)]
struct LaunchPlan {
    program: OsString,
    leading_args: Vec<OsString>,
}

/// Decides what is actually executed for `program`. Script files cannot be
/// started directly on Windows, so they are handed to their interpreter.
fn plan_launch(program: &OsStr, wrap_scripts: bool) -> LaunchPlan {
    if wrap_scripts {
        let extension = Path::new(program)
            .extension()
            .and_then(OsStr::to_str)
            .map(str::to_ascii_lowercase);
        match extension.as_deref() {
            Some("ps1") => {
                return LaunchPlan {
                    program: "powershell".into(),
                    leading_args: vec!["-ExecutionPolicy".into(), "Bypass".into(), "-File".into(), program.to_owned()],
                };
            }
            Some("cmd" | "bat") => {
                return LaunchPlan {
                    program: "cmd".into(),
                    leading_args: vec!["/d".into(), "/c".into(), program.to_owned()],
                };
            }
            _ => {}
        }
    }
    LaunchPlan {
        program: program.to_owned(),
        leading_args: Vec::new(),
    }
}

/// Force-kills `child` together with all of its descendants, then reaps the
/// direct child. The child must have been spawned through [`Builder`].
pub async fn kill_process_tree(child: &mut Child) -> io::Result<()> {
    let Some(pid) = child.id() else {
        // Already reaped; defer to tokio for the answer.
        return child.kill().await;
    };

    #[cfg(unix)]
    kill_process_group(child, pid)?;
    #[cfg(windows)]
    taskkill_tree(pid).await?;
    #[cfg(not(any(unix, windows)))]
    {
        let _ = pid;
        child.start_kill()?;
    }

    child.wait().await.map(|_| ())
}

#[cfg(unix)]
fn kill_process_group(child: &mut Child, pid: u32) -> io::Result<()> {
    let pid = match libc::pid_t::try_from(pid) {
        Ok(pid) if pid > 1 => pid,
        // Never signal group 0 or 1: that would hit this process or init.
        _ => return child.start_kill(),
    };

    // SAFETY: `kill` only takes plain integers and has no memory-safety
    // preconditions.
    if unsafe { libc::kill(-pid, libc::SIGKILL) } == 0 {
        return Ok(());
    }
    let group_error = io::Error::last_os_error();
    match group_error.raw_os_error() {
        // No such group, or (macOS) a group that only holds a zombie: fall
        // back to the process itself.
        Some(libc::ESRCH) | Some(libc::EPERM) => {}
        _ => return Err(group_error),
    }

    // SAFETY: as above.
    if unsafe { libc::kill(pid, libc::SIGKILL) } == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(libc::ESRCH) {
        Ok(())
    } else {
        Err(error)
    }
}

#[cfg(windows)]
async fn taskkill_tree(pid: u32) -> io::Result<()> {
    /// `taskkill` exit code for "no such process".
    const PROCESS_NOT_FOUND: i32 = 128;

    let mut taskkill = Builder::clean_cli("taskkill");
    taskkill.args(["/F", "/T", "/PID"]).arg(pid.to_string());
    let output = taskkill.output().await?;
    match output.status.code() {
        Some(0) | Some(PROCESS_NOT_FOUND) => Ok(()),
        code => Err(io::Error::other(format!(
            "taskkill failed for pid {pid} (exit {code:?}): {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os(values: &[&str]) -> Vec<OsString> {
        values.iter().map(OsString::from).collect()
    }

    fn full_args(plan: &LaunchPlan, extra: &[&str]) -> Vec<OsString> {
        plan.leading_args.iter().cloned().chain(os(extra)).collect()
    }

    #[test]
    fn powershell_scripts_run_through_powershell() {
        let script = OsStr::new(r"C:\tools\agent.ps1");
        let plan = plan_launch(script, true);

        assert_eq!(plan.program, OsString::from("powershell"));
        assert_eq!(
            full_args(&plan, &["--print", "hello"]),
            os(&["-ExecutionPolicy", "Bypass", "-File", r"C:\tools\agent.ps1", "--print", "hello"])
        );
    }

    #[test]
    fn batch_scripts_run_through_cmd() {
        for script in [r"C:\tools\agent.cmd", r"C:\tools\agent.bat", r"C:\tools\AGENT.CMD", r"C:\tools\agent.BAT"] {
            let plan = plan_launch(OsStr::new(script), true);

            assert_eq!(plan.program, OsString::from("cmd"), "{script}");
            assert_eq!(full_args(&plan, &["run", "task"]), os(&["/d", "/c", script, "run", "task"]));
        }
    }

    #[test]
    fn other_programs_and_other_platforms_are_not_wrapped() {
        for (program, wrap) in [("node.exe", true), ("agent", true), ("agent.cmd", false), ("agent.ps1", false)] {
            let plan = plan_launch(OsStr::new(program), wrap);
            assert_eq!(plan.program, OsString::from(program));
            assert!(plan.leading_args.is_empty());
        }
    }

    #[test]
    fn programs_that_look_like_paths_are_not_resolved() {
        for program in ["./tool", r"dir\tool", "/abs/tool", ""] {
            assert_eq!(resolve_program(OsStr::new(program)), OsString::from(program));
        }
        assert_eq!(
            resolve_program(OsStr::new("workbarn-no-such-command-5d0c1e")),
            OsString::from("workbarn-no-such-command-5d0c1e")
        );
    }

    #[test]
    fn builder_and_its_futures_are_send() {
        fn assert_send<T: Send>(_: &T) {}

        let builder = Builder::new("workbarn-no-such-command-5d0c1e");
        assert_send(&builder);
        let output = builder.output();
        assert_send(&output);
    }
}
