//! Downloads the Node release archive and unpacks it next to the other
//! managed runtimes.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncWriteExt;

use super::error::NodeRuntimeError;
use super::install::InstallLock;
use super::platform::{ArchiveKind, NodePlatform};
use super::progress::{NodeRuntimeProgress, Reporter, emit, emit_failure};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
/// Longest allowed gap between two chunks of the response body.
const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_ATTEMPTS: usize = 2;
const PROGRESS_STEP_BYTES: u64 = 5 * 1024 * 1024;
const BYTES_PER_MB: u64 = 1024 * 1024;
const USER_AGENT: &str = concat!("workbarncore/", env!("CARGO_PKG_VERSION"));

/// What one download round works on.
pub(crate) struct DownloadTarget<'a> {
    pub platform: NodePlatform,
    pub url: &'a str,
    /// Directory the archive is unpacked into (`<runtime root>/node`).
    pub parent: &'a Path,
    /// Directory the archive's top-level folder becomes.
    pub node_root: &'a Path,
    /// Whether the system proxy configuration applies to the download.
    pub use_system_proxy: bool,
}

impl DownloadTarget<'_> {
    fn archive_path(&self) -> PathBuf {
        self.parent
            .join(format!("{}.download", self.platform.directory_name()))
    }
}

/// Downloads and unpacks the archive, retrying once right away. Only the
/// final failure is reported as `Failed`.
pub(crate) async fn download_and_extract(
    target: &DownloadTarget<'_>,
    lock: &Arc<InstallLock>,
    reporter: Reporter<'_>,
) -> Result<(), NodeRuntimeError> {
    let mut attempt = 1;
    loop {
        match download_and_extract_once(target, lock, reporter).await {
            Ok(()) => return Ok(()),
            Err(error) if attempt < DOWNLOAD_ATTEMPTS => {
                tracing::warn!(attempt, %error, "managed Node download failed; retrying");
                attempt += 1;
            }
            Err(error) => {
                emit_failure(reporter, &error);
                return Err(error);
            }
        }
    }
}

async fn download_and_extract_once(
    target: &DownloadTarget<'_>,
    lock: &Arc<InstallLock>,
    reporter: Reporter<'_>,
) -> Result<(), NodeRuntimeError> {
    let mut client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .user_agent(USER_AGENT);
    if !target.use_system_proxy {
        client = client.no_proxy();
    }
    let client = client
        .build()
        .map_err(|error| NodeRuntimeError::new(format!("build http client: {error}")))?;

    let archive = target.archive_path();
    remove_if_present(target.node_root).map_err(|error| NodeRuntimeError::io(&error))?;
    remove_if_present(&archive).map_err(|error| NodeRuntimeError::io(&error))?;

    let url = target.url;
    emit(
        reporter,
        NodeRuntimeProgress::downloading(format!("downloading managed Node runtime from {url}")),
    );
    download_archive(&client, url, &archive, reporter).await?;

    emit(
        reporter,
        NodeRuntimeProgress::extracting(format!(
            "extracting managed Node runtime into {}",
            target.parent.display()
        )),
    );
    let kind = target.platform.archive;
    let (archive_for_task, parent) = (archive.clone(), target.parent.to_path_buf());
    lock.run_blocking(move || extract_archive(kind, &archive_for_task, &parent))
        .await??;

    // A leftover archive is harmless: the next download removes it first.
    let _ = std::fs::remove_file(&archive);
    Ok(())
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    let result = match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => std::fs::remove_dir_all(path),
        Ok(_) => std::fs::remove_file(path),
        Err(error) => Err(error),
    };
    match result {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn http_error(stage: &str, url: &str, error: &reqwest::Error) -> NodeRuntimeError {
    let message = if error.is_timeout() {
        format!("{stage} timed out after {}s for {url}", REQUEST_TIMEOUT.as_secs())
    } else if error.is_connect() {
        format!("{stage} connect failed for {url}: {error}")
    } else {
        format!("{stage} failed for {url}: {error}")
    };
    NodeRuntimeError::new(message)
}

fn progress_message(url: &str, downloaded: u64, total: Option<u64>) -> String {
    let downloaded = downloaded / BYTES_PER_MB;
    match total {
        Some(total) => format!(
            "downloading managed Node runtime from {url} ({downloaded}MB / {}MB)",
            total / BYTES_PER_MB
        ),
        None => format!("downloading managed Node runtime from {url} ({downloaded}MB)"),
    }
}

/// Streams the response body of `url` into `archive`.
async fn download_archive(
    client: &reqwest::Client,
    url: &str,
    archive: &Path,
    reporter: Reporter<'_>,
) -> Result<(), NodeRuntimeError> {
    const REQUEST_STAGE: &str = "download archive";
    const BODY_STAGE: &str = "read archive body";

    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|error| http_error(REQUEST_STAGE, url, &error))?;
    let status = response.status();
    if !status.is_success() {
        return Err(NodeRuntimeError::new(format!(
            "{REQUEST_STAGE} returned HTTP {} for {url}",
            status.as_u16()
        )));
    }

    let total = response.content_length();
    let mut file = tokio::fs::File::create(archive)
        .await
        .map_err(|error| NodeRuntimeError::io(&error))?;
    let mut downloaded: u64 = 0;
    loop {
        let chunk = match tokio::time::timeout(BODY_IDLE_TIMEOUT, response.chunk()).await {
            Err(_) => {
                return Err(NodeRuntimeError::new(format!(
                    "{BODY_STAGE} timed out after {}s for {url}",
                    BODY_IDLE_TIMEOUT.as_secs()
                )));
            }
            Ok(Err(error)) => return Err(http_error(BODY_STAGE, url, &error)),
            Ok(Ok(None)) => break,
            Ok(Ok(Some(chunk))) => chunk,
        };
        file.write_all(&chunk)
            .await
            .map_err(|error| NodeRuntimeError::io(&error))?;

        let steps_before = downloaded / PROGRESS_STEP_BYTES;
        let first_chunk = downloaded == 0;
        downloaded += chunk.len() as u64;
        if first_chunk || downloaded / PROGRESS_STEP_BYTES > steps_before {
            emit(
                reporter,
                NodeRuntimeProgress::downloading(progress_message(url, downloaded, total)),
            );
        }
    }
    file.flush().await.map_err(|error| NodeRuntimeError::io(&error))?;
    Ok(())
}

