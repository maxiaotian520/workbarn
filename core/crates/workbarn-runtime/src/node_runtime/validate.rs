//! Checks that a directory holds a working Node runtime by actually running
//! `node`, `npm` and `npx` from it. Running them every time is deliberate: a
//! runtime damaged by antivirus software or by the user is noticed at once.

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use super::error::NodeRuntimeError;
use super::platform::NodePlatform;
use super::progress::{NodeRuntimeFailureKind, NodeRuntimeProgress, Reporter, emit};
use super::{ResolvedNodeRuntime, RuntimeSource};
use crate::runtime_command::{NodeTool, ResolvedCommand};
use crate::spawn::Builder;

/// Pause after each failed `--version` attempt; the count is the attempt limit.
const VERSION_PROBE_BACKOFF: [Duration; 3] = [
    Duration::from_millis(250),
    Duration::from_millis(500),
    Duration::from_millis(1000),
];
const LOGGED_STDERR_CHARS: usize = 512;
const LOGGED_DIRECTORY_ENTRIES: usize = 20;

/// Where things live inside a runtime directory.
pub(crate) struct RuntimeLayout<'a> {
    platform: NodePlatform,
    root: &'a Path,
}

impl<'a> RuntimeLayout<'a> {
    pub(crate) fn new(platform: NodePlatform, root: &'a Path) -> Self {
        Self { platform, root }
    }

    fn bin_dir(&self) -> PathBuf {
        if self.platform.windows {
            self.root.to_path_buf()
        } else {
            self.root.join("bin")
        }
    }

    pub(crate) fn node_executable(&self) -> PathBuf {
        self.bin_dir()
            .join(if self.platform.windows { "node.exe" } else { "node" })
    }

    fn cache_dir(&self) -> PathBuf {
        self.root.join("cache")
    }

    fn global_prefix(&self) -> PathBuf {
        self.root.join("tools").join("global")
    }

    fn global_bin_dir(&self) -> PathBuf {
        if self.platform.windows {
            self.global_prefix()
        } else {
            self.global_prefix().join("bin")
        }
    }

    fn user_npmrc(&self) -> PathBuf {
        self.root.join("blank_user_npmrc")
    }

    fn global_npmrc(&self) -> PathBuf {
        self.root.join("blank_global_npmrc")
    }

    /// Creates the npm cache and global-install directories and resets the
    /// two blank npmrc files.
    fn prepare_support_files(&self) -> io::Result<()> {
        std::fs::create_dir_all(self.cache_dir())?;
        std::fs::create_dir_all(self.global_bin_dir())?;
        std::fs::write(self.user_npmrc(), b"")?;
        std::fs::write(self.global_npmrc(), b"")
    }

    /// Program and leading arguments that start `npm` or `npx`.
    pub(crate) fn package_tool_entry(&self, tool: NodeTool) -> Result<(PathBuf, Vec<OsString>), NodeRuntimeError> {
        let name = tool.name();
        let (launcher, cli_script) = if self.platform.windows {
            let script = self
                .root
                .join("node_modules")
                .join("npm")
                .join("bin")
                .join(format!("{name}-cli.js"));
            (self.root.join(format!("{name}.cmd")), script)
        } else {
            let script = self
                .root
                .join("lib")
                .join("node_modules")
                .join("npm")
                .join("bin")
                .join(format!("{name}-cli.js"));
            (self.bin_dir().join(name), script)
        };
        let through_node = || (self.node_executable(), vec![cli_script.clone().into_os_string()]);

        // Windows prefers running the script with node (no `cmd` in between);
        // elsewhere the launcher in `bin` is the canonical entry.
        let entry = if self.platform.windows {
            if cli_script.is_file() {
                Some(through_node())
            } else {
                launcher.is_file().then(|| (launcher.clone(), Vec::new()))
            }
        } else if launcher.is_file() {
            Some((launcher.clone(), Vec::new()))
        } else {
            cli_script.is_file().then(through_node)
        };
        entry.ok_or_else(|| {
            NodeRuntimeError::new(format!(
                "managed {name} entrypoint missing under {}",
                self.root.display()
            ))
        })
    }

