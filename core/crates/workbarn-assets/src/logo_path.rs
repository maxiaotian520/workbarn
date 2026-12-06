//! Turns the wildcard part of a request path into a catalog key.
//!
//! The rules are purely textual so they give the same answer on every
//! operating system.

/// Returns the normalized `/`-separated key, or `None` when the path must be
/// refused outright.
///
/// Refused: backslashes, colons, a leading `/`, any `..` segment, and paths
/// that name nothing once empty and `.` segments are dropped.
pub(crate) fn normalize(raw: &str) -> Option<String> {
    if raw.contains(['\\', ':']) || raw.starts_with('/') {
        return None;
    }

    let mut kept = Vec::new();
    for segment in raw.split('/') {
        match segment {
            "" | "." => {}
            ".." => return None,
            other => kept.push(other),
        }
    }

    if kept.is_empty() { None } else { Some(kept.join("/")) }
}

#[cfg(test)]
mod tests {
    use super::normalize;

    #[test]
    fn plain_relative_paths_pass_through() {
        assert_eq!(normalize("ai-major/claude.svg").as_deref(), Some("ai-major/claude.svg"));
        assert_eq!(normalize("tools/coding/codex.svg").as_deref(), Some("tools/coding/codex.svg"));
        assert_eq!(normalize("ai-major").as_deref(), Some("ai-major"));
    }

    #[test]
    fn empty_and_dot_segments_are_dropped() {
        assert_eq!(normalize("./ai-major/claude.svg").as_deref(), Some("ai-major/claude.svg"));
        assert_eq!(normalize("ai-major//claude.svg").as_deref(), Some("ai-major/claude.svg"));
        assert_eq!(normalize("ai-major/./claude.svg").as_deref(), Some("ai-major/claude.svg"));
        assert_eq!(normalize("ai-major/").as_deref(), Some("ai-major"));
    }

    #[test]
    fn parent_segments_are_refused_even_inside_the_root() {
        assert_eq!(normalize("../brand/workbarn.svg"), None);
        assert_eq!(normalize("ai-major/../brand/workbarn.svg"), None);
        assert_eq!(normalize("ai-major/.."), None);
    }

    #[test]
    fn dots_inside_a_name_are_not_parent_segments() {
        assert_eq!(normalize("a..b/c").as_deref(), Some("a..b/c"));
        assert_eq!(normalize("...").as_deref(), Some("..."));
    }

    #[test]
    fn absolute_and_drive_like_paths_are_refused() {
        assert_eq!(normalize("/etc/passwd"), None);
        assert_eq!(normalize("C:\\Windows\\System32"), None);
        assert_eq!(normalize("C:/x"), None);
        assert_eq!(normalize("a\\b"), None);
        assert_eq!(normalize("x:y"), None);
    }

    #[test]
    fn paths_that_name_nothing_are_refused() {
        assert_eq!(normalize("."), None);
        assert_eq!(normalize(""), None);
        assert_eq!(normalize("./."), None);
    }
}