fn extract_archive(kind: ArchiveKind, archive: &Path, destination: &Path) -> Result<(), NodeRuntimeError> {
    match kind {
        ArchiveKind::TarGz => extract_tar_gz(archive, destination),
        ArchiveKind::Zip => extract_zip(archive, destination),
    }
}

fn extract_tar_gz(archive: &Path, destination: &Path) -> Result<(), NodeRuntimeError> {
    let unpack = || -> io::Result<()> {
        let file = std::fs::File::open(archive)?;
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(io::BufReader::new(file)));
        tar.set_preserve_permissions(true);
        tar.unpack(destination)
    };
    unpack().map_err(|error| NodeRuntimeError::new(format!("extract tar.gz failed: {error}")))
}

fn extract_zip(archive: &Path, destination: &Path) -> Result<(), NodeRuntimeError> {
    let open = || -> zip::result::ZipResult<_> {
        let file = std::fs::File::open(archive)?;
        zip::ZipArchive::new(io::BufReader::new(file))
    };
    let mut zip = open().map_err(|error| NodeRuntimeError::new(format!("open zip failed: {error}")))?;

    for index in 0..zip.len() {
        let mut entry = zip
            .by_index(index)
            .map_err(|error| NodeRuntimeError::new(format!("read zip entry failed: {error}")))?;
        // Entries that would land outside the destination are skipped.
        let Some(relative) = entry.enclosed_name() else {
            continue;
        };
        let target = destination.join(relative);
        write_zip_entry(&mut entry, &target).map_err(|error| NodeRuntimeError::io(&error))?;
    }
    Ok(())
}

