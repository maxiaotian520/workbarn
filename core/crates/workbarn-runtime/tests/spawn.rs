//! Spawning through `Builder` and killing process trees, against real child
//! processes. The parent environment is prepared once, before any child is
//! started, and never changed afterwards.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Once;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use workbarn_runtime::{Builder, ResolvedCommand, kill_process_tree};

const PARENT_ONLY: &str = "WORKBARN_SPAWN_TEST_PARENT_ONLY";
const PIPE_CLOSE_TIMEOUT: Duration = Duration::from_secs(15);

fn prepare_parent_environment() {
    static PREPARE: Once = Once::new();
    PREPARE.call_once(|| {
        // SAFETY: every test calls this first and blocks here until it is
        // done, so nothing reads or writes the environment concurrently.
        unsafe {
            std::env::set_var("NODE_OPTIONS", "--parent-node-options");
            std::env::set_var("NODE_INSPECT", "parent-inspect");
            std::env::set_var("NODE_DEBUG", "parent-debug");
            std::env::set_var("CLAUDECODE", "parent-claudecode");
            std::env::set_var(PARENT_ONLY, "1");
            std::env::remove_var("NO_COLOR");
            std::env::remove_var("TERM");
        }
    });
}

/// A script and how to start it: through `/bin/sh` on Unix, and as a `.cmd`
/// file (which `Builder` hands to `cmd`) on Windows.
struct Script {
    program: PathBuf,
    args: Vec<OsString>,
}

impl Script {
    fn new(dir: &Path, name: &str, unix: &str, windows: &str) -> Self {
        if cfg!(windows) {
            let path = dir.join(format!("{name}.cmd"));
            std::fs::write(&path, format!("@echo off\r\n{}\r\n", windows.replace('\n', "\r\n"))).unwrap();
            Self {
                program: path,
                args: Vec::new(),
            }
        } else {
            let path = dir.join(format!("{name}.sh"));
            std::fs::write(&path, format!("{unix}\n")).unwrap();
            Self {
                program: PathBuf::from("/bin/sh"),
                args: vec![path.into_os_string()],
            }
        }
    }

    fn builder(&self, clean: bool) -> Builder {
        let mut builder = if clean {
            Builder::clean_cli(&self.program)
        } else {
            Builder::new(&self.program)
        };
        builder.args(&self.args);
        builder
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_owned()
}

/// A process that runs for a long time, prints to stdout and starts no children.
fn long_running() -> Builder {
    let mut builder;
    if cfg!(windows) {
        builder = Builder::new("ping");
        builder.args(["-n", "120", "127.0.0.1"]);
    } else {
        builder = Builder::new("sleep");
        builder.arg("120");
    }
    builder.stdin(Stdio::null()).stdout(Stdio::piped());
    builder
}

/// Resolves once every process holding the write end of `pipe` is gone.
async fn closed_within_timeout<R: tokio::io::AsyncRead + Unpin>(mut pipe: R) -> bool {
    let mut sink = Vec::new();
    tokio::time::timeout(PIPE_CLOSE_TIMEOUT, pipe.read_to_end(&mut sink))
        .await
        .is_ok()
}

#[tokio::test]
async fn debugger_and_marker_variables_are_not_inherited() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    let script = Script::new(
        dir.path(),
        "node-env",
        r#"printf '[%s][%s][%s][%s]' "$NODE_OPTIONS" "$NODE_INSPECT" "$NODE_DEBUG" "$CLAUDECODE""#,
        "echo [%NODE_OPTIONS%][%NODE_INSPECT%][%NODE_DEBUG%][%CLAUDECODE%]",
    );

    for clean in [false, true] {
        let mut builder = script.builder(clean);
        builder.stdout(Stdio::piped());
        let output = builder.output().await.unwrap();
        assert!(output.status.success());
        assert_eq!(text(&output.stdout), "[][][][]", "clean_cli = {clean}");
    }
}

#[tokio::test]
async fn clean_cli_disables_colour_and_terminal_features() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    let script = Script::new(
        dir.path(),
        "colour-env",
        r#"printf '[%s][%s]' "$NO_COLOR" "$TERM""#,
        "echo [%NO_COLOR%][%TERM%]",
    );

    let clean = script.builder(true).output().await.unwrap();
    assert_eq!(text(&clean.stdout), "[1][dumb]");

    let mut plain = script.builder(false);
    plain.stdout(Stdio::piped());
    let plain = plain.output().await.unwrap();
    assert_eq!(text(&plain.stdout), "[][]");
}

