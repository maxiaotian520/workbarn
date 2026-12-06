use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::command_lookup::resolve_command_path;
use crate::node_runtime::{NodeRuntimeError, NodeRuntimeProgressReporter, ensure_node_runtime_with_reporter};

/// The tools served by the managed Node runtime instead of the user's PATH.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodeTool {
    Node,
    Npm,
    Npx,
}

impl NodeTool {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Node => "node",
            Self::Npm => "npm",
            Self::Npx => "npx",
        }
    }
}

/// How a command string will be located, decided without touching the disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RuntimeCommandProbe {
    ExplicitPath { path: PathBuf },
    PathLookup { command: String },
    NodeTool { tool: NodeTool, command: String },
}

/// A command ready to be spawned: the program, arguments that must precede
/// the caller's own, and environment variables to add.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCommand {
    pub program: PathBuf,
    pub args_prefix: Vec<OsString>,
    pub env: Vec<(OsString, OsString)>,
}

impl ResolvedCommand {
    fn plain(program: PathBuf) -> Self {
        Self {
            program,
            args_prefix: Vec::new(),
            env: Vec::new(),
        }
    }
}

pub fn probe_runtime_command(command: &str) -> RuntimeCommandProbe {
    let command = command.trim();
    if Path::new(command).is_absolute() || command.contains(['/', '\\']) {
        return RuntimeCommandProbe::ExplicitPath {
            path: PathBuf::from(command),
        };
    }
    let tool = match command {
        "node" => NodeTool::Node,
        "npm" => NodeTool::Npm,
        "npx" => NodeTool::Npx,
        _ => {
            return RuntimeCommandProbe::PathLookup {
                command: command.to_owned(),
            };
        }
    };
    RuntimeCommandProbe::NodeTool {
        tool,
        command: command.to_owned(),
    }
}

pub async fn ensure_runtime_command(command: &str) -> Result<ResolvedCommand, NodeRuntimeError> {
    ensure_runtime_command_with_reporter(command, None).await
}

/// Resolves `command` into something spawnable. `node`, `npm` and `npx` come
/// from the managed Node runtime, which is prepared on demand (progress goes
/// to `reporter`); everything else must already exist.
pub async fn ensure_runtime_command_with_reporter(
    command: &str,
    reporter: Option<&dyn NodeRuntimeProgressReporter>,
) -> Result<ResolvedCommand, NodeRuntimeError> {
    match probe_runtime_command(command) {
        RuntimeCommandProbe::ExplicitPath { path } => {
            if path.exists() {
                Ok(ResolvedCommand::plain(path))
            } else {
                Err(NodeRuntimeError::new(format!("command '{}' not found", path.display())))
            }
        }
        RuntimeCommandProbe::PathLookup { command } => resolve_command_path(&command)
            .map(ResolvedCommand::plain)
            .ok_or_else(|| NodeRuntimeError::new(format!("command '{command}' not found in PATH"))),
        RuntimeCommandProbe::NodeTool { tool, .. } => {
            let runtime = ensure_node_runtime_with_reporter(reporter).await?;
            Ok(runtime.command(tool).clone())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node_tool(tool: NodeTool, command: &str) -> RuntimeCommandProbe {
        RuntimeCommandProbe::NodeTool {
            tool,
            command: command.to_owned(),
        }
    }

    fn path_lookup(command: &str) -> RuntimeCommandProbe {
        RuntimeCommandProbe::PathLookup {
            command: command.to_owned(),
        }
    }

    fn explicit(path: &str) -> RuntimeCommandProbe {
        RuntimeCommandProbe::ExplicitPath {
            path: PathBuf::from(path),
        }
    }

    #[test]
    fn commands_are_classified_without_touching_the_disk() {
        assert_eq!(probe_runtime_command("sh"), path_lookup("sh"));
        assert_eq!(probe_runtime_command("node"), node_tool(NodeTool::Node, "node"));
        assert_eq!(probe_runtime_command("npm"), node_tool(NodeTool::Npm, "npm"));
        assert_eq!(probe_runtime_command("npx"), node_tool(NodeTool::Npx, "npx"));
        assert_eq!(probe_runtime_command("  npx  "), node_tool(NodeTool::Npx, "npx"));
        assert_eq!(probe_runtime_command("/tmp/custom-node"), explicit("/tmp/custom-node"));
        assert_eq!(probe_runtime_command("./x"), explicit("./x"));
        assert_eq!(probe_runtime_command(r"a\b"), explicit(r"a\b"));
        assert_eq!(probe_runtime_command(" ./x "), explicit("./x"));
        assert_eq!(probe_runtime_command("NPX"), path_lookup("NPX"));
        assert_eq!(probe_runtime_command("node.exe"), path_lookup("node.exe"));
        assert_eq!(probe_runtime_command(""), path_lookup(""));
    }

    #[tokio::test]
    async fn explicit_paths_only_need_to_exist() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("custom-tool");
        std::fs::write(&file, "").unwrap();

        let resolved = ensure_runtime_command(file.to_str().unwrap()).await.unwrap();
        assert_eq!(resolved.program, file);
        assert!(resolved.args_prefix.is_empty());
        assert!(resolved.env.is_empty());

        let missing = dir.path().join("missing-tool");
        let error = ensure_runtime_command(missing.to_str().unwrap()).await.unwrap_err();
        assert_eq!(error.to_string(), format!("command '{}' not found", missing.display()));
    }

    #[tokio::test]
    async fn unknown_names_report_a_path_lookup_failure() {
        let error = ensure_runtime_command("workbarn-no-such-command-5d0c1e")
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "command 'workbarn-no-such-command-5d0c1e' not found in PATH");
    }

    #[test]
    fn ensure_futures_are_send() {
        fn assert_send<T: Send>(_: &T) {}
        assert_send(&ensure_runtime_command("node"));
        assert_send(&ensure_runtime_command_with_reporter("node", None));
    }
}
