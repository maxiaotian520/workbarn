use std::fmt;

use super::progress::NodeRuntimeFailureKind;

/// Failure to resolve a command or to prepare the managed Node runtime.
///
/// `Display` is the bare message; callers show it to users and scan it for
/// keywords, so the wording of each message is part of the contract.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeRuntimeError {
    message: String,
    kind: Option<NodeRuntimeFailureKind>,
}

impl NodeRuntimeError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            kind: None,
        }
    }

    /// An error whose failure kind is fixed instead of derived from its text.
    pub(crate) fn with_kind(message: impl Into<String>, kind: NodeRuntimeFailureKind) -> Self {
        Self {
            message: message.into(),
            kind: Some(kind),
        }
    }

    /// An I/O failure reported with the system's own wording.
    pub(crate) fn io(error: &std::io::Error) -> Self {
        Self::new(error.to_string())
    }

    /// The failure kind and, for HTTP failures, the status code to report.
    pub(crate) fn classify(&self) -> (NodeRuntimeFailureKind, Option<u16>) {
        match self.kind {
            Some(kind) => (kind, None),
            None => classify_message(&self.message),
        }
    }
}

impl fmt::Display for NodeRuntimeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for NodeRuntimeError {}

/// The digits following the first `http ` that is directly followed by one.
fn http_status_digits(text: &str) -> Option<&str> {
    const MARKER: &str = "http ";
    text.match_indices(MARKER).find_map(|(index, _)| {
        let rest = &text[index + MARKER.len()..];
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        (digits > 0).then(|| &rest[..digits])
    })
}

/// Maps a message to a failure kind by keyword; the first matching rule wins.
fn classify_message(message: &str) -> (NodeRuntimeFailureKind, Option<u16>) {
    use NodeRuntimeFailureKind as Kind;

    let text = message.to_lowercase();
    let has = |needle: &str| text.contains(needle);

    if has("timed out") {
        return (Kind::Timeout, None);
    }
    if let Some(digits) = http_status_digits(&text) {
        return (Kind::HttpStatus, digits.parse().ok());
    }
    let kind = if has("unsupported") {
        Kind::UnsupportedPlatform
    } else if has("bundled node runtime missing") || has("bundled managed resources root unavailable") {
        Kind::BundledResourceMissing
    } else if has("bundled node runtime is invalid") || has("bundled node runtime failed validation") {
        Kind::BundledResourceInvalid
    } else if has("checksum mismatch") {
        Kind::ChecksumMismatch
    } else if has("validate") || has("executable missing") || has("entrypoint missing") {
        Kind::ValidationFailed
    } else if has("download") || has("extract") || has("connect failed") {
        Kind::DownloadFailed
    } else {
        Kind::Unknown
    };
    (kind, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use NodeRuntimeFailureKind as Kind;

    fn classify(message: &str) -> (Kind, Option<u16>) {
        NodeRuntimeError::new(message).classify()
    }

    #[test]
    fn display_is_the_bare_message() {
        let error = NodeRuntimeError::new("command 'x' not found in PATH");

        assert_eq!(error.to_string(), "command 'x' not found in PATH");
        assert_eq!(format!("{error}"), "command 'x' not found in PATH");
        let boxed: Box<dyn std::error::Error + Send + Sync + 'static> = Box::new(error);
        assert_eq!(boxed.to_string(), "command 'x' not found in PATH");
    }

    #[test]
    fn messages_are_classified_by_keyword() {
        let cases = [
            ("bundled Node runtime missing under /opt/app/node", Kind::BundledResourceMissing),
            ("bundled managed resources root unavailable", Kind::BundledResourceMissing),
            ("bundled Node runtime failed validation under X: boom", Kind::BundledResourceInvalid),
            ("bundled Node runtime is invalid under X: access denied", Kind::BundledResourceInvalid),
            (
                "download archive timed out after 600s for https://nodejs.org/dist/x.zip",
                Kind::Timeout,
            ),
            ("read archive body timed out after 30s for https://nodejs.org/x", Kind::Timeout),
            ("managed node runtime unsupported on freebsd/x86_64", Kind::UnsupportedPlatform),
            ("extract tar.gz failed: unexpected end of file", Kind::DownloadFailed),
            (
                "download archive connect failed for https://nodejs.org/x: refused",
                Kind::DownloadFailed,
            ),
            ("checksum mismatch for node.zip", Kind::ChecksumMismatch),
            ("managed node executable missing: /r/node/bin/node", Kind::ValidationFailed),
            ("managed npm entrypoint missing under /r/node", Kind::ValidationFailed),
            ("npm exited with exit status: 7", Kind::Unknown),
            ("managed node runtime directory missing: /r/node", Kind::Unknown),
            ("managed node runtime root unavailable", Kind::Unknown),
        ];
        for (message, kind) in cases {
            assert_eq!(classify(message), (kind, None), "{message}");
        }
    }

    #[test]
    fn http_failures_carry_their_status_code() {
        assert_eq!(
            classify("download archive returned HTTP 502 for https://nodejs.org/dist/x.zip"),
            (Kind::HttpStatus, Some(502))
        );
        assert_eq!(
            classify("download archive returned HTTP 404 for http://127.0.0.1:1/x"),
            (Kind::HttpStatus, Some(404))
        );
        // Without digits right after it, `http ` is not a status.
        assert_eq!(classify("http client download failed"), (Kind::DownloadFailed, None));
    }

    #[test]
    fn earlier_rules_win_over_later_ones() {
        assert_eq!(
            classify("download archive returned HTTP 504 for x: gateway timed out"),
            (Kind::Timeout, None)
        );
        assert_eq!(
            classify("bundled Node runtime failed validation under X: unsupported engine"),
            (Kind::UnsupportedPlatform, None)
        );
    }

    #[test]
    fn an_explicit_kind_overrides_the_message() {
        let error = NodeRuntimeError::with_kind(
            "bundled Node runtime activation copy failed after 3 attempts under X: timed out",
            Kind::ActivationIoFailed,
        );

        assert_eq!(error.classify(), (Kind::ActivationIoFailed, None));
    }
}