#[tokio::test]
async fn clean_cli_captures_output_and_provides_no_input() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    // Both scripts read stdin to its end before printing.
    let script = Script::new(
        dir.path(),
        "streams",
        "cat\necho out\necho err >&2",
        "findstr \"^\"\necho out\necho err 1>&2\nexit /b 0",
    );

    let output = tokio::time::timeout(Duration::from_secs(30), script.builder(true).output())
        .await
        .expect("stdin should be at end of file")
        .unwrap();

    assert!(output.status.success());
    assert_eq!(text(&output.stdout), "out");
    assert_eq!(text(&output.stderr), "err");
}

#[tokio::test]
async fn new_inherits_stdio_unless_configured() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    let script = Script::new(dir.path(), "hello", "echo hello", "echo hello");

    let mut builder = script.builder(false);
    builder.stdin(Stdio::null()).stdout(Stdio::piped());
    let output = builder.output().await.unwrap();

    assert_eq!(text(&output.stdout), "hello");
}

#[tokio::test]
async fn env_clear_drops_the_inherited_environment() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    let script = Script::new(dir.path(), "dump-env", "/usr/bin/env", "set");

    let mut builder = script.builder(false);
    builder
        .env_clear()
        .envs([("K", "V")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped());
    let output = builder.output().await.unwrap();

    let dump = text(&output.stdout);
    assert!(dump.lines().any(|line| line.trim() == "K=V"), "{dump}");
    assert!(!dump.contains(PARENT_ONLY), "{dump}");
    assert!(!dump.contains("NODE_DEBUG"), "{dump}");
}

#[tokio::test]
async fn later_settings_override_the_defaults() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    let work = dir.path().join("work");
    std::fs::create_dir(&work).unwrap();
    std::fs::write(work.join("marker.txt"), "").unwrap();
    let script = Script::new(
        dir.path(),
        "overrides",
        r#"printf '[%s][%s]' "$NODE_OPTIONS" "$EXTRA"; ls"#,
        "echo [%NODE_OPTIONS%][%EXTRA%]\ndir /b",
    );

    let mut builder = script.builder(true);
    builder
        .env("NODE_OPTIONS", "--explicit")
        .envs(vec![(OsString::from("EXTRA"), OsString::from("yes"))])
        .current_dir(&work);
    let output = builder.output().await.unwrap();

    let stdout = text(&output.stdout);
    assert!(stdout.starts_with("[--explicit][yes]"), "{stdout}");
    assert!(stdout.contains("marker.txt"), "{stdout}");
}

#[tokio::test]
async fn spawn_returns_a_running_child() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    let script = Script::new(dir.path(), "quick", "exit 0", "exit /b 0");

    let mut builder = script.builder(false);
    builder.stdin(Stdio::null()).stdout(Stdio::null());
    let mut child = builder.spawn().unwrap();

    assert!(child.id().is_some());
    assert!(child.wait().await.unwrap().success());
}

#[tokio::test]
async fn a_missing_program_fails_at_spawn_time() {
    prepare_parent_environment();

    for clean in [false, true] {
        let name = "workbarn-no-such-program-5d0c1e";
        let builder = if clean { Builder::clean_cli(name) } else { Builder::new(name) };
        let error = builder.spawn().unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
    }

    let error = Builder::clean_cli("workbarn-no-such-program-5d0c1e")
        .output()
        .await
        .unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
}

#[tokio::test]
async fn resolved_commands_keep_their_prefix_and_environment() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    let script = Script::new(
        dir.path(),
        "resolved",
        r#"printf '[%s][%s][%s][%s]' "$1" "$2" "$NO_COLOR" "$NODE_OPTIONS""#,
        "echo [%1][%2][%NO_COLOR%][%NODE_OPTIONS%]",
    );
    let mut args_prefix = script.args.clone();
    args_prefix.push("hello".into());
    let resolved = ResolvedCommand {
        program: script.program.clone(),
        args_prefix,
        env: vec![
            ("NO_COLOR".into(), "1".into()),
            ("NODE_OPTIONS".into(), "--from-resolved".into()),
        ],
    };

    let mut builder = Builder::from_resolved(&resolved);
    builder.arg("x").stdin(Stdio::null()).stdout(Stdio::piped());
    let output = builder.output().await.unwrap();

    // The resolved environment is applied after the scrubbing.
    assert_eq!(text(&output.stdout), "[hello][x][1][--from-resolved]");
}

