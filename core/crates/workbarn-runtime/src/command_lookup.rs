use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// Script extensions tried on Windows when `PATHEXT` alone does not find a
/// bare command name. npm, pnpm and yarn install their shims as `name.cmd`,
/// and users sometimes shorten `PATHEXT`.
#[cfg(windows)]
const SCRIPT_EXTENSIONS: [&str; 3] = ["cmd", "ps1", "bat"];

/// Resolves a command name or path to an executable on disk.
///
/// Bare names are searched in the current `PATH`; names containing a path
/// separator are checked directly, relative to the current directory. Nothing
/// is cached and symlinks are not resolved.
pub fn resolve_command_path(cmd: &str) -> Option<PathBuf> {
    let cwd = std::env::current_dir().ok();
    resolve_in(cmd, std::env::var_os("PATH").as_deref(), cwd.as_deref())
}

pub(crate) fn resolve_in(cmd: &str, search_path: Option<&OsStr>, cwd: Option<&Path>) -> Option<PathBuf> {
    if cmd.is_empty() {
        return None;
    }
    if let Some(found) = find(OsStr::new(cmd), search_path, cwd) {
        return Some(found);
    }
    #[cfg(windows)]
    if Path::new(cmd).extension().is_none() {
        // Each extension gets a full pass over PATH before the next one is tried.
        for extension in SCRIPT_EXTENSIONS {
            let candidate = format!("{cmd}.{extension}");
            if let Some(found) = find(OsStr::new(&candidate), search_path, cwd) {
                return Some(found);
            }
        }
    }
    None
}

fn find(name: &OsStr, search_path: Option<&OsStr>, cwd: Option<&Path>) -> Option<PathBuf> {
    match cwd {
        Some(cwd) => which::which_in(name, search_path, cwd).ok(),
        None => which::which_in_global(name, search_path)
            .ok()
            .and_then(|mut found| found.next()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::write_executable;

    fn tool_file_name(stem: &str) -> String {
        if cfg!(windows) { format!("{stem}.exe") } else { stem.to_owned() }
    }

    #[test]
    fn finds_an_executable_in_the_search_path() {
        let dir = tempfile::tempdir().unwrap();
        let tool = write_executable(&dir.path().join(tool_file_name("widget")), "");

        let found = resolve_in("widget", Some(dir.path().as_os_str()), Some(dir.path())).unwrap();

        assert_eq!(found.file_name(), tool.file_name());
        assert_eq!(found.parent().map(dunce::simplified), Some(dunce::simplified(dir.path())));
    }

    #[test]
    fn unknown_names_resolve_to_none() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(resolve_in("no-such-widget", Some(dir.path().as_os_str()), Some(dir.path())), None);
        assert_eq!(resolve_in("", Some(dir.path().as_os_str()), Some(dir.path())), None);
        assert_eq!(resolve_command_path("workbarn-no-such-command-5d0c1e"), None);
    }

    #[test]
    fn an_absolute_path_resolves_to_itself() {
        let dir = tempfile::tempdir().unwrap();
        let tool = write_executable(&dir.path().join(tool_file_name("widget")), "");
        let empty = tempfile::tempdir().unwrap();

        let found = resolve_in(tool.to_str().unwrap(), Some(empty.path().as_os_str()), Some(empty.path())).unwrap();

        assert_eq!(found, tool);
    }

    #[test]
    fn a_relative_path_is_checked_against_the_working_directory() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("bin")).unwrap();
        write_executable(&dir.path().join("bin").join(tool_file_name("widget")), "");
        let relative = format!("bin/{}", tool_file_name("widget"));

        let found = resolve_in(&relative, None, Some(dir.path())).unwrap();

        assert!(found.is_absolute());
        assert!(found.ends_with(Path::new("bin").join(tool_file_name("widget"))));
    }

    #[cfg(unix)]
    #[test]
    fn files_without_the_execute_bit_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("widget"), "#!/bin/sh\n").unwrap();

        assert_eq!(resolve_in("widget", Some(dir.path().as_os_str()), Some(dir.path())), None);
    }

    #[cfg(windows)]
    #[test]
    fn script_extensions_are_tried_one_at_a_time_across_the_whole_path() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        std::fs::write(first.path().join("widget.ps1"), "").unwrap();
        std::fs::write(second.path().join("widget.cmd"), "").unwrap();
        let search = std::env::join_paths([first.path(), second.path()]).unwrap();

        let found = resolve_in("widget", Some(search.as_os_str()), Some(first.path())).unwrap();

        // `.cmd` in a later directory wins over `.ps1` in an earlier one.
        assert!(found.ends_with("widget.cmd"), "unexpected match: {}", found.display());
    }

    #[cfg(windows)]
    #[test]
    fn names_with_an_extension_get_no_script_fallback() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("widget.xyz.ps1"), "").unwrap();
        std::fs::write(dir.path().join("gadget.ps1"), "").unwrap();

        assert_eq!(resolve_in("widget.xyz", Some(dir.path().as_os_str()), Some(dir.path())), None);
        assert!(resolve_in("gadget", Some(dir.path().as_os_str()), Some(dir.path())).is_some());
    }
}
