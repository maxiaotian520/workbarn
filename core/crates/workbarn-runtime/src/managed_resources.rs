//! Process-wide settings for managed resources (where they live, whether the
//! installer's bundled copy must be used) and directory export for packaging.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU8, Ordering};

use walkdir::WalkDir;

/// Overrides the location of the resources shipped with the installer.
const BUNDLED_ROOT_ENV: &str = "WORKBARN_BUNDLED_MANAGED_RESOURCES";
const BUNDLED_ROOT_DIR: &str = "managed-resources";

static RUNTIME_ROOT: OnceLock<PathBuf> = OnceLock::new();
static MODE: AtomicU8 = AtomicU8::new(ManagedResourcesMode::Download as u8);

/// Where managed resources may come from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagedResourcesMode {
    /// Use only what the installer shipped; never fall back to downloading.
    Bundled,
    /// Ignore installer resources and download what is missing.
    Download,
}

/// Anchors managed runtime state under `<data_dir>/runtime`. Only the first
/// call in a process takes effect; nothing is created on disk here.
pub fn init(data_dir: impl AsRef<Path>) {
    let requested = data_dir.as_ref().join("runtime");
    let active = RUNTIME_ROOT.get_or_init(|| requested.clone());
    if *active != requested {
        tracing::warn!(
            active = %active.display(),
            requested = %requested.display(),
            "managed runtime root is already initialised; keeping the first value"
        );
    }
}

pub fn set_managed_resources_mode(mode: ManagedResourcesMode) {
    MODE.store(mode as u8, Ordering::SeqCst);
}

pub(crate) fn managed_resources_mode() -> ManagedResourcesMode {
    if MODE.load(Ordering::SeqCst) == ManagedResourcesMode::Bundled as u8 {
        ManagedResourcesMode::Bundled
    } else {
        ManagedResourcesMode::Download
    }
}

/// The directory holding managed runtimes: the one set by [`init`], or a
/// per-user cache directory when `init` was never called.
pub(crate) fn runtime_root() -> Option<PathBuf> {
    match RUNTIME_ROOT.get() {
        Some(root) => Some(root.clone()),
        None => dirs::cache_dir().map(|cache| cache.join("workbarn").join("runtime")),
    }
}

/// Root of the resources shipped with the installer. The environment variable
/// is read on every call; the directory is not required to exist.
pub(crate) fn bundled_root() -> Option<PathBuf> {
    if let Some(configured) = std::env::var_os(BUNDLED_ROOT_ENV).filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(configured));
    }
    let executable = std::env::current_exe().ok()?;
    let executable = dunce::canonicalize(&executable).unwrap_or(executable);
    Some(executable.parent()?.join(BUNDLED_ROOT_DIR))
}

/// Copies `source_root` to `<root>/node/<directory_name>` and returns that path.
pub fn export_node_runtime_to_root(root: &Path, source_root: &Path, directory_name: &str) -> io::Result<PathBuf> {
    let destination = root.join("node").join(directory_name);
    replace_directory(source_root, &destination)?;
    Ok(destination)
}

