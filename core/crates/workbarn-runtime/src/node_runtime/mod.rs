//! The managed Node.js runtime: a fixed Node release that backs `node`,
//! `npm` and `npx` instead of whatever is installed on the user's machine.

mod download;
mod error;
mod install;
mod platform;
mod progress;
mod validate;

use std::path::{Path, PathBuf};

pub use error::NodeRuntimeError;
pub(crate) use platform::{NodePlatform, RUNTIME_KEYS};
pub use progress::{
    NodeRuntimeFailureKind, NodeRuntimeProgress, NodeRuntimeProgressPhase, NodeRuntimeProgressReporter,
    SharedNodeRuntimeProgressReporter,
};

use install::{InstallEnv, RuntimeState};
use platform::{NODE_VERSION, unsupported_platform_message};
use validate::RuntimeLayout;

use crate::managed_resources::{ManagedResourcesMode, bundled_root, managed_resources_mode};
use crate::managed_resources_contract::{ManagedNodeResourceContract, relative_contract_path};
use crate::runtime_command::{NodeTool, ResolvedCommand};

static STATE: RuntimeState = RuntimeState::new();

/// How a runtime directory came to be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RuntimeSource {
    /// Copied from the installer's resources during this preparation.
    Bundled,
    /// Downloaded, or already present on disk.
    Managed,
}

impl RuntimeSource {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Bundled => "bundled",
            Self::Managed => "managed",
        }
    }
}

/// A Node runtime that passed validation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedNodeRuntime {
    /// The runtime directory, `node-v<version>-<platform>`.
    pub root: PathBuf,
    pub(crate) version: String,
    pub(crate) source: RuntimeSource,
    pub(crate) node: ResolvedCommand,
    pub(crate) npm: ResolvedCommand,
    pub(crate) npx: ResolvedCommand,
}

impl ResolvedNodeRuntime {
    pub(crate) fn command(&self, tool: NodeTool) -> &ResolvedCommand {
        match tool {
            NodeTool::Node => &self.node,
            NodeTool::Npm => &self.npm,
            NodeTool::Npx => &self.npx,
        }
    }
}

/// Whether the managed Node runtime exists for the current platform.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeRuntimeSupport {
    supported: bool,
    pub detail: String,
}

impl NodeRuntimeSupport {
    pub fn is_supported(&self) -> bool {
        self.supported
    }
}

/// One line of the `doctor` report.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoctorRow {
    pub tool: String,
    pub source: String,
    pub detail: String,
}

pub async fn ensure_node_runtime() -> Result<ResolvedNodeRuntime, NodeRuntimeError> {
    ensure_node_runtime_with_reporter(None).await
}

/// Returns a validated managed Node runtime, installing it first if needed.
///
/// A runtime that is already usable is returned without any progress update;
/// updates are only sent while something is being installed or re-checked
/// after waiting for another installer.
pub async fn ensure_node_runtime_with_reporter(
    reporter: Option<&dyn NodeRuntimeProgressReporter>,
) -> Result<ResolvedNodeRuntime, NodeRuntimeError> {
    STATE.ensure(&InstallEnv::from_process(), reporter).await
}

/// Looks only at the operating system and architecture; the disk is not touched.
pub fn probe_node_runtime_supported() -> NodeRuntimeSupport {
    support_for(NodePlatform::current())
}

fn support_for(platform: Option<NodePlatform>) -> NodeRuntimeSupport {
    match platform {
        Some(platform) => NodeRuntimeSupport {
            supported: true,
            detail: format!("managed node runtime supported ({})", platform.dir_suffix),
        },
        None => NodeRuntimeSupport {
            supported: false,
            detail: unsupported_platform_message(),
        },
    }
}

/// The platform key used in packaged bundles, if this platform is supported.
pub fn current_runtime_key() -> Option<&'static str> {
    NodePlatform::current().map(|platform| platform.runtime_key)
}

/// Where `node`, `npm` and `npx` would come from. Read-only: nothing is
/// spawned, written or downloaded.
pub fn doctor_snapshot() -> Vec<DoctorRow> {
    let mode = managed_resources_mode();
    let bundled_root = match mode {
        ManagedResourcesMode::Bundled => bundled_root(),
        ManagedResourcesMode::Download => None,
    };
    doctor_rows(NodePlatform::current(), mode, bundled_root.as_deref())
}

