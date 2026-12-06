use std::env::consts::{ARCH, OS};

/// The Node release shipped as the managed runtime.
pub(crate) const NODE_VERSION: &str = "24.11.0";
pub(crate) const DEFAULT_DIST_BASE_URL: &str = "https://nodejs.org/dist";

/// Every runtime key a packaged bundle may declare.
pub(crate) const RUNTIME_KEYS: [&str; 6] = [
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
    "win32-x64",
    "win32-arm64",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ArchiveKind {
    TarGz,
    Zip,
}

/// A platform the managed Node runtime exists for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct NodePlatform {
    /// Suffix of the runtime directory and of the release archive name.
    pub dir_suffix: &'static str,
    /// Platform key used by packaged bundles; differs from `dir_suffix` on Windows.
    pub runtime_key: &'static str,
    pub archive: ArchiveKind,
    /// Whether the runtime directory uses the Windows layout (no `bin/`).
    pub windows: bool,
}

impl NodePlatform {
    /// `os` and `arch` use the vocabulary of `std::env::consts`.
    pub(crate) fn for_target(os: &str, arch: &str) -> Option<Self> {
        let (dir_suffix, runtime_key, windows) = match (os, arch) {
            ("macos", "aarch64") => ("darwin-arm64", "darwin-arm64", false),
            ("macos", "x86_64") => ("darwin-x64", "darwin-x64", false),
            ("linux", "aarch64") => ("linux-arm64", "linux-arm64", false),
            ("linux", "x86_64") => ("linux-x64", "linux-x64", false),
            ("windows", "x86_64") => ("win-x64", "win32-x64", true),
            ("windows", "aarch64") => ("win-arm64", "win32-arm64", true),
            _ => return None,
        };
        Some(Self {
            dir_suffix,
            runtime_key,
            archive: if windows { ArchiveKind::Zip } else { ArchiveKind::TarGz },
            windows,
        })
    }

    pub(crate) fn current() -> Option<Self> {
        Self::for_target(OS, ARCH)
    }

    /// Name of the runtime directory; also the top-level directory inside
    /// the release archive.
    pub(crate) fn directory_name(&self) -> String {
        format!("node-v{NODE_VERSION}-{}", self.dir_suffix)
    }

    pub(crate) fn download_url(&self, dist_base_url: &str) -> String {
        let extension = match self.archive {
            ArchiveKind::TarGz => "tar.gz",
            ArchiveKind::Zip => "zip",
        };
        format!(
            "{dist_base_url}/v{NODE_VERSION}/{}.{extension}",
            self.directory_name()
        )
    }

    /// Node executable relative to the runtime directory, in contract form.
    pub(crate) fn node_executable(&self) -> &'static str {
        if self.windows { "node.exe" } else { "bin/node" }
    }
}

pub(crate) fn unsupported_platform_message() -> String {
    format!("managed node runtime unsupported on {OS}/{ARCH}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supported_targets_map_to_release_names() {
        let cases = [
            ("macos", "aarch64", "darwin-arm64", "darwin-arm64", "bin/node"),
            ("macos", "x86_64", "darwin-x64", "darwin-x64", "bin/node"),
            ("linux", "aarch64", "linux-arm64", "linux-arm64", "bin/node"),
            ("linux", "x86_64", "linux-x64", "linux-x64", "bin/node"),
            ("windows", "x86_64", "win-x64", "win32-x64", "node.exe"),
            ("windows", "aarch64", "win-arm64", "win32-arm64", "node.exe"),
        ];
        for (os, arch, dir_suffix, runtime_key, executable) in cases {
            let platform = NodePlatform::for_target(os, arch).unwrap();
            assert_eq!(platform.dir_suffix, dir_suffix);
            assert_eq!(platform.runtime_key, runtime_key);
            assert_eq!(platform.node_executable(), executable);
            assert_eq!(platform.directory_name(), format!("node-v24.11.0-{dir_suffix}"));
            assert!(RUNTIME_KEYS.contains(&runtime_key));
        }
    }

    #[test]
    fn other_targets_are_unsupported() {
        assert_eq!(NodePlatform::for_target("freebsd", "x86_64"), None);
        assert_eq!(NodePlatform::for_target("linux", "riscv64"), None);
        assert_eq!(NodePlatform::for_target("windows", "x86"), None);
    }

    #[test]
    fn download_urls_point_at_the_official_release() {
        let mac = NodePlatform::for_target("macos", "aarch64").unwrap();
        assert_eq!(
            mac.download_url(DEFAULT_DIST_BASE_URL),
            "https://nodejs.org/dist/v24.11.0/node-v24.11.0-darwin-arm64.tar.gz"
        );

        let windows = NodePlatform::for_target("windows", "x86_64").unwrap();
        assert_eq!(
            windows.download_url(DEFAULT_DIST_BASE_URL),
            "https://nodejs.org/dist/v24.11.0/node-v24.11.0-win-x64.zip"
        );
    }
}