    /// Environment that keeps npm and npx inside the runtime directory: no
    /// user configuration, private cache and global prefix.
    fn package_tool_env(&self) -> Result<Vec<(OsString, OsString)>, NodeRuntimeError> {
        let inherited = std::env::var_os("PATH").unwrap_or_default();
        let entries = [self.bin_dir(), self.global_bin_dir()]
            .into_iter()
            .chain(std::env::split_paths(&inherited));
        let path = std::env::join_paths(entries)
            .map_err(|error| NodeRuntimeError::new(format!("failed to build PATH: {error}")))?;
        Ok(vec![
            ("PATH".into(), path),
            ("npm_config_cache".into(), self.cache_dir().into_os_string()),
            ("npm_config_userconfig".into(), self.user_npmrc().into_os_string()),
            ("npm_config_globalconfig".into(), self.global_npmrc().into_os_string()),
            ("npm_config_prefix".into(), self.global_prefix().into_os_string()),
        ])
    }

    fn commands(&self) -> Result<[ResolvedCommand; 3], NodeRuntimeError> {
        let env = self.package_tool_env()?;
        let package_tool = |tool| -> Result<ResolvedCommand, NodeRuntimeError> {
            let (program, args_prefix) = self.package_tool_entry(tool)?;
            Ok(ResolvedCommand {
                program,
                args_prefix,
                env: env.clone(),
            })
        };
        let node = ResolvedCommand {
            program: self.node_executable(),
            args_prefix: Vec::new(),
            env: Vec::new(),
        };
        Ok([node, package_tool(NodeTool::Npm)?, package_tool(NodeTool::Npx)?])
    }
}

/// Validates the runtime directory `root` and returns the commands it provides.
///
/// A `Validating` update is sent up front; a `Failed` update follows only
/// when one of the tools does not answer `--version` properly.
pub(crate) async fn validate_runtime(
    platform: NodePlatform,
    root: &Path,
    reporter: Reporter<'_>,
) -> Result<ResolvedNodeRuntime, NodeRuntimeError> {
    emit(
        reporter,
        NodeRuntimeProgress::validating(format!("validating managed Node runtime under {}", root.display())),
    );

    if !root.is_dir() {
        return Err(NodeRuntimeError::new(format!(
            "managed node runtime directory missing: {}",
            root.display()
        )));
    }
    let layout = RuntimeLayout::new(platform, root);
    layout
        .prepare_support_files()
        .map_err(|error| NodeRuntimeError::io(&error))?;

    let node_executable = layout.node_executable();
    if !node_executable.is_file() {
        tracing::warn!(
            executable = %node_executable.display(),
            directory_contents = %describe_directory(node_executable.parent().unwrap_or(root)),
            "managed Node executable is missing"
        );
        return Err(NodeRuntimeError::new(format!(
            "managed node executable missing: {}",
            node_executable.display()
        )));
    }
    let [node, npm, npx] = layout.commands()?;

    let version = match probe_versions(&node, &npm, &npx).await {
        Ok(version) => version,
        Err(error) => {
            emit(
                reporter,
                NodeRuntimeProgress::failed(NodeRuntimeFailureKind::ValidationFailed, error.to_string(), None),
            );
            return Err(error);
        }
    };

    Ok(ResolvedNodeRuntime {
        root: root.to_path_buf(),
        version: version.to_string(),
        source: RuntimeSource::Managed,
        node,
        npm,
        npx,
    })
}

/// Runs the three tools in order, stopping at the first failure, and returns
/// the version reported by `node`.
async fn probe_versions(
    node: &ResolvedCommand,
    npm: &ResolvedCommand,
    npx: &ResolvedCommand,
) -> Result<semver::Version, NodeRuntimeError> {
    let version = probe_tool_version(NodeTool::Node, node).await?;
    probe_tool_version(NodeTool::Npm, npm).await?;
    probe_tool_version(NodeTool::Npx, npx).await?;
    Ok(version)
}

async fn probe_tool_version(tool: NodeTool, command: &ResolvedCommand) -> Result<semver::Version, NodeRuntimeError> {
    let attempts = VERSION_PROBE_BACKOFF.len();
    let mut last_error = None;
    for (attempt, backoff) in VERSION_PROBE_BACKOFF.into_iter().enumerate() {
        match run_version_command(tool.name(), command).await {
            Ok(version) => return Ok(version),
            Err(error) => {
                tracing::warn!(
                    tool = tool.name(),
                    attempt = attempt + 1,
                    attempts,
                    %error,
                    "managed Node runtime version probe failed"
                );
                last_error = Some(error);
                tokio::time::sleep(backoff).await;
            }
        }
    }
    Err(last_error.unwrap_or_else(|| NodeRuntimeError::new(format!("{} was not probed", tool.name()))))
}

