//! Shared fixtures for the unit tests.

use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::node_runtime::{NodePlatform, NodeRuntimeProgress, NodeRuntimeProgressPhase, NodeRuntimeProgressReporter};

/// On Windows a fake runtime needs a real `node.exe`. The fixture uses a copy
/// of the running test binary under that name; this start-up hook makes such
/// a copy behave like `node --version` and exit before the test harness runs.
#[cfg(windows)]
mod fake_node_exe {
    #[used]
    #[unsafe(link_section = ".CRT$XCU")]
    static RUN_AS_FAKE_NODE: extern "C" fn() = run_as_fake_node;

    extern "C" fn run_as_fake_node() {
        let invoked_as_node = std::env::current_exe()
            .ok()
            .and_then(|path| path.file_name().map(|name| name.eq_ignore_ascii_case("node.exe")))
            .unwrap_or(false);
        if invoked_as_node {
            println!("v24.11.0");
            std::process::exit(0);
        }
    }
}

/// Writes a file that the platform can execute.
#[cfg(unix)]
pub(crate) fn write_executable(path: &Path, contents: &str) -> PathBuf {
    use std::io::Write;
    use std::process::{Command, Stdio};

    // The file is written by a child process. A write handle opened here could
    // be inherited by a child forked concurrently by another test, and
    // executing the script would then fail with ETXTBSY.
    let mut writer = Command::new("/bin/sh")
        .args(["-c", r#"cat > "$1" && chmod 755 "$1""#, "sh"])
        .arg(path)
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    writer
        .stdin
        .take()
        .unwrap()
        .write_all(contents.as_bytes())
        .unwrap();
    assert!(writer.wait().unwrap().success());
    path.to_path_buf()
}

#[cfg(not(unix))]
pub(crate) fn write_executable(path: &Path, contents: &str) -> PathBuf {
    std::fs::write(path, contents).unwrap();
    path.to_path_buf()
}

pub(crate) fn env_value(env: &[(OsString, OsString)], name: &str) -> PathBuf {
    env.iter()
        .find(|(key, _)| key == OsStr::new(name))
        .map(|(_, value)| PathBuf::from(value))
        .unwrap_or_else(|| panic!("{name} is not set"))
}

/// Collects progress updates.
#[derive(Default)]
pub(crate) struct Recorder {
    updates: Mutex<Vec<NodeRuntimeProgress>>,
}

impl Recorder {
    pub(crate) fn updates(&self) -> Vec<NodeRuntimeProgress> {
        self.updates.lock().unwrap().clone()
    }

    pub(crate) fn phases(&self) -> Vec<NodeRuntimeProgressPhase> {
        self.updates().iter().map(|update| update.phase).collect()
    }
}

impl NodeRuntimeProgressReporter for Recorder {
    fn report(&self, update: NodeRuntimeProgress) {
        self.updates.lock().unwrap().push(update);
    }
}

/// Captures log output of the current thread while it is alive.
///
/// A single process-wide subscriber is installed once and writes into the
/// buffer of whichever capture is active on the emitting thread. A scoped
/// (`set_default`) subscriber is not enough here: tests running in parallel
/// without one can leave callsites cached as disabled.
pub(crate) struct LogCapture {
    buffer: Arc<Mutex<Vec<u8>>>,
}

thread_local! {
    static ACTIVE_CAPTURE: std::cell::RefCell<Option<Arc<Mutex<Vec<u8>>>>> =
        const { std::cell::RefCell::new(None) };
}

struct ThreadCaptureWriter;

impl io::Write for ThreadCaptureWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        ACTIVE_CAPTURE.with(|active| {
            if let Some(buffer) = active.borrow().as_ref() {
                buffer.lock().unwrap().extend_from_slice(bytes);
            }
        });
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl LogCapture {
    pub(crate) fn start() -> Self {
        static INSTALL: std::sync::Once = std::sync::Once::new();
        INSTALL.call_once(|| {
            let subscriber = tracing_subscriber::fmt()
                .with_ansi(false)
                .with_max_level(tracing::Level::DEBUG)
                .with_writer(|| ThreadCaptureWriter)
                .finish();
            // Ignore the error if some other code already set a global one.
            let _ = tracing::subscriber::set_global_default(subscriber);
        });
        let buffer = Arc::new(Mutex::new(Vec::new()));
        ACTIVE_CAPTURE.with(|active| *active.borrow_mut() = Some(Arc::clone(&buffer)));
        Self { buffer }
    }

    pub(crate) fn contents(&self) -> String {
        String::from_utf8_lossy(&self.buffer.lock().unwrap()).into_owned()
    }
}

impl Drop for LogCapture {
    fn drop(&mut self) {
        ACTIVE_CAPTURE.with(|active| *active.borrow_mut() = None);
    }
}

/// How a fake `npm` or `npx` answers `--version`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PackageTool {
    /// Prints a version.
    Working,
    /// The launcher does not exist.
    Missing,
    /// Complains on stderr and exits with 7.
    AlwaysFails,
    /// Fails like `AlwaysFails` on the first two calls.
    FailsTwiceThenWorks,
    /// Exits successfully without a parsable version line.
    PrintsNoVersion,
}

/// A stand-in for an unpacked Node release, laid out the way the installer
/// bundles it: `<bundle root>/node/node-v<version>-<platform>/`.
pub(crate) struct FakeRuntime {
    dir: tempfile::TempDir,
    root: PathBuf,
}

impl FakeRuntime {
    pub(crate) fn new(npm: PackageTool, npx: PackageTool) -> Self {
        Self::build(true, npm, npx)
    }

    pub(crate) fn without_node() -> Self {
        Self::build(false, PackageTool::Working, PackageTool::Working)
    }

    fn build(with_node: bool, npm: PackageTool, npx: PackageTool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir
            .path()
            .join("bundle")
            .join("node")
            .join(Self::directory_name());
        let bin = if cfg!(windows) { root.clone() } else { root.join("bin") };
        std::fs::create_dir_all(&bin).unwrap();
        let fake = Self { dir, root };

        if with_node {
            install_fake_node(&bin);
        }
        for (name, behavior) in [("npm", npm), ("npx", npx)] {
            if behavior != PackageTool::Missing {
                let launcher = if cfg!(windows) { format!("{name}.cmd") } else { name.to_owned() };
                write_executable(&bin.join(launcher), &package_tool_script(name, behavior, &fake.calls_file(name)));
            }
        }
        fake
    }

    fn directory_name() -> String {
        NodePlatform::current()
            .expect("tests run on a supported platform")
            .directory_name()
    }

    /// The runtime directory itself.
    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    /// What `WORKBARN_BUNDLED_MANAGED_RESOURCES` would point at.
    pub(crate) fn bundle_root(&self) -> &Path {
        self.root.parent().and_then(Path::parent).unwrap()
    }

    /// Call counters live outside the runtime directory so they survive it
    /// being copied or deleted.
    fn calls_file(&self, tool: &str) -> PathBuf {
        self.dir.path().join(format!("{tool}-calls"))
    }

    pub(crate) fn npm_calls(&self) -> usize {
        std::fs::read_to_string(self.calls_file("npm"))
            .map(|calls| calls.lines().count())
            .unwrap_or(0)
    }

    /// The runtime packed like the official release archive for this platform.
    pub(crate) fn release_archive(&self) -> Vec<u8> {
        let top_level = Self::directory_name();
        if cfg!(windows) {
            zip_directory(&self.root, &top_level)
        } else {
            let encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
            let mut archive = tar::Builder::new(encoder);
            archive.append_dir_all(&top_level, &self.root).unwrap();
            archive.into_inner().unwrap().finish().unwrap()
        }
    }
}

fn zip_directory(directory: &Path, top_level: &str) -> Vec<u8> {
    use std::io::Write;

    let mut writer = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for entry in walkdir::WalkDir::new(directory) {
        let entry = entry.unwrap();
        if !entry.file_type().is_file() {
            continue;
        }
        let relative: Vec<String> = entry
            .path()
            .strip_prefix(directory)
            .unwrap()
            .components()
            .map(|component| component.as_os_str().to_string_lossy().into_owned())
            .collect();
        writer
            .start_file(format!("{top_level}/{}", relative.join("/")), options)
            .unwrap();
        writer.write_all(&std::fs::read(entry.path()).unwrap()).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

#[cfg(windows)]
fn install_fake_node(bin: &Path) {
    let this_binary = std::env::current_exe().unwrap();
    let node = bin.join("node.exe");
    if std::fs::hard_link(&this_binary, &node).is_err() {
        std::fs::copy(&this_binary, &node).unwrap();
    }
}

#[cfg(not(windows))]
fn install_fake_node(bin: &Path) {
    write_executable(&bin.join("node"), "#!/bin/sh\necho v24.11.0\n");
}

#[cfg(windows)]
fn package_tool_script(name: &str, behavior: PackageTool, calls: &Path) -> String {
    let calls = calls.display();
    let record = format!("@echo off\r\necho call>>\"{calls}\"\r\n");
    let fail = "echo unsupported engine 1>&2\r\nexit /b 7\r\n";
    match behavior {
        PackageTool::Working | PackageTool::Missing => format!("{record}echo 11.6.1\r\n"),
        PackageTool::AlwaysFails => format!("{record}{fail}"),
        PackageTool::FailsTwiceThenWorks => format!(
            "{record}set calls=0\r\nfor /f \"usebackq\" %%l in (\"{calls}\") do set /a calls+=1\r\n\
             if %calls% GEQ 3 goto ok\r\n{fail}:ok\r\necho 11.6.1\r\n"
        ),
        PackageTool::PrintsNoVersion => format!("{record}echo {name} version 11.6.1\r\n"),
    }
}

#[cfg(not(windows))]
fn package_tool_script(name: &str, behavior: PackageTool, calls: &Path) -> String {
    let calls = calls.display();
    let record = format!("#!/bin/sh\necho call >> '{calls}'\n");
    let fail = "echo 'unsupported engine' >&2\nexit 7\n";
    match behavior {
        PackageTool::Working | PackageTool::Missing => format!("{record}echo 11.6.1\n"),
        PackageTool::AlwaysFails => format!("{record}{fail}"),
        PackageTool::FailsTwiceThenWorks => {
            format!("{record}if [ \"$(wc -l < '{calls}')\" -lt 3 ]; then\n{fail}fi\necho 11.6.1\n")
        }
        PackageTool::PrintsNoVersion => format!("{record}echo '{name} version 11.6.1'\n"),
    }
}

/// A local HTTP server that answers every request with the same response.
pub(crate) struct HttpFixture {
    address: std::net::SocketAddr,
    requests: Arc<AtomicUsize>,
    server: tokio::task::JoinHandle<()>,
}

impl HttpFixture {
    pub(crate) async fn start(status: u16, body: Vec<u8>) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&requests);
        let body = Arc::new(body);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                counter.fetch_add(1, Ordering::SeqCst);
                let body = Arc::clone(&body);
                tokio::spawn(async move {
                    // Read the request head, then answer and close.
                    let mut head = Vec::new();
                    let mut buffer = [0u8; 1024];
                    while !head.windows(4).any(|window| window == b"\r\n\r\n") {
                        match stream.read(&mut buffer).await {
                            Ok(read) if read > 0 => head.extend_from_slice(&buffer[..read]),
                            _ => return,
                        }
                    }
                    let header = format!(
                        "HTTP/1.1 {status} Fixture\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(header.as_bytes()).await;
                    let _ = stream.write_all(&body).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        Self {
            address,
            requests,
            server,
        }
    }

    pub(crate) fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.address)
    }

    pub(crate) fn requests(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }
}

impl Drop for HttpFixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}