fn doctor_rows(platform: Option<NodePlatform>, mode: ManagedResourcesMode, bundled_root: Option<&Path>) -> Vec<DoctorRow> {
    const TOOLS: [NodeTool; 3] = [NodeTool::Node, NodeTool::Npm, NodeTool::Npx];
    let row = |tool: NodeTool, source: &str, detail: String| DoctorRow {
        tool: tool.name().to_owned(),
        source: source.to_owned(),
        detail,
    };

    if mode == ManagedResourcesMode::Bundled
        && let (Some(platform), Some(bundled_root)) = (platform, bundled_root)
        && let Some(programs) = bundled_programs(platform, bundled_root)
    {
        return TOOLS
            .into_iter()
            .zip(programs)
            .map(|(tool, program)| row(tool, "bundled", program.display().to_string()))
            .collect();
    }

    let support = support_for(platform);
    let source = if support.is_supported() { "managed" } else { "unavailable" };
    TOOLS
        .into_iter()
        .map(|tool| row(tool, source, support.detail.clone()))
        .collect()
}

/// Programs of a complete bundled runtime, in `node`, `npm`, `npx` order.
fn bundled_programs(platform: NodePlatform, bundled_root: &Path) -> Option<[PathBuf; 3]> {
    let root = bundled_root.join("node").join(platform.directory_name());
    if !root.is_dir() {
        return None;
    }
    let layout = RuntimeLayout::new(platform, &root);
    let node = layout.node_executable();
    if !node.is_file() {
        return None;
    }
    let (npm, _) = layout.package_tool_entry(NodeTool::Npm).ok()?;
    let (npx, _) = layout.package_tool_entry(NodeTool::Npx).ok()?;
    Some([node, npm, npx])
}

/// Builds the `node` section of a bundle manifest for a runtime that was
/// exported to `exported_node_root` inside `bundle_root`.
pub fn managed_node_contract_for_export(
    bundle_root: &Path,
    exported_node_root: &Path,
) -> Result<ManagedNodeResourceContract, NodeRuntimeError> {
    let platform = NodePlatform::current().ok_or_else(|| NodeRuntimeError::new(unsupported_platform_message()))?;
    node_contract_for(platform, bundle_root, exported_node_root)
}