/// Runs `<tool> --version` once. Process details (exit code, stderr, OS error
/// code) go to the log only: error messages are classified by keyword, so
/// text the tools control must stay out of them.
async fn run_version_command(tool: &str, command: &ResolvedCommand) -> Result<semver::Version, NodeRuntimeError> {
    let mut builder = Builder::from_resolved(command);
    builder
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = builder.output().await.map_err(|error| {
        tracing::warn!(
            tool,
            program = %command.program.display(),
            os_error = ?error.raw_os_error(),
            %error,
            "managed Node tool could not be started"
        );
        NodeRuntimeError::new(format!("{tool} failed to start: {error}"))
    })?;

    if !output.status.success() {
        tracing::warn!(
            tool,
            program = %command.program.display(),
            exit_code = ?output.status.code(),
            stderr = %summarize_stderr(&output.stderr),
            "managed Node tool exited with an error"
        );
        return Err(NodeRuntimeError::new(format!("{tool} exited with {}", output.status)));
    }
    parse_version_output(tool, &String::from_utf8_lossy(&output.stdout))
}

/// Finds the single line that is nothing but a version (`v` prefix allowed).
/// Unrelated banner lines are tolerated; `npm version 1.2.3` style lines are not.
fn parse_version_output(tool: &str, stdout: &str) -> Result<semver::Version, NodeRuntimeError> {
    let mut versions = stdout.lines().filter_map(|line| {
        let line = line.trim();
        semver::Version::parse(line.strip_prefix('v').unwrap_or(line)).ok()
    });
    match (versions.next(), versions.next()) {
        (Some(version), None) => Ok(version),
        (None, _) => Err(NodeRuntimeError::new(format!(
            "{tool} returned non-semver version output '{}'",
            stdout.trim()
        ))),
        (Some(_), Some(_)) => Err(NodeRuntimeError::new(format!(
            "{tool} returned ambiguous semver version output '{}'",
            stdout.trim()
        ))),
    }
}

/// Stderr squeezed onto one line and capped for logging.
fn summarize_stderr(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let total = line.chars().count();
    if total <= LOGGED_STDERR_CHARS {
        return line;
    }
    let head: String = line.chars().take(LOGGED_STDERR_CHARS).collect();
    format!("{head}... ({total} chars in total)")
}