fn write_zip_entry(entry: &mut zip::read::ZipFile<'_>, target: &Path) -> io::Result<()> {
    if entry.is_dir() {
        return std::fs::create_dir_all(target);
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut file = std::fs::File::create(target)?;
    io::copy(entry, &mut file)?;
    #[cfg(unix)]
    if let Some(mode) = entry.unix_mode() {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(target, std::fs::Permissions::from_mode(mode))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;
    use crate::node_runtime::NodeRuntimeFailureKind as Kind;
    use crate::node_runtime::NodeRuntimeProgressPhase as Phase;
    use crate::test_support::{HttpFixture, Recorder};

    const WINDOWS: (&str, &str) = ("windows", "x86_64");
    const LINUX: (&str, &str) = ("linux", "x86_64");

    struct Sandbox {
        dir: tempfile::TempDir,
        platform: NodePlatform,
        lock: Arc<InstallLock>,
    }

    impl Sandbox {
        fn new((os, arch): (&str, &str)) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let lock = Arc::new(InstallLock::for_tests(dir.path()));
            Self {
                dir,
                platform: NodePlatform::for_target(os, arch).unwrap(),
                lock,
            }
        }

        fn parent(&self) -> &Path {
            self.dir.path()
        }

        fn node_root(&self) -> PathBuf {
            self.parent().join(self.platform.directory_name())
        }

        fn archive_path(&self) -> PathBuf {
            self.parent()
                .join(format!("{}.download", self.platform.directory_name()))
        }

        async fn download(&self, url: &str, reporter: Reporter<'_>) -> Result<(), NodeRuntimeError> {
            let node_root = self.node_root();
            let target = DownloadTarget {
                platform: self.platform,
                url,
                parent: self.parent(),
                node_root: &node_root,
                use_system_proxy: false,
            };
            download_and_extract(&target, &self.lock, reporter).await
        }
    }

    fn zip_archive(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (name, contents) in files {
            writer.start_file(*name, options).unwrap();
            writer.write_all(contents).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    fn tar_gz_archive(files: &[(&str, &[u8], u32)]) -> Vec<u8> {
        let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut builder = tar::Builder::new(encoder);
        for (name, contents, mode) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(contents.len() as u64);
            header.set_mode(*mode);
            header.set_cksum();
            builder.append_data(&mut header, name, *contents).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    #[tokio::test]
    async fn a_zip_release_is_downloaded_and_unpacked() {
        let sandbox = Sandbox::new(WINDOWS);
        let big = vec![7u8; 6 * 1024 * 1024];
        let body = zip_archive(&[
            ("node-v24.11.0-win-x64/node.exe", b"node"),
            ("node-v24.11.0-win-x64/node_modules/npm/bin/npm-cli.js", b"cli"),
            ("node-v24.11.0-win-x64/big.bin", &big),
        ]);
        let total_mb = body.len() as u64 / BYTES_PER_MB;
        let server = HttpFixture::start(200, body).await;
        let url = server.url("/dist/node.zip");
        let recorder = Recorder::default();
        // Leftovers of an earlier attempt are replaced.
        std::fs::create_dir_all(sandbox.node_root().join("stale")).unwrap();
        std::fs::write(sandbox.archive_path(), b"partial").unwrap();

        sandbox.download(&url, Some(&recorder)).await.unwrap();

        let node_root = sandbox.node_root();
        assert_eq!(std::fs::read(node_root.join("node.exe")).unwrap(), b"node");
        assert_eq!(
            std::fs::read(node_root.join("node_modules").join("npm").join("bin").join("npm-cli.js")).unwrap(),
            b"cli"
        );
        assert_eq!(std::fs::metadata(node_root.join("big.bin")).unwrap().len(), big.len() as u64);
        assert!(!node_root.join("stale").exists());
        assert!(!sandbox.archive_path().exists());
        assert_eq!(server.requests(), 1);

        let updates = recorder.updates();
        let phases = recorder.phases();
        let downloading = phases.iter().filter(|phase| **phase == Phase::Downloading).count();
        // The announcement, the first chunk and the 5 MiB mark.
        assert!(downloading >= 3, "{phases:?}");
        assert!(phases[..downloading].iter().all(|phase| *phase == Phase::Downloading));
        assert_eq!(phases[downloading..], [Phase::Extracting]);
        assert_eq!(
            updates[0].message,
            Some(format!("downloading managed Node runtime from {url}"))
        );
        assert_eq!(total_mb, 6);
        assert_eq!(
            updates[downloading - 1].message,
            Some(format!("downloading managed Node runtime from {url} (5MB / 6MB)"))
        );
        assert_eq!(
            updates[downloading].message,
            Some(format!(
                "extracting managed Node runtime into {}",
                sandbox.parent().display()
            ))
        );
    }

    #[tokio::test]
    async fn a_tar_gz_release_is_downloaded_and_unpacked() {
        let sandbox = Sandbox::new(LINUX);
        let body = tar_gz_archive(&[
            ("node-v24.11.0-linux-x64/bin/node", b"#!/bin/sh\necho v24.11.0\n", 0o755),
            ("node-v24.11.0-linux-x64/README.md", b"readme", 0o644),
        ]);
        let server = HttpFixture::start(200, body).await;

        sandbox.download(&server.url("/node.tar.gz"), None).await.unwrap();

        let node = sandbox.node_root().join("bin").join("node");
        assert_eq!(std::fs::read(&node).unwrap(), b"#!/bin/sh\necho v24.11.0\n");
        assert_eq!(std::fs::read(sandbox.node_root().join("README.md")).unwrap(), b"readme");
        assert!(!sandbox.archive_path().exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&node).unwrap().permissions().mode() & 0o777, 0o755);
        }
    }

    #[tokio::test]
    async fn an_http_error_is_retried_once_and_then_reported() {
        let sandbox = Sandbox::new(WINDOWS);
        let server = HttpFixture::start(404, b"not here".to_vec()).await;
        let url = server.url("/missing.zip");
        let recorder = Recorder::default();

        let error = sandbox.download(&url, Some(&recorder)).await.unwrap_err();

        assert_eq!(error.to_string(), format!("download archive returned HTTP 404 for {url}"));
        assert_eq!(server.requests(), 2);
        assert_eq!(recorder.phases(), vec![Phase::Downloading, Phase::Downloading, Phase::Failed]);
        let failed = recorder.updates().pop().unwrap();
        assert_eq!(failed.failure_kind, Some(Kind::HttpStatus));
        assert_eq!(failed.status_code, Some(404));
        assert_eq!(failed.message, Some(error.to_string()));
        assert!(!sandbox.node_root().exists());
    }

    #[tokio::test]
    async fn an_unreachable_server_is_a_download_failure() {
        let sandbox = Sandbox::new(WINDOWS);
        // A port that was just released: nothing listens on it.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let url = format!("http://127.0.0.1:{port}/node.zip");
        let recorder = Recorder::default();

        let error = sandbox.download(&url, Some(&recorder)).await.unwrap_err();

        let prefix = format!("download archive connect failed for {url}: ");
        assert!(error.to_string().starts_with(&prefix), "{error}");
        assert_eq!(recorder.updates().pop().unwrap().failure_kind, Some(Kind::DownloadFailed));
    }

    #[tokio::test]
    async fn a_corrupt_archive_fails_extraction() {
        let zip_sandbox = Sandbox::new(WINDOWS);
        let server = HttpFixture::start(200, b"this is not an archive".to_vec()).await;
        let error = zip_sandbox.download(&server.url("/node.zip"), None).await.unwrap_err();
        assert!(error.to_string().starts_with("open zip failed: "), "{error}");
        assert_eq!(server.requests(), 2);

        let tar_sandbox = Sandbox::new(LINUX);
        let recorder = Recorder::default();
        let error = tar_sandbox
            .download(&server.url("/node.tar.gz"), Some(&recorder))
            .await
            .unwrap_err();
        assert!(error.to_string().starts_with("extract tar.gz failed: "), "{error}");
        assert_eq!(recorder.updates().pop().unwrap().failure_kind, Some(Kind::DownloadFailed));
    }

    #[test]
    fn zip_entries_escaping_the_destination_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let destination = dir.path().join("out");
        std::fs::create_dir_all(&destination).unwrap();
        let archive = dir.path().join("release.zip");
        std::fs::write(
            &archive,
            zip_archive(&[("../escaped.txt", b"bad"), ("node/inside.txt", b"good")]),
        )
        .unwrap();

        extract_zip(&archive, &destination).unwrap();

        assert!(!dir.path().join("escaped.txt").exists());
        assert_eq!(std::fs::read(destination.join("node").join("inside.txt")).unwrap(), b"good");
    }

    #[test]
    fn progress_messages_use_whole_megabytes() {
        let url = "https://example.invalid/node.zip";
        assert_eq!(
            progress_message(url, 5 * BYTES_PER_MB + 17, Some(31 * BYTES_PER_MB + 900)),
            "downloading managed Node runtime from https://example.invalid/node.zip (5MB / 31MB)"
        );
        assert_eq!(
            progress_message(url, 100, None),
            "downloading managed Node runtime from https://example.invalid/node.zip (0MB)"
        );
    }
}