fn node_contract_for(
    platform: NodePlatform,
    bundle_root: &Path,
    exported_node_root: &Path,
) -> Result<ManagedNodeResourceContract, NodeRuntimeError> {
    let root = relative_contract_path(bundle_root, exported_node_root)
        .map_err(|reason| NodeRuntimeError::new(format!("managed Node contract path: {reason}")))?;
    let directory_name = platform.directory_name();
    if root != directory_name && !root.ends_with(&format!("/{directory_name}")) {
        return Err(NodeRuntimeError::new(format!(
            "exported managed Node root {} does not match expected {directory_name} for {}",
            exported_node_root.display(),
            platform.runtime_key
        )));
    }
    Ok(ManagedNodeResourceContract {
        version: NODE_VERSION.to_owned(),
        root,
        executable: platform.node_executable().to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn linux() -> NodePlatform {
        NodePlatform::for_target("linux", "x86_64").unwrap()
    }

    fn windows() -> NodePlatform {
        NodePlatform::for_target("windows", "x86_64").unwrap()
    }

    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    fn sources(rows: &[DoctorRow]) -> Vec<&str> {
        rows.iter().map(|row| row.source.as_str()).collect()
    }

    fn snapshot_of(directory: &Path) -> Vec<PathBuf> {
        let mut entries: Vec<PathBuf> = walkdir::WalkDir::new(directory)
            .into_iter()
            .map(|entry| entry.unwrap().into_path())
            .collect();
        entries.sort();
        entries
    }

    #[test]
    fn the_current_platform_is_supported() {
        let support = probe_node_runtime_supported();
        let platform = NodePlatform::current().expect("tests run on a supported platform");

        assert!(support.is_supported());
        assert_eq!(
            support.detail,
            format!("managed node runtime supported ({})", platform.dir_suffix)
        );
        assert_eq!(current_runtime_key(), Some(platform.runtime_key));
    }

    #[test]
    fn support_details_name_the_platform() {
        assert_eq!(
            support_for(Some(windows())).detail,
            "managed node runtime supported (win-x64)"
        );

        let unsupported = support_for(None);
        assert!(!unsupported.is_supported());
        assert_eq!(unsupported.detail, unsupported_platform_message());
        assert!(unsupported.detail.starts_with("managed node runtime unsupported on "));
    }

    #[test]
    fn doctor_reports_managed_tools_in_download_mode() {
        let bundle = tempfile::tempdir().unwrap();
        touch(&bundle.path().join("node").join(linux().directory_name()).join("bin").join("node"));

        let rows = doctor_rows(Some(linux()), ManagedResourcesMode::Download, Some(bundle.path()));

        let tools: Vec<&str> = rows.iter().map(|row| row.tool.as_str()).collect();
        assert_eq!(tools, ["node", "npm", "npx"]);
        assert_eq!(sources(&rows), ["managed"; 3]);
        assert!(
            rows.iter()
                .all(|row| row.detail == "managed node runtime supported (linux-x64)")
        );
    }

    #[test]
    fn doctor_reports_bundled_program_paths() {
        let bundle = tempfile::tempdir().unwrap();
        let root = bundle.path().join("node").join(linux().directory_name());
        for tool in ["node", "npm", "npx"] {
            touch(&root.join("bin").join(tool));
        }
        let before = snapshot_of(bundle.path());

        let rows = doctor_rows(Some(linux()), ManagedResourcesMode::Bundled, Some(bundle.path()));

        assert_eq!(sources(&rows), ["bundled"; 3]);
        let details: Vec<String> = rows.into_iter().map(|row| row.detail).collect();
        assert_eq!(
            details,
            ["node", "npm", "npx"].map(|tool| root.join("bin").join(tool).display().to_string())
        );
        // Taking the snapshot creates nothing.
        assert_eq!(snapshot_of(bundle.path()), before);
    }

    #[test]
    fn doctor_reports_bundled_windows_layout() {
        let bundle = tempfile::tempdir().unwrap();
        let root = bundle.path().join("node").join(windows().directory_name());
        touch(&root.join("node.exe"));
        touch(&root.join("npm.cmd"));
        touch(&root.join("node_modules").join("npm").join("bin").join("npx-cli.js"));

        let rows = doctor_rows(Some(windows()), ManagedResourcesMode::Bundled, Some(bundle.path()));

        assert_eq!(sources(&rows), ["bundled"; 3]);
        let node = root.join("node.exe").display().to_string();
        assert_eq!(rows[0].detail, node);
        assert_eq!(rows[1].detail, root.join("npm.cmd").display().to_string());
        // npx runs through node here, so node is the program.
        assert_eq!(rows[2].detail, node);
    }

    #[test]
    fn doctor_falls_back_when_the_bundle_is_incomplete() {
        let bundle = tempfile::tempdir().unwrap();
        let root = bundle.path().join("node").join(linux().directory_name());
        touch(&root.join("bin").join("node"));
        touch(&root.join("bin").join("npm"));

        for bundled_root in [Some(bundle.path()), None] {
            let rows = doctor_rows(Some(linux()), ManagedResourcesMode::Bundled, bundled_root);
            assert_eq!(sources(&rows), ["managed"; 3]);
        }

        let rows = doctor_rows(None, ManagedResourcesMode::Bundled, Some(bundle.path()));
        assert_eq!(sources(&rows), ["unavailable"; 3]);
        assert!(rows.iter().all(|row| row.detail == unsupported_platform_message()));
    }

    #[test]
    fn the_node_contract_describes_the_exported_directory() {
        let bundle = Path::new("bundle").join("out");

        let exported = bundle.join("node").join("node-v24.11.0-linux-x64");
        assert_eq!(
            node_contract_for(linux(), &bundle, &exported).unwrap(),
            ManagedNodeResourceContract {
                version: "24.11.0".to_owned(),
                root: "node/node-v24.11.0-linux-x64".to_owned(),
                executable: "bin/node".to_owned(),
            }
        );

        let exported = bundle.join("node").join("node-v24.11.0-win-x64");
        let contract = node_contract_for(windows(), &bundle, &exported).unwrap();
        assert_eq!(contract.root, "node/node-v24.11.0-win-x64");
        assert_eq!(contract.executable, "node.exe");
    }

    #[test]
    fn the_node_contract_rejects_unexpected_locations() {
        let bundle = Path::new("bundle").join("out");

        let wrong_name = bundle.join("node").join("node-v24.11.0-linux-arm64");
        assert_eq!(
            node_contract_for(linux(), &bundle, &wrong_name).unwrap_err().to_string(),
            format!(
                "exported managed Node root {} does not match expected node-v24.11.0-linux-x64 for linux-x64",
                wrong_name.display()
            )
        );

        let prefixed = bundle.join("node").join("old-node-v24.11.0-linux-x64");
        assert!(
            node_contract_for(linux(), &bundle, &prefixed)
                .unwrap_err()
                .to_string()
                .contains("does not match expected")
        );

        let outside = Path::new("elsewhere").join("node-v24.11.0-linux-x64");
        assert_eq!(
            node_contract_for(linux(), &bundle, &outside).unwrap_err().to_string(),
            format!(
                "managed Node contract path: path {} is not under managed resources root {}",
                outside.display(),
                bundle.display()
            )
        );
    }

    #[test]
    fn the_public_contract_helper_uses_the_current_platform() {
        let platform = NodePlatform::current().expect("tests run on a supported platform");
        let bundle = Path::new("bundle");
        let exported = bundle.join("node").join(platform.directory_name());

        let contract = managed_node_contract_for_export(bundle, &exported).unwrap();

        assert_eq!(contract.version, "24.11.0");
        assert_eq!(contract.root, format!("node/{}", platform.directory_name()));
        assert_eq!(contract.executable, platform.node_executable());
    }
}