/// A short listing of `directory` for the log.
fn describe_directory(directory: &Path) -> String {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return "<unreadable>".to_owned();
    };
    let mut names: Vec<String> = entries
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    let hidden = names.len().saturating_sub(LOGGED_DIRECTORY_ENTRIES);
    names.truncate(LOGGED_DIRECTORY_ENTRIES);
    let mut listing = names.join(", ");
    if hidden > 0 {
        listing.push_str(&format!(" (and {hidden} more)"));
    }
    listing
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;

    use super::*;
    use crate::node_runtime::NodeRuntimeProgressPhase as Phase;
    use crate::test_support::{FakeRuntime, LogCapture, PackageTool, Recorder, env_value};

    fn platform() -> NodePlatform {
        NodePlatform::current().expect("tests run on a supported platform")
    }

    #[test]
    fn version_output_must_contain_exactly_one_version_line() {
        let ok = |stdout: &str| parse_version_output("npm", stdout).unwrap().to_string();
        let err = |stdout: &str| parse_version_output("npm", stdout).unwrap_err().to_string();

        assert_eq!(ok("v24.11.0\r\n"), "24.11.0");
        assert_eq!(ok("11.6.1\n"), "11.6.1");
        assert_eq!(ok("npm warn something\nnotice: update available\n  11.6.1  \n"), "11.6.1");
        assert_eq!(
            err("npm version 11.6.1\n"),
            "npm returned non-semver version output 'npm version 11.6.1'"
        );
        assert_eq!(err(""), "npm returned non-semver version output ''");
        assert_eq!(err("vv1.2.3\n"), "npm returned non-semver version output 'vv1.2.3'");
        assert_eq!(
            err("11.6.1\n11.6.2\n"),
            "npm returned ambiguous semver version output '11.6.1\n11.6.2'"
        );
    }

    #[test]
    fn stderr_is_flattened_and_capped_for_the_log() {
        assert_eq!(summarize_stderr(b"  first line\r\n\tsecond   line\n"), "first line second line");

        let long = "x".repeat(600);
        let summary = summarize_stderr(long.as_bytes());
        assert_eq!(summary, format!("{}... (600 chars in total)", "x".repeat(512)));
    }

    #[test]
    fn directory_listings_are_sorted_and_capped() {
        let dir = tempfile::tempdir().unwrap();
        for index in 0..23 {
            std::fs::write(dir.path().join(format!("file-{index:02}")), "").unwrap();
        }

        let listing = describe_directory(dir.path());

        assert!(listing.starts_with("file-00, file-01, "));
        assert!(listing.ends_with("file-19 (and 3 more)"));
        assert_eq!(describe_directory(&dir.path().join("missing")), "<unreadable>");
    }

    #[test]
    fn unix_layout_prefers_the_launchers_in_bin() {
        let platform = NodePlatform::for_target("linux", "x86_64").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let layout = RuntimeLayout::new(platform, root);
        let cli_dir = root.join("lib").join("node_modules").join("npm").join("bin");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::create_dir_all(&cli_dir).unwrap();

        assert_eq!(
            layout.package_tool_entry(NodeTool::Npm).unwrap_err().to_string(),
            format!("managed npm entrypoint missing under {}", root.display())
        );

        std::fs::write(cli_dir.join("npx-cli.js"), "").unwrap();
        assert_eq!(
            layout.package_tool_entry(NodeTool::Npx).unwrap(),
            (
                root.join("bin").join("node"),
                vec![cli_dir.join("npx-cli.js").into_os_string()]
            )
        );

        std::fs::write(root.join("bin").join("npx"), "").unwrap();
        assert_eq!(
            layout.package_tool_entry(NodeTool::Npx).unwrap(),
            (root.join("bin").join("npx"), Vec::new())
        );
    }

    #[test]
    fn windows_layout_prefers_running_the_cli_script_with_node() {
        let platform = NodePlatform::for_target("windows", "x86_64").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let layout = RuntimeLayout::new(platform, root);
        let cli_dir = root.join("node_modules").join("npm").join("bin");
        std::fs::create_dir_all(&cli_dir).unwrap();

        assert_eq!(
            layout.package_tool_entry(NodeTool::Npx).unwrap_err().to_string(),
            format!("managed npx entrypoint missing under {}", root.display())
        );

        std::fs::write(root.join("npm.cmd"), "").unwrap();
        assert_eq!(
            layout.package_tool_entry(NodeTool::Npm).unwrap(),
            (root.join("npm.cmd"), Vec::new())
        );

        std::fs::write(cli_dir.join("npm-cli.js"), "").unwrap();
        assert_eq!(
            layout.package_tool_entry(NodeTool::Npm).unwrap(),
            (
                root.join("node.exe"),
                vec![cli_dir.join("npm-cli.js").into_os_string()]
            )
        );
    }

    #[tokio::test]
    async fn a_complete_runtime_validates_and_gets_its_support_files() {
        let fake = FakeRuntime::new(PackageTool::Working, PackageTool::Working);
        let root = fake.root();
        let layout = RuntimeLayout::new(platform(), root);
        let recorder = Recorder::default();
        std::fs::write(root.join("blank_user_npmrc"), "registry=https://example.invalid\n").unwrap();

        let runtime = validate_runtime(platform(), root, Some(&recorder)).await.unwrap();

        assert_eq!(runtime.root, root);
        assert_eq!(runtime.version, "24.11.0");
        assert_eq!(runtime.source, RuntimeSource::Managed);
        assert!(root.join("cache").is_dir());
        assert!(layout.global_bin_dir().is_dir());
        assert_eq!(std::fs::read(root.join("blank_user_npmrc")).unwrap(), b"");
        assert_eq!(std::fs::read(root.join("blank_global_npmrc")).unwrap(), b"");

        assert_eq!(runtime.node.program, layout.node_executable());
        assert!(runtime.node.args_prefix.is_empty());
        assert!(runtime.node.env.is_empty());

        for command in [&runtime.npm, &runtime.npx] {
            let names: Vec<&OsStr> = command.env.iter().map(|(name, _)| name.as_os_str()).collect();
            assert_eq!(
                names,
                [
                    "PATH",
                    "npm_config_cache",
                    "npm_config_userconfig",
                    "npm_config_globalconfig",
                    "npm_config_prefix"
                ]
            );
            assert_eq!(env_value(&command.env, "npm_config_cache"), root.join("cache"));
            assert_eq!(env_value(&command.env, "npm_config_userconfig"), root.join("blank_user_npmrc"));
            assert_eq!(env_value(&command.env, "npm_config_globalconfig"), root.join("blank_global_npmrc"));
            assert_eq!(env_value(&command.env, "npm_config_prefix"), root.join("tools").join("global"));
            let path = env_value(&command.env, "PATH");
            let mut entries = std::env::split_paths(&path);
            assert_eq!(entries.next(), Some(layout.bin_dir()));
            assert_eq!(entries.next(), Some(layout.global_bin_dir()));
        }
        assert_ne!(runtime.npm.program, runtime.npx.program);

        assert_eq!(recorder.phases(), vec![Phase::Validating]);
        assert_eq!(
            recorder.updates()[0].message,
            Some(format!("validating managed Node runtime under {}", root.display()))
        );
    }

    #[tokio::test]
    async fn a_missing_directory_is_reported_without_a_failed_update() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("absent");
        let recorder = Recorder::default();

        let error = validate_runtime(platform(), &root, Some(&recorder))
            .await
            .unwrap_err();

        assert_eq!(
            error.to_string(),
            format!("managed node runtime directory missing: {}", root.display())
        );
        assert_eq!(recorder.phases(), vec![Phase::Validating]);
        assert!(!root.exists());
    }

    #[tokio::test]
    async fn a_missing_node_executable_is_named_exactly() {
        let fake = FakeRuntime::without_node();
        let capture = LogCapture::start();

        let error = validate_runtime(platform(), fake.root(), None).await.unwrap_err();

        let executable = RuntimeLayout::new(platform(), fake.root()).node_executable();
        assert_eq!(
            error.to_string(),
            format!("managed node executable missing: {}", executable.display())
        );
        // The directory listing is for the log only.
        let npm_launcher = if cfg!(windows) { "npm.cmd" } else { "npm" };
        assert!(capture.contents().contains(npm_launcher));
        assert!(!error.to_string().contains(npm_launcher));
    }

    #[tokio::test]
    async fn a_missing_npm_entrypoint_is_an_error() {
        let fake = FakeRuntime::new(PackageTool::Missing, PackageTool::Working);
        let recorder = Recorder::default();

        let error = validate_runtime(platform(), fake.root(), Some(&recorder))
            .await
            .unwrap_err();

        assert_eq!(
            error.to_string(),
            format!("managed npm entrypoint missing under {}", fake.root().display())
        );
        assert_eq!(recorder.phases(), vec![Phase::Validating]);
    }

    #[tokio::test]
    async fn tool_failures_keep_stderr_out_of_the_error() {
        let fake = FakeRuntime::new(PackageTool::AlwaysFails, PackageTool::Working);
        let recorder = Recorder::default();
        let capture = LogCapture::start();

        let error = validate_runtime(platform(), fake.root(), Some(&recorder))
            .await
            .unwrap_err();

        let message = error.to_string();
        assert!(message.starts_with("npm exited with "), "{message}");
        assert!(message.contains("exit"), "{message}");
        assert!(!message.contains("unsupported"), "{message}");
        assert_eq!(fake.npm_calls(), 3);

        let log = capture.contents();
        assert!(log.contains("unsupported engine"), "{log}");
        assert!(log.contains("exit_code=Some(7)"), "{log}");

        assert_eq!(recorder.phases(), vec![Phase::Validating, Phase::Failed]);
        let failed = &recorder.updates()[1];
        assert_eq!(failed.failure_kind, Some(NodeRuntimeFailureKind::ValidationFailed));
        assert_eq!(failed.message.as_deref(), Some(message.as_str()));
        assert_eq!(failed.status_code, None);
    }

    #[tokio::test]
    async fn a_tool_that_recovers_within_the_retries_passes() {
        let fake = FakeRuntime::new(PackageTool::FailsTwiceThenWorks, PackageTool::Working);
        let recorder = Recorder::default();

        let runtime = validate_runtime(platform(), fake.root(), Some(&recorder)).await.unwrap();

        assert_eq!(runtime.version, "24.11.0");
        assert_eq!(fake.npm_calls(), 3);
        assert_eq!(recorder.phases(), vec![Phase::Validating]);
    }

    #[tokio::test]
    async fn output_without_a_version_is_rejected() {
        let fake = FakeRuntime::new(PackageTool::Working, PackageTool::PrintsNoVersion);

        let error = validate_runtime(platform(), fake.root(), None).await.unwrap_err();

        assert_eq!(
            error.to_string(),
            "npx returned non-semver version output 'npx version 11.6.1'"
        );
    }
}
