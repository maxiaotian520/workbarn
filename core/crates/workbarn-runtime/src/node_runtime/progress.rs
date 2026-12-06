use std::sync::Arc;

use super::error::NodeRuntimeError;

/// Stage of preparing the managed Node runtime.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodeRuntimeProgressPhase {
    WaitingForLock,
    Downloading,
    Extracting,
    Validating,
    Ready,
    Failed,
}

/// Why preparing the managed Node runtime failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NodeRuntimeFailureKind {
    Timeout,
    DownloadFailed,
    HttpStatus,
    ChecksumMismatch,
    ValidationFailed,
    UnsupportedPlatform,
    BundledResourceMissing,
    BundledResourceInvalid,
    ActivationIoFailed,
    Unknown,
}

/// One progress update. `failure_kind` and `status_code` are only set for
/// [`NodeRuntimeProgressPhase::Failed`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeRuntimeProgress {
    pub phase: NodeRuntimeProgressPhase,
    pub failure_kind: Option<NodeRuntimeFailureKind>,
    pub message: Option<String>,
    pub status_code: Option<u16>,
}

impl NodeRuntimeProgress {
    fn phase(phase: NodeRuntimeProgressPhase, message: impl Into<String>) -> Self {
        Self {
            phase,
            failure_kind: None,
            message: Some(message.into()),
            status_code: None,
        }
    }

    pub fn downloading(message: impl Into<String>) -> Self {
        Self::phase(NodeRuntimeProgressPhase::Downloading, message)
    }

    pub fn validating(message: impl Into<String>) -> Self {
        Self::phase(NodeRuntimeProgressPhase::Validating, message)
    }

    pub(crate) fn waiting_for_lock(message: impl Into<String>) -> Self {
        Self::phase(NodeRuntimeProgressPhase::WaitingForLock, message)
    }

    pub(crate) fn extracting(message: impl Into<String>) -> Self {
        Self::phase(NodeRuntimeProgressPhase::Extracting, message)
    }

    pub(crate) fn ready(message: impl Into<String>) -> Self {
        Self::phase(NodeRuntimeProgressPhase::Ready, message)
    }

    pub(crate) fn failed(kind: NodeRuntimeFailureKind, message: impl Into<String>, status_code: Option<u16>) -> Self {
        Self {
            phase: NodeRuntimeProgressPhase::Failed,
            failure_kind: Some(kind),
            message: Some(message.into()),
            status_code,
        }
    }
}

/// Receives progress updates. Called synchronously from the preparation
/// path, so implementations must return quickly.
pub trait NodeRuntimeProgressReporter: Send + Sync {
    fn report(&self, update: NodeRuntimeProgress);
}

impl<F> NodeRuntimeProgressReporter for F
where
    F: Fn(NodeRuntimeProgress) + Send + Sync,
{
    fn report(&self, update: NodeRuntimeProgress) {
        self(update);
    }
}

pub type SharedNodeRuntimeProgressReporter = Arc<dyn NodeRuntimeProgressReporter>;

pub(crate) type Reporter<'a> = Option<&'a dyn NodeRuntimeProgressReporter>;

pub(crate) fn emit(reporter: Reporter<'_>, update: NodeRuntimeProgress) {
    if let Some(reporter) = reporter {
        reporter.report(update);
    }
}

/// Reports `error` as a failure, classified from the error itself.
pub(crate) fn emit_failure(reporter: Reporter<'_>, error: &NodeRuntimeError) {
    if reporter.is_some() {
        let (kind, status_code) = error.classify();
        emit(reporter, NodeRuntimeProgress::failed(kind, error.to_string(), status_code));
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    #[test]
    fn public_constructors_only_set_phase_and_message() {
        assert_eq!(
            NodeRuntimeProgress::downloading("fetching"),
            NodeRuntimeProgress {
                phase: NodeRuntimeProgressPhase::Downloading,
                failure_kind: None,
                message: Some("fetching".to_owned()),
                status_code: None,
            }
        );
        assert_eq!(
            NodeRuntimeProgress::validating(String::from("checking")),
            NodeRuntimeProgress {
                phase: NodeRuntimeProgressPhase::Validating,
                failure_kind: None,
                message: Some("checking".to_owned()),
                status_code: None,
            }
        );
    }

    #[test]
    fn closures_work_as_shared_reporters() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        let shared: SharedNodeRuntimeProgressReporter = Arc::new(move |update: NodeRuntimeProgress| {
            sink.lock().unwrap().push(update.phase);
        });
        let optional = Some(Arc::clone(&shared));

        emit(Some(shared.as_ref()), NodeRuntimeProgress::downloading("a"));
        emit(optional.as_deref(), NodeRuntimeProgress::ready("b"));
        emit(None, NodeRuntimeProgress::ready("ignored"));

        assert_eq!(
            *seen.lock().unwrap(),
            vec![NodeRuntimeProgressPhase::Downloading, NodeRuntimeProgressPhase::Ready]
        );
    }

    #[test]
    fn failures_carry_the_classified_kind_and_status() {
        let seen = Mutex::new(Vec::new());
        let reporter = |update: NodeRuntimeProgress| seen.lock().unwrap().push(update);
        let error = NodeRuntimeError::new("download archive returned HTTP 502 for https://example.invalid/node.zip");

        emit_failure(Some(&reporter), &error);

        assert_eq!(
            *seen.lock().unwrap(),
            vec![NodeRuntimeProgress {
                phase: NodeRuntimeProgressPhase::Failed,
                failure_kind: Some(NodeRuntimeFailureKind::HttpStatus),
                message: Some(error.to_string()),
                status_code: Some(502),
            }]
        );
    }
}
