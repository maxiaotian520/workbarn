//! The embedded logo files and what is needed to serve each of them.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::sync::LazyLock;

use sha2::{Digest, Sha256};

/// `(relative path, file bytes)` for every file under `assets/logos/`,
/// produced by the build script.
static EMBEDDED: &[(&str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/logo_table.rs"));

static CATALOG: LazyLock<HashMap<&'static str, Logo>> = LazyLock::new(|| {
    EMBEDDED
        .iter()
        .map(|&(path, bytes)| (path, Logo::new(path, bytes)))
        .collect()
});

const FALLBACK_CONTENT_TYPE: &str = "application/octet-stream";

/// One embedded logo, ready to be written into a response.
pub(crate) struct Logo {
    pub(crate) bytes: &'static [u8],
    pub(crate) content_type: &'static str,
    /// Strong validator: the quoted lowercase hex SHA-256 of `bytes`.
    pub(crate) etag: String,
}

impl Logo {
    fn new(path: &str, bytes: &'static [u8]) -> Self {
        Self {
            bytes,
            content_type: content_type_for(path),
            etag: strong_etag(bytes),
        }
    }

    /// Whether an `If-None-Match` header value says the client already has
    /// this exact file. Weak validators never match.
    pub(crate) fn satisfies_if_none_match(&self, header_value: &str) -> bool {
        header_value
            .split(',')
            .map(str::trim)
            .any(|candidate| candidate == "*" || candidate == self.etag)
    }
}

/// Looks up a logo by its normalized relative path. The comparison is exact
/// and case-sensitive on every platform.
pub(crate) fn find(path: &str) -> Option<&'static Logo> {
    CATALOG.get(path)
}

fn strong_etag(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut etag = String::with_capacity(digest.len() * 2 + 2);
    etag.push('"');
    for byte in digest {
        // Writing to a String cannot fail.
        let _ = write!(etag, "{byte:02x}");
    }
    etag.push('"');
    etag
}

/// Picks the media type from the file extension alone.
fn content_type_for(path: &str) -> &'static str {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    let Some((_, extension)) = file_name.rsplit_once('.') else {
        return FALLBACK_CONTENT_TYPE;
    };
    match extension.to_ascii_lowercase().as_str() {
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        _ => FALLBACK_CONTENT_TYPE,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_type_follows_the_extension() {
        assert_eq!(content_type_for("ai-major/claude.svg"), "image/svg+xml");
        assert_eq!(content_type_for("ai-china/minimax.png"), "image/png");
        assert_eq!(content_type_for("a/B.PNG"), "image/png");
        assert_eq!(content_type_for("photo.jpeg"), "image/jpeg");
    }

    #[test]
    fn unknown_or_missing_extension_falls_back_to_octet_stream() {
        assert_eq!(content_type_for("a/readme"), FALLBACK_CONTENT_TYPE);
        assert_eq!(content_type_for("a.dir/readme"), FALLBACK_CONTENT_TYPE);
        assert_eq!(content_type_for("a/file.xyz"), FALLBACK_CONTENT_TYPE);
    }

    #[test]
    fn etag_is_quoted_lowercase_sha256() {
        // SHA-256 of the empty input.
        assert_eq!(
            strong_etag(b""),
            "\"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\""
        );
    }

    #[test]
    fn if_none_match_accepts_wildcard_and_exact_values_only() {
        let logo = find("ai-major/claude.svg").expect("embedded logo");
        let etag = logo.etag.clone();
        assert!(logo.satisfies_if_none_match("*"));
        assert!(logo.satisfies_if_none_match(&etag));
        assert!(logo.satisfies_if_none_match(&format!("\"other\" ,  {etag}")));
        assert!(!logo.satisfies_if_none_match("\"other\""));
        assert!(!logo.satisfies_if_none_match(&format!("W/{etag}")));
        assert!(!logo.satisfies_if_none_match(etag.trim_matches('"')));
        assert!(!logo.satisfies_if_none_match(""));
    }

    #[test]
    fn lookup_is_exact_and_case_sensitive() {
        assert!(find("ai-major/claude.svg").is_some());
        assert!(find("AI-MAJOR/claude.svg").is_none());
        assert!(find("ai-major/Claude.svg").is_none());
        assert!(find("ai-major").is_none());
        assert!(find("").is_none());
    }

    #[test]
    fn every_embedded_file_is_in_the_catalog() {
        assert_eq!(EMBEDDED.len(), 65);
        assert_eq!(CATALOG.len(), EMBEDDED.len());
    }
}