#[tokio::test]
async fn dropping_a_child_kills_it() {
    prepare_parent_environment();
    let mut child = long_running().spawn().unwrap();
    let stdout = child.stdout.take().unwrap();

    drop(child);

    assert!(closed_within_timeout(stdout).await, "the child kept running");
}

#[tokio::test]
async fn killing_a_reaped_child_does_not_panic() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    let script = Script::new(dir.path(), "quick", "exit 0", "exit /b 0");
    let mut builder = script.builder(false);
    builder.stdin(Stdio::null()).stdout(Stdio::null());
    let mut child = builder.spawn().unwrap();
    child.wait().await.unwrap();
    assert!(child.id().is_none());

    // Either outcome is acceptable; callers ignore it.
    let _ = kill_process_tree(&mut child).await;
}

#[tokio::test]
async fn killing_an_exited_but_unreaped_child_succeeds() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    let script = Script::new(dir.path(), "done", "echo done", "echo done");
    let mut builder = script.builder(false);
    builder.stdin(Stdio::null()).stdout(Stdio::piped());
    let mut child = builder.spawn().unwrap();
    let stdout = child.stdout.take().unwrap();
    assert!(closed_within_timeout(stdout).await);
    tokio::time::sleep(Duration::from_millis(300)).await;

    kill_process_tree(&mut child).await.unwrap();

    assert!(child.id().is_none());
}

#[tokio::test]
async fn killing_a_tree_takes_the_descendants_with_it() {
    prepare_parent_environment();
    // A shell with a long-running child that shares its stdout.
    let mut builder;
    if cfg!(windows) {
        builder = Builder::new("cmd");
        builder.args(["/d", "/c", "echo started& ping -n 120 127.0.0.1"]);
    } else {
        builder = Builder::new("/bin/sh");
        builder.args(["-c", "sleep 120 & echo started; wait"]);
    }
    builder.stdin(Stdio::null()).stdout(Stdio::piped());
    let mut child = builder.spawn().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut first_line = String::new();
    stdout.read_line(&mut first_line).await.unwrap();
    assert_eq!(first_line.trim(), "started");

    kill_process_tree(&mut child).await.unwrap();

    assert!(child.id().is_none(), "the direct child was not reaped");
    // The pipe only closes once the grandchild is gone as well.
    assert!(closed_within_timeout(stdout).await, "a descendant survived");
}

#[cfg(unix)]
#[tokio::test]
async fn children_lead_their_own_process_group() {
    prepare_parent_environment();
    let mut child = long_running().spawn().unwrap();
    let pid = libc::pid_t::try_from(child.id().unwrap()).unwrap();

    // SAFETY: `getpgid` only reads process metadata.
    let group = unsafe { libc::getpgid(pid) };
    // SAFETY: as above.
    let own_group = unsafe { libc::getpgid(0) };

    assert_eq!(group, pid);
    assert_ne!(group, own_group);
    kill_process_tree(&mut child).await.unwrap();
}

#[cfg(windows)]
#[tokio::test]
async fn script_files_are_started_through_their_interpreter() {
    prepare_parent_environment();
    let dir = tempfile::tempdir().unwrap();
    let batch = dir.path().join("Tool.CMD");
    std::fs::write(&batch, "@echo off\r\necho [%1][%2]\r\n").unwrap();
    let powershell = dir.path().join("tool.ps1");
    std::fs::write(&powershell, "Write-Output \"[$($args[0])][$($args[1])]\"\r\n").unwrap();

    let mut builder = Builder::clean_cli(&batch);
    builder.args(["run", "task"]);
    assert_eq!(text(&builder.output().await.unwrap().stdout), "[run][task]");

    let mut builder = Builder::clean_cli(&powershell);
    builder.args(["--print", "hello"]);
    assert_eq!(text(&builder.output().await.unwrap().stdout), "[--print][hello]");
}