/// Makes `destination` an exact copy of the directory `source`, replacing
/// whatever was there. Symlinks are recreated, not followed. On error the
/// destination may be left incomplete.
pub(crate) fn replace_directory(source: &Path, destination: &Path) -> io::Result<()> {
    if !source.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("managed resource source missing: {}", source.display()),
        ));
    }
    if is_same_location(source, destination) {
        return Ok(());
    }
    remove_existing(destination)?;
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent)?;
    }

    // Directory permissions are applied last so a read-only source directory
    // does not block writing its own contents.
    let mut directories = Vec::new();
    for entry in WalkDir::new(source).follow_links(false) {
        let entry = entry?;
        let relative = entry.path().strip_prefix(source).map_err(io::Error::other)?;
        let target = destination.join(relative);
        let file_type = entry.file_type();
        if file_type.is_symlink() {
            copy_symlink(entry.path(), &target)?;
        } else if file_type.is_dir() {
            std::fs::create_dir(&target)?;
            directories.push((target, entry.metadata()?.permissions()));
        } else {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    for (directory, permissions) in directories.into_iter().rev() {
        std::fs::set_permissions(directory, permissions)?;
    }
    Ok(())
}

fn is_same_location(source: &Path, destination: &Path) -> bool {
    if source == destination {
        return true;
    }
    match (std::fs::canonicalize(source), std::fs::canonicalize(destination)) {
        (Ok(source), Ok(destination)) => source == destination,
        _ => false,
    }
}

fn remove_existing(path: &Path) -> io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

#[cfg(unix)]
fn copy_symlink(link: &Path, target: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(std::fs::read_link(link)?, target)
}

#[cfg(windows)]
fn copy_symlink(link: &Path, target: &Path) -> io::Result<()> {
    let points_to = std::fs::read_link(link)?;
    // Windows has distinct link kinds for directories and files.
    if std::fs::metadata(link).is_ok_and(|metadata| metadata.is_dir()) {
        std::os::windows::fs::symlink_dir(points_to, target)
    } else {
        std::os::windows::fs::symlink_file(points_to, target)
    }
}

#[cfg(not(any(unix, windows)))]
fn copy_symlink(link: &Path, target: &Path) -> io::Result<()> {
    std::fs::copy(link, target).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, contents: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents).unwrap();
    }

    fn read(path: &Path) -> String {
        std::fs::read_to_string(path).unwrap()
    }

    #[test]
    fn the_destination_becomes_an_exact_copy() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let destination = temp.path().join("nested").join("destination");
        write(&source.join("top.txt"), "top");
        write(&source.join("bin").join("deep").join("tool"), "tool");
        std::fs::create_dir_all(source.join("empty")).unwrap();
        write(&destination.join("stale.txt"), "stale");
        write(&destination.join("bin").join("stale-tool"), "stale");

        replace_directory(&source, &destination).unwrap();

        assert_eq!(read(&destination.join("top.txt")), "top");
        assert_eq!(read(&destination.join("bin").join("deep").join("tool")), "tool");
        assert!(destination.join("empty").is_dir());
        assert!(!destination.join("stale.txt").exists());
        assert!(!destination.join("bin").join("stale-tool").exists());
    }

    #[test]
    fn a_missing_source_is_not_found() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("missing");
        let destination = temp.path().join("destination");
        write(&destination.join("keep.txt"), "keep");

        let error = replace_directory(&source, &destination).unwrap_err();

        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert_eq!(error.to_string(), format!("managed resource source missing: {}", source.display()));
        assert_eq!(read(&destination.join("keep.txt")), "keep");
    }

    #[test]
    fn copying_a_directory_onto_itself_changes_nothing() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        write(&source.join("keep.txt"), "keep");

        replace_directory(&source, &source).unwrap();
        // Same place, spelled differently.
        replace_directory(&source, &source.join("..").join("source")).unwrap();

        assert_eq!(read(&source.join("keep.txt")), "keep");
    }

    #[test]
    fn export_places_the_runtime_under_node() {
        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("runtime");
        let out = temp.path().join("out");
        write(&source.join("bin").join("node"), "node");
        write(&source.join("blank_user_npmrc"), "");

        let exported = export_node_runtime_to_root(&out, &source, "node-v24.11.0-linux-x64").unwrap();

        assert_eq!(exported, out.join("node").join("node-v24.11.0-linux-x64"));
        assert_eq!(read(&exported.join("bin").join("node")), "node");
        assert_eq!(read(&exported.join("blank_user_npmrc")), "");
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_and_permissions_survive_the_copy() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let source = temp.path().join("source");
        let destination = temp.path().join("destination");
        write(&source.join("lib").join("cli.js"), "cli");
        write(&source.join("bin").join("tool"), "#!/bin/sh\n");
        std::fs::set_permissions(source.join("bin").join("tool"), std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink("../lib/cli.js", source.join("bin").join("npm")).unwrap();
        std::os::unix::fs::symlink("../lib", source.join("bin").join("libdir")).unwrap();
        std::fs::set_permissions(source.join("lib"), std::fs::Permissions::from_mode(0o555)).unwrap();

        let result = replace_directory(&source, &destination);
        // Restore write access so the temporary directories can be removed.
        std::fs::set_permissions(source.join("lib"), std::fs::Permissions::from_mode(0o755)).unwrap();
        result.unwrap();

        let link = destination.join("bin").join("npm");
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_link(&link).unwrap(), Path::new("../lib/cli.js"));
        assert_eq!(read(&link), "cli");
        let directory_link = destination.join("bin").join("libdir");
        assert!(std::fs::symlink_metadata(&directory_link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_link(&directory_link).unwrap(), Path::new("../lib"));
        let tool_mode = std::fs::metadata(destination.join("bin").join("tool")).unwrap().permissions().mode();
        assert_eq!(tool_mode & 0o777, 0o755);
        let lib_mode = std::fs::metadata(destination.join("lib")).unwrap().permissions().mode();
        assert_eq!(lib_mode & 0o777, 0o555);
        std::fs::set_permissions(destination.join("lib"), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
}
