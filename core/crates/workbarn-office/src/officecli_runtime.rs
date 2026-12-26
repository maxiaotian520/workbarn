use std::ffi::{OsStr, OsString};
#[cfg(test)]
use std::path::Path;
use std::path::PathBuf;

use workbarn_runtime::resolve_command_path;

// One release that was looked at, instead of whatever a remote install script brings today. To move to a newer one,
// check it (scripts/workbarn/supply-chain/vet.mjs) and replace the version together with all checksums, which GitHub
// lists for each file of a release.
const OFFICECLI_VERSION: &str = "v1.0.166";
// The mirror comes first: GitHub is unreachable from many server deployments (workbarn#3212 follow-up). Where the file
// comes from does not matter for safety, its checksum has to match.
const OFFICECLI_MIRROR: &str = "https://d.officecli.ai/releases/download";
const OFFICECLI_GITHUB: &str = "https://github.com/iOfficeAI/OfficeCli/releases/download";
const WINDOWS_X64: &str = "bb070c12e3b232d478232f1e701b897ceb9ef4bef1a2a606a79fcf58de0a8dbf";
const WINDOWS_ARM64: &str = "234bd60b050120398fb32340acd6f69214967522735934356307dff6223c3f27";
const MAC_X64: &str = "aa7cb6605b69fc56b148ca9e9701cf297ec691c34720ff65fe5e2d41ba404f46";
const MAC_ARM64: &str = "d5ab604d33670a299af6e72e473eaae9c3509bdf81b71782b6f3ca22eae3417b";
const LINUX_X64: &str = "bb1ca1f22ea3b10be89a305e285f00e2469d2fe83b7f41a3fcd6625e26b44712";
const LINUX_ARM64: &str = "32f97bb909cf591696789e718cb437373bb74b5095dae104ea9d858fcd284f9e";
const ALPINE_X64: &str = "d6e0e3cd4dc1a199aa797b1d03c578bd0f560ebf83cdb812ac1f1ab35d49ed01";
const ALPINE_ARM64: &str = "dccfd00df21f4de097613ff5ee2524233b020cb0592f56aab38140fae011dab0";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OfficecliInstallPlatform {
    Unix,
    Windows,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OfficecliInstallCommand {
    pub program: OsString,
    pub args: Vec<OsString>,
}

pub(crate) fn resolve_officecli_path() -> Option<PathBuf> {
    resolve_command_path("officecli").or_else(resolve_known_officecli_install_path)
}

pub(crate) fn install_command() -> OfficecliInstallCommand {
    if cfg!(windows) {
        install_command_for_platform(OfficecliInstallPlatform::Windows)
    } else {
        install_command_for_platform(OfficecliInstallPlatform::Unix)
    }
}

pub(crate) fn install_command_for_platform(platform: OfficecliInstallPlatform) -> OfficecliInstallCommand {
    match platform {
        OfficecliInstallPlatform::Windows => OfficecliInstallCommand {
            program: OsString::from("powershell.exe"),
            args: vec![
                OsString::from("-NoProfile"),
                OsString::from("-ExecutionPolicy"),
                OsString::from("Bypass"),
                OsString::from("-Command"),
                OsString::from(windows_script()),
            ],
        },
        OfficecliInstallPlatform::Unix => OfficecliInstallCommand {
            program: OsString::from("bash"),
            args: vec![OsString::from("-lc"), OsString::from(unix_script())],
        },
    }
}

fn windows_script() -> String {
    format!(
        r#"$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$arch = if ($env:PROCESSOR_ARCHITEW6432) {{ $env:PROCESSOR_ARCHITEW6432 }} else {{ $env:PROCESSOR_ARCHITECTURE }}
if ($arch -eq 'ARM64') {{ $name='officecli-win-arm64.exe'; $sum='{WINDOWS_ARM64}' }} else {{ $name='officecli-win-x64.exe'; $sum='{WINDOWS_X64}' }}
$dir = Join-Path $env:LOCALAPPDATA 'OfficeCli'; [IO.Directory]::CreateDirectory($dir) | Out-Null
$new = Join-Path $dir 'officecli.exe.new'
foreach ($base in '{OFFICECLI_MIRROR}', '{OFFICECLI_GITHUB}') {{
  try {{ Invoke-WebRequest -UseBasicParsing -Uri "$base/{OFFICECLI_VERSION}/$name" -OutFile $new }} catch {{ continue }}
  if ((Get-FileHash -LiteralPath $new -Algorithm SHA256).Hash -ne $sum) {{ Remove-Item -LiteralPath $new -Force; continue }}
  Move-Item -LiteralPath $new -Destination (Join-Path $dir 'officecli.exe') -Force
  $path = [Environment]::GetEnvironmentVariable('Path', 'User')
  if (($path -split ';') -notcontains $dir) {{ [Environment]::SetEnvironmentVariable('Path', "$path;$dir".TrimStart(';'), 'User') }}
  & (Join-Path $dir 'officecli.exe') config autoUpdate false | Out-Null
  exit 0
}}
exit 1"#
    )
}

fn unix_script() -> String {
    format!(
        r#"set -u
musl=; if ldd --version 2>&1 | grep -qi musl; then musl=1; fi
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) name=officecli-mac-arm64; sum={MAC_ARM64} ;;
  Darwin-x86_64) name=officecli-mac-x64; sum={MAC_X64} ;;
  Linux-x86_64) name=officecli-linux-x64; sum={LINUX_X64}
    if [ -n "$musl" ]; then name=officecli-linux-alpine-x64; sum={ALPINE_X64}; fi ;;
  Linux-aarch64|Linux-arm64) name=officecli-linux-arm64; sum={LINUX_ARM64}
    if [ -n "$musl" ]; then name=officecli-linux-alpine-arm64; sum={ALPINE_ARM64}; fi ;;
  *) echo "no OfficeCLI for this system" >&2; exit 1 ;;
