//! The `manifest.json` that describes a packaged `managed-resources` directory.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::node_runtime::RUNTIME_KEYS;

pub const MANAGED_RESOURCES_CONTRACT_SCHEMA_VERSION: u8 = 2;
const CONTRACT_FILE_NAME: &str = "manifest.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagedResourcesContract {
    pub schema_version: u8,
    pub runtime_key: String,
    pub node: ManagedNodeResourceContract,
    pub clis: Vec<ManagedCliResourceContract>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagedNodeResourceContract {
    pub version: String,
    pub root: String,
    pub executable: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagedCliResourceContract {
    pub name: String,
    pub version: String,
    pub root: String,
    pub platform_directory: String,
    pub executable: String,
    #[serde(default)]
    pub required_files: Vec<String>,
    #[serde(default)]
    pub required_directories: Vec<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum ManagedResourcesContractError {
    #[error("{0}")]
    Invalid(String),
    #[error("serialize managed resources contract: {0}")]
    Serialize(#[source] serde_json::Error),
    #[error("write contract {}: {source}", path.display())]
    Write {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

fn invalid(message: impl Into<String>) -> ManagedResourcesContractError {
    ManagedResourcesContractError::Invalid(message.into())
}

/// A contract path is relative, `/`-separated and made of plain names only.
fn is_relative_contract_path(value: &str) -> bool {
    !value.is_empty()
        && !value.contains('\\')
        && value.split('/').all(|segment| {
            let mut components = Path::new(segment).components();
            matches!(
                (components.next(), components.next()),
                (Some(Component::Normal(name)), None) if name == segment
            )
        })
}

fn check_relative_path(field: &str, value: &str) -> Result<(), ManagedResourcesContractError> {
    if is_relative_contract_path(value) {
        Ok(())
    } else {
        Err(invalid(format!("{field}: invalid relative contract path {value:?}")))
    }
}

fn join_contract_path(base: &Path, relative: &str) -> PathBuf {
    let mut path = base.to_path_buf();
    path.extend(relative.split('/'));
    path
}

/// Expresses `path` relative to `root` in contract form.
pub(crate) fn relative_contract_path(root: &Path, path: &Path) -> Result<String, String> {
    let relative = path.strip_prefix(root).map_err(|_| {
        format!(
            "path {} is not under managed resources root {}",
            path.display(),
            root.display()
        )
    })?;
    let segments: Vec<String> = relative
        .components()
        .map(|component| component.as_os_str().to_string_lossy().into_owned())
        .collect();
    let value = segments.join("/");
    if is_relative_contract_path(&value) {
        Ok(value)
    } else {
        Err(format!("invalid relative contract path {value:?}"))
    }
}

fn require_directory(path: &Path) -> Result<(), ManagedResourcesContractError> {
    if path.is_dir() {
        Ok(())
    } else {
        Err(invalid(format!("required directory missing: {}", path.display())))
    }
}

fn require_file(path: &Path) -> Result<(), ManagedResourcesContractError> {
    if path.is_file() {
        Ok(())
    } else {
        Err(invalid(format!("required file missing: {}", path.display())))
    }
}

fn validate_fields(contract: &ManagedResourcesContract) -> Result<(), ManagedResourcesContractError> {
    if contract.schema_version != MANAGED_RESOURCES_CONTRACT_SCHEMA_VERSION {
        return Err(invalid(format!("unsupported schemaVersion {}", contract.schema_version)));
    }
    if contract.runtime_key.is_empty() {
        return Err(invalid("runtimeKey is required"));
    }
    if !RUNTIME_KEYS.contains(&contract.runtime_key.as_str()) {
        return Err(invalid(format!("unsupported runtimeKey {}", contract.runtime_key)));
    }
    if contract.node.version.is_empty() {
        return Err(invalid("node.version is required"));
    }
    check_relative_path("node.root", &contract.node.root)?;
    check_relative_path("node.executable", &contract.node.executable)?;

    let mut names = HashSet::new();
    for cli in &contract.clis {
        let name = cli.name.as_str();
        if name.is_empty() {
            return Err(invalid("clis[].name is required"));
        }
        if !names.insert(name) {
            return Err(invalid(format!("duplicate clis name {name}")));
        }
        if cli.version.is_empty() {
            return Err(invalid(format!("clis[{name}].version is required")));
        }
        check_relative_path(&format!("clis[{name}].root"), &cli.root)?;
        if cli.platform_directory.is_empty() {
            return Err(invalid(format!("clis[{name}].platformDirectory is required")));
        }
        if cli.platform_directory != contract.runtime_key {
            return Err(invalid(format!(
                "clis[{name}].platformDirectory {} does not match runtimeKey {}",
                cli.platform_directory, contract.runtime_key
            )));
        }
        check_relative_path(&format!("clis[{name}].executable"), &cli.executable)?;
        for (index, file) in cli.required_files.iter().enumerate() {
            check_relative_path(&format!("clis[{name}].requiredFiles[{index}]"), file)?;
        }
        for (index, directory) in cli.required_directories.iter().enumerate() {
            check_relative_path(&format!("clis[{name}].requiredDirectories[{index}]"), directory)?;
        }
    }
    Ok(())
}

fn validate_files(root: &Path, contract: &ManagedResourcesContract) -> Result<(), ManagedResourcesContractError> {
    let node_root = join_contract_path(root, &contract.node.root);
    require_directory(&node_root)?;
    require_file(&join_contract_path(&node_root, &contract.node.executable))?;

    for cli in &contract.clis {
        let cli_root = join_contract_path(root, &cli.root);
        require_directory(&cli_root)?;
        require_file(&join_contract_path(&cli_root, &cli.executable))?;
        for file in &cli.required_files {
            require_file(&join_contract_path(&cli_root, file))?;
        }
        for directory in &cli.required_directories {
            require_directory(&join_contract_path(&cli_root, directory))?;
        }
    }
    Ok(())
}

/// Checks the contract's fields first, then that everything it names exists
/// under `root`. The first problem found is returned.
pub fn validate_contract(root: &Path, contract: &ManagedResourcesContract) -> Result<(), ManagedResourcesContractError> {
    validate_fields(contract)?;
    validate_files(root, contract)
}

/// Validates the contract and writes it to `<root>/manifest.json`.
pub fn write_contract(root: &Path, contract: &ManagedResourcesContract) -> Result<PathBuf, ManagedResourcesContractError> {
    validate_contract(root, contract)?;
    let mut json = serde_json::to_string_pretty(contract).map_err(ManagedResourcesContractError::Serialize)?;
    json.push('\n');
    let path = root.join(CONTRACT_FILE_NAME);
    match std::fs::write(&path, json) {
        Ok(()) => Ok(path),
        Err(source) => Err(ManagedResourcesContractError::Write { path, source }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NODE_ROOT: &str = "node/node-v24.11.0-win-x64";

    fn contract() -> ManagedResourcesContract {
        ManagedResourcesContract {
            schema_version: MANAGED_RESOURCES_CONTRACT_SCHEMA_VERSION,
            runtime_key: "win32-x64".to_owned(),
            node: ManagedNodeResourceContract {
                version: "24.11.0".to_owned(),
                root: NODE_ROOT.to_owned(),
                executable: "node.exe".to_owned(),
            },
            clis: Vec::new(),
        }
    }

    fn cli(name: &str) -> ManagedCliResourceContract {
        ManagedCliResourceContract {
            name: name.to_owned(),
            version: "1.0.0".to_owned(),
            root: format!("cli/{name}"),
            platform_directory: "win32-x64".to_owned(),
            executable: format!("{name}.exe"),
            required_files: Vec::new(),
            required_directories: Vec::new(),
        }
    }

    /// A bundle root holding the Node directory and executable of `contract()`.
    fn bundle() -> tempfile::TempDir {
        let root = tempfile::tempdir().unwrap();
        let node_root = join_contract_path(root.path(), NODE_ROOT);
        std::fs::create_dir_all(&node_root).unwrap();
        std::fs::write(node_root.join("node.exe"), "").unwrap();
        root
    }

    fn error_of(root: &Path, contract: &ManagedResourcesContract) -> String {
        validate_contract(root, contract).unwrap_err().to_string()
    }

    #[test]
    fn the_manifest_uses_camel_case_keys() {
        let mut contract = contract();
        contract.clis.push(cli("claude"));

        let json = serde_json::to_value(&contract).unwrap();

        assert_eq!(json["schemaVersion"], 2);
        assert_eq!(json["runtimeKey"], "win32-x64");
        assert_eq!(json["node"]["root"], NODE_ROOT);
        assert_eq!(json["clis"][0]["platformDirectory"], "win32-x64");
        assert_eq!(json["clis"][0]["requiredFiles"], serde_json::json!([]));
        assert_eq!(json["clis"][0]["requiredDirectories"], serde_json::json!([]));
        assert!(!serde_json::to_string(&contract).unwrap().contains('_'));
    }

    #[test]
    fn optional_cli_lists_default_to_empty_when_read() {
        let json = r#"{
            "schemaVersion": 2,
            "runtimeKey": "win32-x64",
            "node": { "version": "24.11.0", "root": "node/x", "executable": "node.exe" },
            "clis": [{
                "name": "claude", "version": "1.0.0", "root": "cli/claude",
                "platformDirectory": "win32-x64", "executable": "claude.exe"
            }]
        }"#;

        let contract: ManagedResourcesContract = serde_json::from_str(json).unwrap();

        assert!(contract.clis[0].required_files.is_empty());
        assert!(contract.clis[0].required_directories.is_empty());
    }

    #[test]
    fn a_contract_without_clis_is_valid() {
        let root = bundle();

        validate_contract(root.path(), &contract()).unwrap();
    }

    #[test]
    fn schema_version_and_runtime_key_are_checked_first() {
        let root = bundle();

        let mut old = contract();
        old.schema_version = 1;
        assert_eq!(error_of(root.path(), &old), "unsupported schemaVersion 1");

        let mut no_key = contract();
        no_key.runtime_key.clear();
        assert_eq!(error_of(root.path(), &no_key), "runtimeKey is required");

        let mut unknown_key = contract();
        unknown_key.runtime_key = "freebsd-x64".to_owned();
        assert_eq!(error_of(root.path(), &unknown_key), "unsupported runtimeKey freebsd-x64");

        let mut no_version = contract();
        no_version.node.version.clear();
        assert_eq!(error_of(root.path(), &no_version), "node.version is required");
    }

    #[test]
    fn every_runtime_key_is_accepted() {
        let root = bundle();
        for key in ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64", "win32-arm64"] {
            let mut contract = contract();
            contract.runtime_key = key.to_owned();
            validate_contract(root.path(), &contract).unwrap();
        }
    }

    #[test]
    fn paths_must_be_plain_relative_paths() {
        let root = bundle();
        for bad in ["/abs/path", r"cli\claude", "", "../escape", "cli/../escape", "./cli", "cli//claude", "cli/"] {
            let mut node_contract = contract();
            node_contract.node.root = bad.to_owned();
            assert_eq!(
                error_of(root.path(), &node_contract),
                format!("node.root: invalid relative contract path {bad:?}")
            );

            let mut cli_contract = contract();
            cli_contract.clis.push(cli("claude"));
            cli_contract.clis[0].root = bad.to_owned();
            assert_eq!(
                error_of(root.path(), &cli_contract),
                format!("clis[claude].root: invalid relative contract path {bad:?}")
            );
        }

        let mut contract = contract();
        contract.node.executable = "../node.exe".to_owned();
        assert_eq!(
            error_of(root.path(), &contract),
            r#"node.executable: invalid relative contract path "../node.exe""#
        );
    }

    #[test]
    fn cli_entries_are_checked_one_at_a_time() {
        let root = bundle();

        let mut unnamed = contract();
        unnamed.clis.push(cli(""));
        assert_eq!(error_of(root.path(), &unnamed), "clis[].name is required");

        let mut duplicate = contract();
        duplicate.clis.extend([cli("claude"), cli("claude")]);
        assert_eq!(error_of(root.path(), &duplicate), "duplicate clis name claude");

        let mut no_version = contract();
        no_version.clis.push(cli("claude"));
        no_version.clis[0].version.clear();
        assert_eq!(error_of(root.path(), &no_version), "clis[claude].version is required");

        let mut no_platform = contract();
        no_platform.clis.push(cli("claude"));
        no_platform.clis[0].platform_directory.clear();
        assert_eq!(error_of(root.path(), &no_platform), "clis[claude].platformDirectory is required");

        let mut wrong_platform = contract();
        wrong_platform.clis.push(cli("claude"));
        wrong_platform.clis[0].platform_directory = "linux-x64".to_owned();
        assert_eq!(
            error_of(root.path(), &wrong_platform),
            "clis[claude].platformDirectory linux-x64 does not match runtimeKey win32-x64"
        );

        let mut bad_lists = contract();
        bad_lists.clis.push(cli("claude"));
        bad_lists.clis[0].required_files = vec!["ok.txt".to_owned(), "/abs".to_owned()];
        assert_eq!(
            error_of(root.path(), &bad_lists),
            r#"clis[claude].requiredFiles[1]: invalid relative contract path "/abs""#
        );
        bad_lists.clis[0].required_files.clear();
        bad_lists.clis[0].required_directories = vec!["..".to_owned()];
        assert_eq!(
            error_of(root.path(), &bad_lists),
            r#"clis[claude].requiredDirectories[0]: invalid relative contract path "..""#
        );
        bad_lists.clis[0].required_directories.clear();
        bad_lists.clis[0].executable = String::new();
        assert_eq!(
            error_of(root.path(), &bad_lists),
            r#"clis[claude].executable: invalid relative contract path """#
        );
    }

    #[test]
    fn named_files_and_directories_must_exist() {
        let empty = tempfile::tempdir().unwrap();
        let node_root = join_contract_path(empty.path(), NODE_ROOT);
        assert_eq!(
            error_of(empty.path(), &contract()),
            format!("required directory missing: {}", node_root.display())
        );

        std::fs::create_dir_all(&node_root).unwrap();
        assert_eq!(
            error_of(empty.path(), &contract()),
            format!("required file missing: {}", node_root.join("node.exe").display())
        );

        let root = bundle();
        let mut with_cli = contract();
        with_cli.clis.push(cli("claude"));
        with_cli.clis[0].required_files = vec!["data/index.json".to_owned()];
        with_cli.clis[0].required_directories = vec!["vendor".to_owned()];
        let cli_root = join_contract_path(root.path(), "cli/claude");
        assert!(error_of(root.path(), &with_cli).starts_with("required directory missing: "));
        std::fs::create_dir_all(cli_root.join("data")).unwrap();
        assert!(error_of(root.path(), &with_cli).ends_with("claude.exe"));
        std::fs::write(cli_root.join("claude.exe"), "").unwrap();
        assert!(error_of(root.path(), &with_cli).ends_with("index.json"));
        std::fs::write(cli_root.join("data").join("index.json"), "{}").unwrap();
        assert!(error_of(root.path(), &with_cli).ends_with("vendor"));
        std::fs::create_dir_all(cli_root.join("vendor")).unwrap();
        validate_contract(root.path(), &with_cli).unwrap();
    }

    #[test]
    fn field_problems_are_reported_before_missing_files() {
        let empty = tempfile::tempdir().unwrap();
        let mut contract = contract();
        contract.clis.push(cli(""));

        assert_eq!(error_of(empty.path(), &contract), "clis[].name is required");
    }

    #[test]
    fn a_written_manifest_reads_back_equal() {
        let root = bundle();
        let contract = contract();

        let path = write_contract(root.path(), &contract).unwrap();

        assert_eq!(path, root.path().join("manifest.json"));
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.ends_with("}\n"));
        assert!(text.starts_with("{\n  \"schemaVersion\": 2,\n  \"runtimeKey\": \"win32-x64\",\n  \"node\": {"));
        assert!(text.contains("\"clis\": []"));
        assert_eq!(serde_json::from_str::<ManagedResourcesContract>(&text).unwrap(), contract);
    }

    #[test]
    fn an_invalid_contract_is_not_written() {
        let root = bundle();
        let mut invalid_contract = contract();
        invalid_contract.schema_version = 1;

        assert!(write_contract(root.path(), &invalid_contract).is_err());
        assert!(!root.path().join("manifest.json").exists());

        let empty = tempfile::tempdir().unwrap();
        assert!(write_contract(empty.path(), &contract()).is_err());
        assert!(!empty.path().join("manifest.json").exists());
    }

    #[test]
    fn relative_contract_paths_use_forward_slashes() {
        let root = Path::new("bundle").join("out");
        let nested = root.join("node").join("node-v24.11.0-linux-x64");

        assert_eq!(relative_contract_path(&root, &nested).unwrap(), "node/node-v24.11.0-linux-x64");
        assert_eq!(
            relative_contract_path(&root, Path::new("elsewhere")).unwrap_err(),
            format!("path elsewhere is not under managed resources root {}", root.display())
        );
        assert_eq!(
            relative_contract_path(&root, &root).unwrap_err(),
            r#"invalid relative contract path """#
        );
    }
}
