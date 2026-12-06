use std::collections::HashMap;
use std::sync::OnceLock;

use serde::Deserialize;

/// Release-pinned npm packages for the built-in agents that start through npx.
const EMBEDDED_LOCK: &str = include_str!("../resources/acp-registry-npx-lock.json");
const SUPPORTED_SCHEMA_VERSION: u64 = 1;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RegistryNpxLockError {
    #[error("invalid embedded ACP Registry npx lock: {0}")]
    InvalidLock(String),
    #[error("builtin npx agent '{0}' has no release-pinned package")]
    UnknownBackend(String),
    #[error("builtin npx agent '{backend}' arguments do not contain locked package '{package}'")]
    PackageNotInArgs { backend: String, package: String },
}

#[derive(Debug, Deserialize)]
struct LockFile {
    schema_version: u64,
    agents: HashMap<String, LockEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
struct LockEntry {
    package: String,
    version: String,
    #[serde(default)]
    skip_version_probe: bool,
}

fn parse_lock(json: &str) -> Result<HashMap<String, LockEntry>, String> {
    let lock: LockFile = serde_json::from_str(json).map_err(|error| error.to_string())?;
    if lock.schema_version != SUPPORTED_SCHEMA_VERSION {
        return Err(format!("unsupported schema_version {}", lock.schema_version));
    }
    for (backend, entry) in &lock.agents {
        if backend.trim().is_empty() || entry.package.trim().is_empty() {
            return Err("backend and package must not be empty".to_owned());
        }
        semver::Version::parse(&entry.version)
            .map_err(|error| format!("invalid version for backend '{backend}': {error}"))?;
    }
    Ok(lock.agents)
}

/// The embedded lock, parsed and checked once per process.
fn locked_entry(backend: &str) -> Result<&'static LockEntry, RegistryNpxLockError> {
    static LOCK: OnceLock<Result<HashMap<String, LockEntry>, String>> = OnceLock::new();
    LOCK.get_or_init(|| parse_lock(EMBEDDED_LOCK))
        .as_ref()
        .map_err(|reason| RegistryNpxLockError::InvalidLock(reason.clone()))?
        .get(backend)
        .ok_or_else(|| RegistryNpxLockError::UnknownBackend(backend.to_owned()))
}

fn pin_args(backend: &str, entry: &LockEntry, args: &[String]) -> Result<Vec<String>, RegistryNpxLockError> {
    let pinned_spec = format!("{}@{}", entry.package, entry.version);
    let mut replaced = false;
    let pinned = args
        .iter()
        .map(|arg| {
            // Whole-argument match only: an already versioned spec is not ours to touch.
            if *arg == entry.package {
                replaced = true;
                pinned_spec.clone()
            } else {
                arg.clone()
            }
        })
        .collect();
    if replaced {
        Ok(pinned)
    } else {
        Err(RegistryNpxLockError::PackageNotInArgs {
            backend: backend.to_owned(),
            package: entry.package.clone(),
        })
    }
}

/// Replaces the bare package name in a built-in npx agent's launch arguments
/// with `package@version`, so a release always starts the version it shipped with.
pub fn pin_registry_npx_args(backend: &str, args: &[String]) -> Result<Vec<String>, RegistryNpxLockError> {
    pin_args(backend, locked_entry(backend)?, args)
}

/// Whether the agent's CLI lacks a `--version` that returns promptly, in
/// which case callers skip the version probe.
pub fn should_skip_registry_npx_version_probe(backend: &str) -> Result<bool, RegistryNpxLockError> {
    Ok(locked_entry(backend)?.skip_version_probe)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn a_bare_package_argument_is_pinned() {
        let pinned = pin_registry_npx_args("pi", &strings(&["-y", "pi-acp"])).unwrap();

        assert_eq!(pinned, strings(&["-y", "pi-acp@0.0.33"]));
    }

    #[test]
    fn only_the_package_argument_changes() {
        let args = strings(&["-y", "--package", "@tencent-ai/codebuddy-code", "codebuddy", "--acp"]);

        let pinned = pin_registry_npx_args("codebuddy", &args).unwrap();

        assert_eq!(
            pinned,
            strings(&["-y", "--package", "@tencent-ai/codebuddy-code@2.147.0", "codebuddy", "--acp"])
        );
    }

    #[test]
    fn unknown_backends_and_missing_packages_are_errors() {
        let unknown = pin_registry_npx_args("unknown", &strings(&["-y", "pkg"])).unwrap_err();
        assert_eq!(unknown.to_string(), "builtin npx agent 'unknown' has no release-pinned package");

        let missing = pin_registry_npx_args("pi", &strings(&["-y", "other-package"])).unwrap_err();
        assert_eq!(
            missing.to_string(),
            "builtin npx agent 'pi' arguments do not contain locked package 'pi-acp'"
        );

        // A spec that already carries a version is not treated as the package.
        assert!(pin_registry_npx_args("pi", &strings(&["-y", "pi-acp@1.0.0"])).is_err());
    }

    #[test]
    fn the_embedded_lock_is_well_formed() {
        let agents = parse_lock(EMBEDDED_LOCK).unwrap();

        assert_eq!(agents.len(), 12);
        assert!(!agents.contains_key("omp"));
        for (backend, entry) in &agents {
            assert!(semver::Version::parse(&entry.version).is_ok(), "{backend}");
            let args = strings(&["-y", &entry.package]);
            assert_eq!(
                pin_registry_npx_args(backend, &args).unwrap(),
                strings(&["-y", &format!("{}@{}", entry.package, entry.version)])
            );
        }
    }

    #[test]
    fn only_sigit_skips_the_version_probe() {
        for backend in parse_lock(EMBEDDED_LOCK).unwrap().keys() {
            assert_eq!(
                should_skip_registry_npx_version_probe(backend).unwrap(),
                backend == "sigit",
                "{backend}"
            );
        }
        assert_eq!(
            should_skip_registry_npx_version_probe("unknown").unwrap_err().to_string(),
            "builtin npx agent 'unknown' has no release-pinned package"
        );
    }

    #[test]
    fn invalid_lock_data_is_rejected_with_a_reason() {
        let cases = [
            (r#"{"schema_version":2,"agents":{}}"#, "unsupported schema_version 2"),
            (
                r#"{"schema_version":1,"agents":{" ":{"package":"p","version":"1.0.0"}}}"#,
                "backend and package must not be empty",
            ),
            (
                r#"{"schema_version":1,"agents":{"a":{"package":"  ","version":"1.0.0"}}}"#,
                "backend and package must not be empty",
            ),
        ];
        for (json, reason) in cases {
            assert_eq!(parse_lock(json).unwrap_err(), reason);
        }

        let bad_version = parse_lock(r#"{"schema_version":1,"agents":{"a":{"package":"p","version":"latest"}}}"#);
        assert!(
            bad_version
                .unwrap_err()
                .starts_with("invalid version for backend 'a': ")
        );
        assert!(parse_lock("not json").is_err());
        assert_eq!(
            RegistryNpxLockError::InvalidLock("boom".to_owned()).to_string(),
            "invalid embedded ACP Registry npx lock: boom"
        );
    }

    #[test]
    fn unknown_fields_and_missing_flags_are_accepted() {
        let json = r#"{"schema_version":1,"extra":true,"agents":{"a":{"registry_json_id":"x","package":"p","version":"1.2.3"}}}"#;

        let agents = parse_lock(json).unwrap();

        assert!(!agents["a"].skip_version_probe);
    }
}
