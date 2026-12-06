//! Process-level runtime support: command lookup, PATH enrichment, child
//! process spawning, the managed Node.js runtime and npx package pinning.

mod agent_env;
mod command_lookup;
pub mod managed_resources;
pub mod managed_resources_contract;
pub mod node_runtime;
mod npx_lock;
mod process_path;
mod runtime_command;
mod spawn;
#[cfg(test)]
mod test_support;

pub use agent_env::agent_process_env;
pub use command_lookup::resolve_command_path;
pub use managed_resources::{ManagedResourcesMode, init, set_managed_resources_mode};
pub use node_runtime::{
    DoctorRow, NodeRuntimeError, NodeRuntimeFailureKind, NodeRuntimeProgress, NodeRuntimeProgressPhase,
    NodeRuntimeProgressReporter, NodeRuntimeSupport, ResolvedNodeRuntime, SharedNodeRuntimeProgressReporter,
    current_runtime_key, doctor_snapshot, ensure_node_runtime, ensure_node_runtime_with_reporter,
    probe_node_runtime_supported,
};
pub use npx_lock::{RegistryNpxLockError, pin_registry_npx_args, should_skip_registry_npx_version_probe};
pub use process_path::{ShellProbeReport, ShellProbeStatus, enhance_process_path, login_shell_probe_report};
pub use runtime_command::{
    NodeTool, ResolvedCommand, RuntimeCommandProbe, ensure_runtime_command, ensure_runtime_command_with_reporter,
    probe_runtime_command,
};
pub use spawn::{Builder, kill_process_tree};
