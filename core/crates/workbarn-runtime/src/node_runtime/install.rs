//! Makes sure a validated Node runtime exists on disk: reuse what is there,
//! copy the installer's bundled runtime, or download the official release.

use std::fs::{File, OpenOptions, TryLockError};
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use super::download::{DownloadTarget, download_and_extract};
use super::error::NodeRuntimeError;
use super::platform::{DEFAULT_DIST_BASE_URL, NodePlatform, unsupported_platform_message};
use super::progress::{NodeRuntimeFailureKind, NodeRuntimeProgress, Reporter, emit, emit_failure};
use super::validate::validate_runtime;
use super::{ResolvedNodeRuntime, RuntimeSource};
use crate::managed_resources::{
    ManagedResourcesMode, bundled_root, managed_resources_mode, replace_directory, runtime_root,
};

const INSTALL_LOCK_FILE: &str = "node-runtime-install.lock";
/// Pause after each failed activation copy; the count is the attempt limit.
const ACTIVATION_COPY_BACKOFF: [Duration; 3] = [
    Duration::from_millis(250),
    Duration::from_millis(500),
    Duration::from_millis(1000),
];

/// Everything the installation depends on, captured once per call so the
/// logic can run against explicit inputs.
#[derive(Debug, Clone)]
pub(crate) struct InstallEnv {
    pub platform: Option<NodePlatform>,
    /// Directory that holds managed runtimes (`<data dir>/runtime`).
    pub runtime_root: Option<PathBuf>,
    pub mode: ManagedResourcesMode,
    /// Root of the installer's resources; only consulted in bundled mode.
    pub bundled_root: Option<PathBuf>,
    pub dist_base_url: String,
    pub use_system_proxy: bool,
}

impl InstallEnv {
    /// Snapshot of the process-wide configuration.
    pub(crate) fn from_process() -> Self {
        let mode = managed_resources_mode();
        Self {
            platform: NodePlatform::current(),
            runtime_root: runtime_root(),
            mode,
            bundled_root: match mode {
                ManagedResourcesMode::Bundled => bundled_root(),
                ManagedResourcesMode::Download => None,
            },
            dist_base_url: DEFAULT_DIST_BASE_URL.to_owned(),
            use_system_proxy: true,
        }
    }
}

/// Exclusive, cross-process lock on the runtime directory, held for the
/// whole installation and released when the last handle is dropped.
pub(crate) struct InstallLock {
    file: File,
}

impl InstallLock {
    /// Runs blocking work off the async threads. The task keeps the lock
    /// alive, so work that outlives a cancelled caller still excludes other
    /// installers until it is done.
    pub(crate) async fn run_blocking<T, F>(self: &Arc<Self>, work: F) -> Result<T, NodeRuntimeError>
    where
        F: FnOnce() -> T + Send + 'static,
        T: Send + 'static,
    {
        let hold = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let _hold = hold;
            work()
        })
        .await
        .map_err(|error| NodeRuntimeError::new(format!("background task failed: {error}")))
    }

    #[cfg(test)]
    pub(crate) fn for_tests(directory: &Path) -> Self {
        let file = open_lock_file(directory).unwrap();
        file.try_lock().unwrap();
        Self { file }
    }
}

impl Drop for InstallLock {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

fn open_lock_file(directory: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join(INSTALL_LOCK_FILE))
}

/// Takes the install lock, waiting for another process if necessary. The
/// wait happens on a blocking thread; if the caller goes away meanwhile, the
/// lock is released as soon as it is obtained.
async fn acquire_install_lock(directory: &Path, reporter: Reporter<'_>) -> io::Result<Arc<InstallLock>> {
    let file = open_lock_file(directory)?;
    match file.try_lock() {
        Ok(()) => return Ok(Arc::new(InstallLock { file })),
        Err(TryLockError::WouldBlock) => {}
        Err(TryLockError::Error(error)) => return Err(error),
    }

    emit(
        reporter,
        NodeRuntimeProgress::waiting_for_lock("waiting for another process to finish preparing managed Node"),
    );
    let lock = tokio::task::spawn_blocking(move || file.lock().map(|()| InstallLock { file }))
        .await
        .map_err(io::Error::other)??;
    Ok(Arc::new(lock))
}