esac
dir="$HOME/.local/bin"; mkdir -p "$dir"; new="$dir/officecli.new"
for base in {OFFICECLI_MIRROR} {OFFICECLI_GITHUB}; do
  curl -fsSL "$base/{OFFICECLI_VERSION}/$name" -o "$new" || continue
  got=$( (sha256sum "$new" 2>/dev/null || shasum -a 256 "$new") | cut -d' ' -f1)
  if [ "$got" != "$sum" ]; then rm -f "$new"; continue; fi
  chmod +x "$new" && mv -f "$new" "$dir/officecli" || exit 1
  "$dir/officecli" config autoUpdate false >/dev/null 2>&1
  exit 0
done
exit 1"#
    )
}

fn resolve_known_officecli_install_path() -> Option<PathBuf> {
    resolve_known_officecli_install_path_from_env(
        std::env::var_os("HOME").as_deref(),
        std::env::var_os("LOCALAPPDATA").as_deref(),
    )
}

fn resolve_known_officecli_install_path_from_env(
    home: Option<&OsStr>,
    local_app_data: Option<&OsStr>,
) -> Option<PathBuf> {
    let mut candidates = Vec::new();

    if let Some(local_app_data) = local_app_data {
        candidates.push(PathBuf::from(local_app_data).join("OfficeCli").join("officecli.exe"));
    }

    if let Some(home) = home {
        candidates.push(PathBuf::from(home).join(".local").join("bin").join("officecli"));
    }

    candidates.into_iter().find(|path| path.is_file())
}

#[cfg(test)]
pub(crate) fn resolve_officecli_path_from_env_for_test(
    path_env: Option<&OsStr>,
    home: Option<&Path>,
    local_app_data: Option<&Path>,
) -> Option<PathBuf> {
    find_officecli_in_path(path_env).or_else(|| {
        resolve_known_officecli_install_path_from_env(home.map(Path::as_os_str), local_app_data.map(Path::as_os_str))
    })
}

#[cfg(test)]
fn find_officecli_in_path(path_env: Option<&OsStr>) -> Option<PathBuf> {
    let path_env = path_env?;
    for dir in std::env::split_paths(path_env) {
        let candidate = dir.join("officecli");
        if candidate.is_file() {
            return Some(candidate);
        }

        #[cfg(windows)]
        {
            let candidate = dir.join("officecli.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(test)]
pub(crate) fn install_command_for_test(platform: OfficecliInstallPlatform) -> OfficecliInstallCommand {
    install_command_for_platform(platform)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_marker_file(path: &std::path::Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"#!/bin/sh\nexit 0\n").unwrap();
    }

    #[test]
    fn officecli_resolution_uses_path_binary_not_legacy_prefix() {
        let tmp = tempfile::tempdir().unwrap();
        let path_bin = tmp.path().join("path-bin").join("officecli");
        let legacy_bin = ["runtime", "node", "tools", "officecli", "bin", "officecli"]
            .into_iter()
            .fold(tmp.path().to_path_buf(), |path, segment| path.join(segment));
        write_marker_file(&path_bin);
        write_marker_file(&legacy_bin);

        let path_env = std::env::join_paths([path_bin.parent().unwrap()]).unwrap();
        let resolved = resolve_officecli_path_from_env_for_test(Some(&path_env), Some(tmp.path()), None);

        assert_eq!(resolved, Some(path_bin));
    }

    #[test]
    fn officecli_resolution_discovers_windows_installer_location() {
        let tmp = tempfile::tempdir().unwrap();
        let local_app_data = tmp.path().join("LocalAppData");
        let officecli_exe = local_app_data.join("OfficeCli").join("officecli.exe");
        std::fs::create_dir_all(officecli_exe.parent().unwrap()).unwrap();
        std::fs::write(&officecli_exe, b"fake exe").unwrap();

        let resolved = resolve_officecli_path_from_env_for_test(None, None, Some(&local_app_data));

        assert_eq!(resolved, Some(officecli_exe));
    }

    // A remote script that is run unread, or a release that nobody looked at, must not come back.
    #[test]
    fn installer_takes_one_pinned_release_and_checks_it() {
        for platform in [OfficecliInstallPlatform::Unix, OfficecliInstallPlatform::Windows] {
            let command = install_command_for_test(platform);
            let text = format!("{:?}", command.args);
            for word in ["install.sh", "install.ps1", "iex", "latest"] {
                assert!(!text.contains(word), "{platform:?} installer must not use {word}");
            }
            assert!(text.contains(OFFICECLI_VERSION));
            assert!(text.contains("autoUpdate false"));
        }
        let unix = unix_script();
        assert!(unix.contains(LINUX_X64) && unix.contains("sha256sum"));
        let windows = windows_script();
        assert!(windows.contains(WINDOWS_X64) && windows.contains("Get-FileHash"));
    }

    // Servers that cannot reach GitHub (the common case on mainland-China
    // clouds, see workbarn#3212 follow-up) must still be able to install.
    #[test]
    fn installer_tries_mirror_before_github() {
        for script in [unix_script(), windows_script()] {
            assert!(script.find(OFFICECLI_MIRROR).is_some());
            assert!(script.find(OFFICECLI_MIRROR) < script.find(OFFICECLI_GITHUB));
        }
    }
}