/// The in-process side of runtime preparation: the last runtime that passed
/// validation, and a lock that lets one task install at a time.
pub(crate) struct RuntimeState {
    cache: Mutex<Option<ResolvedNodeRuntime>>,
    install_lock: tokio::sync::Mutex<()>,
}

impl RuntimeState {
    pub(crate) const fn new() -> Self {
        Self {
            cache: Mutex::new(None),
            install_lock: tokio::sync::Mutex::const_new(()),
        }
    }

    fn cached(&self) -> Option<ResolvedNodeRuntime> {
        self.cache.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn set_cached(&self, runtime: Option<ResolvedNodeRuntime>) {
        *self.cache.lock().unwrap_or_else(PoisonError::into_inner) = runtime;
    }

    fn remember(&self, runtime: ResolvedNodeRuntime) -> ResolvedNodeRuntime {
        tracing::info!(
            root = %runtime.root.display(),
            version = %runtime.version,
            source = runtime.source.label(),
            "using managed Node runtime"
        );
        self.set_cached(Some(runtime.clone()));
        runtime
    }

    /// Re-validates the cached runtime. `None` when nothing is cached or the
    /// cached runtime no longer works (the cache is cleared in that case).
    async fn revalidate_cached(&self, env: &InstallEnv, reporter: Reporter<'_>) -> Option<ResolvedNodeRuntime> {
        let cached = self.cached()?;
        let platform = env.platform?;
        match validate_runtime(platform, &cached.root, reporter).await {
            Ok(runtime) => Some(runtime),
            Err(error) => {
                tracing::warn!(
                    root = %cached.root.display(),
                    %error,
                    "cached managed Node runtime is no longer usable"
                );
                self.set_cached(None);
                None
            }
        }
    }

    pub(crate) async fn ensure(
        &self,
        env: &InstallEnv,
        reporter: Reporter<'_>,
    ) -> Result<ResolvedNodeRuntime, NodeRuntimeError> {
        // Fast path: silent, no lock.
        if let Some(runtime) = self.revalidate_cached(env, None).await {
            return Ok(self.remember(runtime));
        }
        self.ensure_exclusively(env, reporter).await
    }

    /// The slow path: one task at a time.
    pub(crate) async fn ensure_exclusively(
        &self,
        env: &InstallEnv,
        reporter: Reporter<'_>,
    ) -> Result<ResolvedNodeRuntime, NodeRuntimeError> {
        let _installing = self.install_lock.lock().await;

        // Another task may have finished the installation while this one waited.
        if let Some(runtime) = self.revalidate_cached(env, reporter).await {
            emit(reporter, NodeRuntimeProgress::ready(ready_message(&runtime)));
            return Ok(self.remember(runtime));
        }

        let runtime = install(env, reporter).await?;
        Ok(self.remember(runtime))
    }
}

fn ready_message(runtime: &ResolvedNodeRuntime) -> String {
    format!("{} Node runtime {} is ready", runtime.source.label(), runtime.version)
}

async fn install(env: &InstallEnv, reporter: Reporter<'_>) -> Result<ResolvedNodeRuntime, NodeRuntimeError> {
    let Some(platform) = env.platform else {
        let error = NodeRuntimeError::new(unsupported_platform_message());
        emit_failure(reporter, &error);
        return Err(error);
    };
    let Some(runtime_root) = env.runtime_root.as_deref() else {
        return Err(NodeRuntimeError::new("managed node runtime root unavailable"));
    };
    let parent = runtime_root.join("node");
    std::fs::create_dir_all(&parent).map_err(|error| NodeRuntimeError::io(&error))?;
    let lock = acquire_install_lock(&parent, reporter)
        .await
        .map_err(|error| NodeRuntimeError::io(&error))?;

    // Whoever held the lock before may have installed it already.
    let node_root = parent.join(platform.directory_name());
    match validate_runtime(platform, &node_root, None).await {
        Ok(runtime) => return Ok(runtime),
        Err(error) if node_root.exists() => {
            tracing::warn!(root = %node_root.display(), %error, "managed Node runtime on disk is not usable");
        }
        Err(_) => tracing::debug!(root = %node_root.display(), "managed Node runtime is not installed yet"),
    }

    if env.mode == ManagedResourcesMode::Bundled {
        // Bundled mode never falls back to downloading.
        return match activate_bundled(env, platform, &node_root, &lock, reporter).await {
            Ok(runtime) => {
                emit(reporter, NodeRuntimeProgress::ready(ready_message(&runtime)));
                Ok(runtime)
            }
            Err(error) => {
                emit_failure(reporter, &error);
                Err(error)
            }
        };
    }

    let url = platform.download_url(&env.dist_base_url);
    let target = DownloadTarget {
        platform,
        url: &url,
        parent: &parent,
        node_root: &node_root,
        use_system_proxy: env.use_system_proxy,
    };
    download_and_extract(&target, &lock, reporter).await?;
    let first_error = match validate_runtime(platform, &node_root, reporter).await {
        Ok(runtime) => {
            emit(reporter, NodeRuntimeProgress::ready(ready_message(&runtime)));
            return Ok(runtime);
        }
        Err(error) => error,
    };

    tracing::warn!(error = %first_error, "downloaded managed Node runtime failed validation; downloading again");
    let _ = std::fs::remove_dir_all(&node_root);
    download_and_extract(&target, &lock, reporter).await?;
    match validate_runtime(platform, &node_root, reporter).await {
        Ok(runtime) => {
            emit(reporter, NodeRuntimeProgress::ready(ready_message(&runtime)));
            Ok(runtime)
        }
        Err(second_error) => {
            let error = NodeRuntimeError::new(format!("{first_error}; retry failed: {second_error}"));
            // The failure kind follows the retry's own error.
            let (kind, status_code) = second_error.classify();
            emit(reporter, NodeRuntimeProgress::failed(kind, error.to_string(), status_code));
            Err(error)
        }
    }
}

/// Copies the installer's Node runtime into place and validates the copy.
async fn activate_bundled(
    env: &InstallEnv,
    platform: NodePlatform,
    node_root: &Path,
    lock: &Arc<InstallLock>,
    reporter: Reporter<'_>,
) -> Result<ResolvedNodeRuntime, NodeRuntimeError> {
    let Some(bundled_root) = env.bundled_root.as_deref() else {
        return Err(NodeRuntimeError::new("bundled managed resources root unavailable"));
    };
    let source = bundled_root.join("node").join(platform.directory_name());
    if !source.is_dir() {
        return Err(NodeRuntimeError::new(format!(
            "bundled Node runtime missing under {}",
            source.display()
        )));
    }

    emit(
        reporter,
        NodeRuntimeProgress::extracting(format!("activating bundled Node runtime from {}", source.display())),
    );
    let copy = || {
        let (from, to) = (source.clone(), node_root.to_path_buf());
        async move {
            lock.run_blocking(move || replace_directory(&from, &to))
                .await
                .map_err(io::Error::other)?
        }
    };
    retry_activation_copy(copy)
        .await
        .map_err(|failure| failure.into_error(&source))?;

    match validate_runtime(platform, node_root, reporter).await {
        Ok(mut runtime) => {
            runtime.source = RuntimeSource::Bundled;
            Ok(runtime)
        }
        Err(error) => {
            let _ = std::fs::remove_dir_all(node_root);
            Err(NodeRuntimeError::new(format!(
                "bundled Node runtime failed validation under {}: {error}",
                source.display()
            )))
        }
    }
}

#[derive(Debug)]
enum ActivationCopyFailure {
    /// The bundled files themselves cannot be copied; retrying is pointless.
    Permanent(io::Error),
    /// Only transient errors were seen, on every attempt.
    Exhausted(io::Error),
}

impl ActivationCopyFailure {
    fn into_error(self, source: &Path) -> NodeRuntimeError {
        match self {
            Self::Permanent(error) => NodeRuntimeError::new(format!(
                "bundled Node runtime is invalid under {}: {error}",
                source.display()
            )),
            // The resource is fine and the copy may succeed later, so this
            // must not be reported as a broken installation.
            Self::Exhausted(error) => NodeRuntimeError::with_kind(
                format!(
                    "bundled Node runtime activation copy failed after {} attempts under {}: {error}",
                    ACTIVATION_COPY_BACKOFF.len(),
                    source.display()
                ),
                NodeRuntimeFailureKind::ActivationIoFailed,
            ),
        }
    }
}

/// Errors that tend to clear up on their own: an interrupted call, or (on
/// Windows) files briefly held by another process such as a virus scanner.
fn is_transient_copy_error(error: &io::Error) -> bool {
    /// ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION, ERROR_NO_SYSTEM_RESOURCES.
    const TRANSIENT_WINDOWS_CODES: [i32; 3] = [32, 33, 1450];

    error.kind() == io::ErrorKind::Interrupted
        || (cfg!(windows)
            && error
                .raw_os_error()
                .is_some_and(|code| TRANSIENT_WINDOWS_CODES.contains(&code)))
}

async fn retry_activation_copy<F, Fut>(mut copy: F) -> Result<(), ActivationCopyFailure>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = io::Result<()>>,
{
    let mut last_error = None;
    for (attempt, backoff) in ACTIVATION_COPY_BACKOFF.into_iter().enumerate() {
        match copy().await {
            Ok(()) => return Ok(()),
            Err(error) if is_transient_copy_error(&error) => {
                tracing::warn!(
                    attempt = attempt + 1,
                    os_error = ?error.raw_os_error(),
                    %error,
                    "bundled Node runtime copy hit a transient error"
                );
                last_error = Some(error);
                tokio::time::sleep(backoff).await;
            }
            Err(error) => return Err(ActivationCopyFailure::Permanent(error)),
        }
    }
    Err(ActivationCopyFailure::Exhausted(
        last_error.unwrap_or_else(|| io::Error::other("copy was not attempted")),
    ))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::node_runtime::NodeRuntimeFailureKind as Kind;
    use crate::node_runtime::NodeRuntimeProgressPhase as Phase;
    use crate::test_support::{FakeRuntime, HttpFixture, PackageTool, Recorder};

    fn platform() -> NodePlatform {
        NodePlatform::current().expect("tests run on a supported platform")
    }

    struct Sandbox {
        data: tempfile::TempDir,
        state: RuntimeState,
    }

    impl Sandbox {
        fn new() -> Self {
            Self {
                data: tempfile::tempdir().unwrap(),
                state: RuntimeState::new(),
            }
        }

        fn runtime_root(&self) -> PathBuf {
            self.data.path().join("runtime")
        }

        fn parent(&self) -> PathBuf {
            self.runtime_root().join("node")
        }

        fn node_root(&self) -> PathBuf {
            self.parent().join(platform().directory_name())
        }

        fn env(&self, mode: ManagedResourcesMode, bundled_root: Option<&Path>) -> InstallEnv {
            InstallEnv {
                platform: Some(platform()),
                runtime_root: Some(self.runtime_root()),
                mode,
                bundled_root: bundled_root.map(Path::to_path_buf),
                // Nothing listens here: a download attempt fails fast.
                dist_base_url: "http://127.0.0.1:9".to_owned(),
                use_system_proxy: false,
            }
        }

        fn bundled(&self, fake: &FakeRuntime) -> InstallEnv {
            self.env(ManagedResourcesMode::Bundled, Some(fake.bundle_root()))
        }
    }

    fn failure_kinds(recorder: &Recorder) -> Vec<Kind> {
        recorder
            .updates()
            .iter()
            .filter_map(|update| update.failure_kind)
            .collect()
    }

    #[tokio::test]
    async fn the_bundled_runtime_is_copied_validated_and_cached() {
        let fake = FakeRuntime::new(PackageTool::FailsTwiceThenWorks, PackageTool::Working);
        let sandbox = Sandbox::new();
        let env = sandbox.bundled(&fake);
        let recorder = Recorder::default();

        let runtime = sandbox.state.ensure(&env, Some(&recorder)).await.unwrap();

        assert_eq!(runtime.root, sandbox.node_root());
        assert_eq!(runtime.version, "24.11.0");
        assert_eq!(runtime.source, RuntimeSource::Bundled);
        assert_eq!(fake.npm_calls(), 3);
        assert_eq!(recorder.phases(), vec![Phase::Extracting, Phase::Validating, Phase::Ready]);
        let updates = recorder.updates();
        assert_eq!(
            updates[0].message,
            Some(format!("activating bundled Node runtime from {}", fake.root().display()))
        );
        assert_eq!(updates[2].message.as_deref(), Some("bundled Node runtime 24.11.0 is ready"));
        assert!(sandbox.parent().join(INSTALL_LOCK_FILE).is_file());
        assert!(runtime.npx.program.starts_with(sandbox.data.path()));

        // A cache hit re-validates silently.
        let again = Recorder::default();
        let cached = sandbox.state.ensure(&env, Some(&again)).await.unwrap();
        assert_eq!(cached.root, runtime.root);
        assert_eq!(cached.source, RuntimeSource::Managed);
        assert!(again.updates().is_empty());
    }

    #[tokio::test]
    async fn a_bundled_runtime_that_fails_validation_is_removed() {
        let fake = FakeRuntime::new(PackageTool::AlwaysFails, PackageTool::Working);
        let sandbox = Sandbox::new();
        let recorder = Recorder::default();

        let error = sandbox
            .state
            .ensure(&sandbox.bundled(&fake), Some(&recorder))
            .await
            .unwrap_err();

        let message = error.to_string();
        let prefix = format!(
            "bundled Node runtime failed validation under {}: npm exited with ",
            fake.root().display()
        );
        assert!(message.starts_with(&prefix), "{message}");
        assert!(message.contains("exit"), "{message}");
        assert_eq!(fake.npm_calls(), 3);
        assert!(!sandbox.node_root().exists());
        // No download was attempted.
        assert_eq!(
            recorder.phases(),
            vec![Phase::Extracting, Phase::Validating, Phase::Failed, Phase::Failed]
        );
        assert_eq!(failure_kinds(&recorder), vec![Kind::ValidationFailed, Kind::BundledResourceInvalid]);
        assert_eq!(recorder.updates().pop().unwrap().message, Some(message));
    }

    #[tokio::test]
    async fn a_missing_bundled_runtime_is_an_error_not_a_download() {
        let bundle = tempfile::tempdir().unwrap();
        let sandbox = Sandbox::new();
        let env = sandbox.env(ManagedResourcesMode::Bundled, Some(bundle.path()));
        let recorder = Recorder::default();

        let error = sandbox.state.ensure(&env, Some(&recorder)).await.unwrap_err();

        let source = bundle.path().join("node").join(platform().directory_name());
        assert_eq!(
            error.to_string(),
            format!("bundled Node runtime missing under {}", source.display())
        );
        assert_eq!(recorder.phases(), vec![Phase::Failed]);
        assert_eq!(failure_kinds(&recorder), vec![Kind::BundledResourceMissing]);

        let no_root = sandbox.env(ManagedResourcesMode::Bundled, None);
        let error = sandbox.state.ensure(&no_root, None).await.unwrap_err();
        assert_eq!(error.to_string(), "bundled managed resources root unavailable");
    }

    #[tokio::test]
    async fn a_deleted_runtime_is_activated_again() {
        let fake = FakeRuntime::new(PackageTool::Working, PackageTool::Working);
        let sandbox = Sandbox::new();
        let env = sandbox.bundled(&fake);
        sandbox.state.ensure(&env, None).await.unwrap();
        std::fs::remove_dir_all(sandbox.node_root()).unwrap();
        let recorder = Recorder::default();

        let runtime = sandbox.state.ensure(&env, Some(&recorder)).await.unwrap();

        assert_eq!(runtime.root, sandbox.node_root());
        assert!(runtime.node.program.is_file());
        assert_eq!(recorder.phases(), vec![Phase::Extracting, Phase::Validating, Phase::Ready]);
    }

    #[tokio::test]
    async fn a_runtime_already_on_disk_is_used_silently() {
        let fake = FakeRuntime::new(PackageTool::Working, PackageTool::Working);
        let sandbox = Sandbox::new();
        replace_directory(fake.root(), &sandbox.node_root()).unwrap();
        // Download mode with an unreachable server: only the disk can satisfy this.
        let env = sandbox.env(ManagedResourcesMode::Download, None);
        let recorder = Recorder::default();

        let runtime = sandbox.state.ensure(&env, Some(&recorder)).await.unwrap();

        assert_eq!(runtime.root, sandbox.node_root());
        assert_eq!(runtime.source, RuntimeSource::Managed);
        assert!(recorder.updates().is_empty());
    }

    #[tokio::test]
    async fn the_cache_is_rechecked_after_waiting_for_the_install_lock() {
        let fake = FakeRuntime::new(PackageTool::Working, PackageTool::Working);
        let sandbox = Sandbox::new();
        let env = sandbox.bundled(&fake);
        sandbox.state.ensure(&env, None).await.unwrap();
        let recorder = Recorder::default();

        let runtime = sandbox
            .state
            .ensure_exclusively(&env, Some(&recorder))
            .await
            .unwrap();

        assert_eq!(runtime.root, sandbox.node_root());
        assert_eq!(recorder.phases(), vec![Phase::Validating, Phase::Ready]);
        assert_eq!(
            recorder.updates()[1].message.as_deref(),
            Some("managed Node runtime 24.11.0 is ready")
        );
    }

    #[tokio::test]
    async fn concurrent_callers_share_one_installation() {
        let fake = FakeRuntime::new(PackageTool::Working, PackageTool::Working);
        let sandbox = Sandbox::new();
        let env = sandbox.bundled(&fake);
        let (first, second) = (Recorder::default(), Recorder::default());

        let (a, b) = tokio::join!(
            sandbox.state.ensure(&env, Some(&first)),
            sandbox.state.ensure(&env, Some(&second))
        );

        assert_eq!(a.unwrap().root, b.unwrap().root);
        let mut phases = [first.phases(), second.phases()];
        phases.sort_by_key(Vec::len);
        assert_eq!(phases[0], vec![Phase::Validating, Phase::Ready]);
        assert_eq!(phases[1], vec![Phase::Extracting, Phase::Validating, Phase::Ready]);
    }

    #[tokio::test]
    async fn a_lock_held_elsewhere_is_waited_for() {
        let fake = FakeRuntime::new(PackageTool::Working, PackageTool::Working);
        let sandbox = Sandbox::new();
        let env = sandbox.bundled(&fake);
        std::fs::create_dir_all(sandbox.parent()).unwrap();
        let other_holder = InstallLock::for_tests(&sandbox.parent());
        let recorder = Recorder::default();

        let release = async {
            while recorder.phases().is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            drop(other_holder);
        };
        let (runtime, ()) = tokio::join!(sandbox.state.ensure(&env, Some(&recorder)), release);

        runtime.unwrap();
        assert_eq!(
            recorder.phases(),
            vec![Phase::WaitingForLock, Phase::Extracting, Phase::Validating, Phase::Ready]
        );
        assert_eq!(
            recorder.updates()[0].message.as_deref(),
            Some("waiting for another process to finish preparing managed Node")
        );
    }

    #[tokio::test]
    async fn unsupported_platforms_and_missing_roots_fail_early() {
        let sandbox = Sandbox::new();
        let recorder = Recorder::default();
        let mut env = sandbox.env(ManagedResourcesMode::Download, None);
        env.platform = None;

        let error = sandbox.state.ensure(&env, Some(&recorder)).await.unwrap_err();
        assert_eq!(error.to_string(), unsupported_platform_message());
        assert_eq!(failure_kinds(&recorder), vec![Kind::UnsupportedPlatform]);
        assert!(!sandbox.runtime_root().exists());

        let recorder = Recorder::default();
        let mut env = sandbox.env(ManagedResourcesMode::Download, None);
        env.runtime_root = None;
        let error = sandbox.state.ensure(&env, Some(&recorder)).await.unwrap_err();
        assert_eq!(error.to_string(), "managed node runtime root unavailable");
        assert!(recorder.updates().is_empty());
    }

    #[tokio::test]
    async fn download_mode_ignores_bundled_resources() {
        let fake = FakeRuntime::new(PackageTool::Working, PackageTool::Working);
        let sandbox = Sandbox::new();
        let server = HttpFixture::start(404, Vec::new()).await;
        let mut env = sandbox.env(ManagedResourcesMode::Download, Some(fake.bundle_root()));
        env.dist_base_url = server.url("/dist");
        let recorder = Recorder::default();

        let error = sandbox.state.ensure(&env, Some(&recorder)).await.unwrap_err();

        let url = platform().download_url(&env.dist_base_url);
        assert_eq!(error.to_string(), format!("download archive returned HTTP 404 for {url}"));
        assert_eq!(server.requests(), 2);
        assert_eq!(recorder.phases(), vec![Phase::Downloading, Phase::Downloading, Phase::Failed]);
        let failed = recorder.updates().pop().unwrap();
        assert_eq!(failed.failure_kind, Some(Kind::HttpStatus));
        assert_eq!(failed.status_code, Some(404));
        assert!(!sandbox.node_root().exists());
    }

    #[tokio::test]
    async fn a_downloaded_release_is_validated_and_reported_ready() {
        let fake = FakeRuntime::new(PackageTool::Working, PackageTool::Working);
        let sandbox = Sandbox::new();
        let server = HttpFixture::start(200, fake.release_archive()).await;
        let mut env = sandbox.env(ManagedResourcesMode::Download, None);
        env.dist_base_url = server.url("/dist");
        let recorder = Recorder::default();

        let runtime = sandbox.state.ensure(&env, Some(&recorder)).await.unwrap();

        assert_eq!(runtime.root, sandbox.node_root());
        assert_eq!(runtime.version, "24.11.0");
        assert_eq!(runtime.source, RuntimeSource::Managed);
        assert_eq!(server.requests(), 1);
        let phases = recorder.phases();
        let downloading = phases.iter().filter(|phase| **phase == Phase::Downloading).count();
        assert!(downloading >= 2, "{phases:?}");
        assert!(phases[..downloading].iter().all(|phase| *phase == Phase::Downloading));
        assert_eq!(phases[downloading..], [Phase::Extracting, Phase::Validating, Phase::Ready]);
        assert_eq!(
            recorder.updates().pop().unwrap().message.as_deref(),
            Some("managed Node runtime 24.11.0 is ready")
        );
        let archive = sandbox
            .parent()
            .join(format!("{}.download", platform().directory_name()));
        assert!(!archive.exists());
    }

    #[tokio::test]
    async fn a_download_that_never_validates_reports_both_errors() {
        let fake = FakeRuntime::new(PackageTool::PrintsNoVersion, PackageTool::Working);
        let sandbox = Sandbox::new();
        let server = HttpFixture::start(200, fake.release_archive()).await;
        let mut env = sandbox.env(ManagedResourcesMode::Download, None);
        env.dist_base_url = server.url("/dist");
        let recorder = Recorder::default();

        let error = sandbox.state.ensure(&env, Some(&recorder)).await.unwrap_err();

        let single = "npm returned non-semver version output 'npm version 11.6.1'";
        assert_eq!(error.to_string(), format!("{single}; retry failed: {single}"));
        assert_eq!(server.requests(), 2);
        assert_eq!(
            failure_kinds(&recorder),
            vec![Kind::ValidationFailed, Kind::ValidationFailed, Kind::Unknown]
        );
        assert_eq!(recorder.updates().pop().unwrap().message, Some(error.to_string()));
    }

    fn interrupted() -> io::Error {
        io::Error::from(io::ErrorKind::Interrupted)
    }

    #[tokio::test(start_paused = true)]
    async fn a_transient_copy_error_is_retried() {
        let calls = AtomicUsize::new(0);

        let result = retry_activation_copy(|| {
            let call = calls.fetch_add(1, Ordering::SeqCst);
            async move { if call == 0 { Err(interrupted()) } else { Ok(()) } }
        })
        .await;

        assert!(result.is_ok());
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn transient_copy_errors_give_up_after_three_attempts() {
        let calls = AtomicUsize::new(0);
        let started = tokio::time::Instant::now();

        let failure = retry_activation_copy(|| {
            calls.fetch_add(1, Ordering::SeqCst);
            async { Err(interrupted()) }
        })
        .await
        .unwrap_err();

        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert_eq!(started.elapsed(), Duration::from_millis(1750));
        assert!(matches!(failure, ActivationCopyFailure::Exhausted(_)));
        let error = failure.into_error(Path::new("bundle"));
        assert!(
            error
                .to_string()
                .starts_with("bundled Node runtime activation copy failed after 3 attempts under bundle: "),
            "{error}"
        );
        assert_eq!(error.classify(), (Kind::ActivationIoFailed, None));
    }

    #[tokio::test(start_paused = true)]
    async fn a_permanent_copy_error_is_not_retried() {
        let calls = AtomicUsize::new(0);

        let failure = retry_activation_copy(|| {
            calls.fetch_add(1, Ordering::SeqCst);
            async { Err(io::Error::from(io::ErrorKind::PermissionDenied)) }
        })
        .await
        .unwrap_err();

        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(matches!(failure, ActivationCopyFailure::Permanent(_)));
        let error = failure.into_error(Path::new("bundle"));
        assert!(
            error
                .to_string()
                .starts_with("bundled Node runtime is invalid under bundle: "),
            "{error}"
        );
        assert_eq!(error.classify(), (Kind::BundledResourceInvalid, None));
    }

    #[test]
    fn windows_sharing_errors_are_transient_only_on_windows() {
        assert!(is_transient_copy_error(&interrupted()));
        for code in [1450, 32, 33] {
            assert_eq!(is_transient_copy_error(&io::Error::from_raw_os_error(code)), cfg!(windows), "{code}");
        }
        assert!(!is_transient_copy_error(&io::Error::from(io::ErrorKind::PermissionDenied)));
        assert!(!is_transient_copy_error(&io::Error::from(io::ErrorKind::NotFound)));
    }

    #[test]
    fn ensure_is_send() {
        fn assert_send<T: Send>(_: &T) {}
        static STATE: RuntimeState = RuntimeState::new();
        let env = InstallEnv::from_process();
        assert_send(&STATE.ensure(&env, None));
    }
}
