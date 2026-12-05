//! The operator's protection list (rules.md §15.3), checked a second time on
//! the agent with the list the host signed into the op (`protectedPaths`).
//!
//! Semantics (protocol/protect-examples.json, shared with the host):
//! - case-insensitive; `/` counts as `\`;
//! - `*` matches any characters except `\`, `**` any characters including `\`;
//! - a pattern without `\` matches the NAME of the path or of any parent folder;
//! - a pattern with `\` matches the full path or any parent folder of it, so it
//!   protects the whole subtree.
//!
//! The matcher is a linear position-set simulation (no backtracking), so it
//! stays cheap when a cleanup walk checks every file.

use crate::tiers;

/// Lowercase, backslashes, no `\\?\` prefix, no trailing `\`.
fn normalize(p: &str) -> String {
    let n = tiers::normalize_path(p.trim());
    n.trim_end_matches('\\').to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Tok {
    Lit(Vec<u8>),
    /// `*`: anything except `\`.
    Star,
    /// `**`: anything, including `\`.
    DStar,
}

fn tokenize(pattern: &[u8]) -> Vec<Tok> {
    let mut out = Vec::new();
    let mut lit = Vec::new();
    let mut i = 0;
    while i < pattern.len() {
        if pattern[i] == b'*' {
            if !lit.is_empty() {
                out.push(Tok::Lit(std::mem::take(&mut lit)));
            }
            if pattern.get(i + 1) == Some(&b'*') {
                out.push(Tok::DStar);
                i += 2;
            } else {
                out.push(Tok::Star);
                i += 1;
            }
        } else {
            lit.push(pattern[i]);
            i += 1;
        }
    }
    if !lit.is_empty() {
        out.push(Tok::Lit(lit));
    }
    out
}

/// Text positions the pattern can end at after consuming `text` from 0.
/// Works on UTF-8 bytes: a `\` byte never occurs inside a multi-byte char.
fn end_positions(toks: &[Tok], text: &[u8]) -> Vec<bool> {
    let n = text.len();
    let mut cur = vec![false; n + 1];
    cur[0] = true;
    for t in toks {
        let mut next = vec![false; n + 1];
        match t {
            Tok::Lit(l) => {
                for p in 0..=n {
                    if cur[p] && text[p..].starts_with(l) {
                        next[p + l.len()] = true;
                    }
                }
            }
            Tok::Star => {
                let mut reach = false;
                for p in 0..=n {
                    if cur[p] {
                        reach = true;
                    }
                    if reach {
                        next[p] = true;
                    }
                    // `*` cannot step over a backslash.
                    if p < n && text[p] == b'\\' {
                        reach = false;
                    }
                }
            }
            Tok::DStar => {
                if let Some(first) = cur.iter().position(|&b| b) {
                    next[first..].iter_mut().for_each(|b| *b = true);
                }
            }
        }
        cur = next;
        if !cur.iter().any(|&b| b) {
            break;
        }
    }
    cur
}

/// Does `pattern` protect `path`?
pub fn matches(pattern: &str, path: &str) -> bool {
    let pat = normalize(pattern);
    let path = normalize(path);
    if pat.is_empty() || path.is_empty() {
        return false;
    }
    let toks = tokenize(pat.as_bytes());
    if !pat.contains('\\') {
        // A name pattern: the path's own name or any parent folder's name.
        return path.split('\\').any(|seg| !seg.is_empty() && end_positions(&toks, seg.as_bytes())[seg.len()]);
    }
    // A location pattern: the full path or any parent folder (a prefix that
    // ends at a `\`).
    let text = path.as_bytes();
    let ends = end_positions(&toks, text);
    (0..=text.len()).any(|p| ends[p] && (p == text.len() || text[p] == b'\\'))
}

/// True when any pattern in the list protects `path`.
pub fn is_protected(path: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|p| matches(p, path))
}

/// The list to enforce for an op: the host-injected, signed `protectedPaths`;
/// when an (older) host sent none, the defaults from tiers.json, so a missing
/// list never means "nothing is protected".
pub fn patterns_from(params: &serde_json::Value) -> Vec<String> {
    match params.get("protectedPaths").and_then(|v| v.as_array()) {
        Some(list) => list.iter().filter_map(|v| v.as_str()).map(str::to_string).filter(|s| !s.trim().is_empty()).collect(),
        None => tiers::table().default_protected.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../../protocol/protect-examples.json");

    #[test]
    fn every_shared_fixture_example_matches() {
        let v: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        let mut failures = Vec::new();
        for ex in v["examples"].as_array().unwrap() {
            let (pat, path) = (ex["pattern"].as_str().unwrap(), ex["path"].as_str().unwrap());
            let want = ex["protected"].as_bool().unwrap();
            if matches(pat, path) != want {
                failures.push(format!("{pat} vs {path}: want {want}"));
            }
        }
        assert!(failures.is_empty(), "protection mismatches:\n{}", failures.join("\n"));
    }

    #[test]
    fn single_star_never_crosses_a_folder() {
        assert!(matches(r"C:\Users\*\Desktop", r"C:\Users\w\Desktop\a.txt"));
        assert!(!matches(r"C:\*\Desktop", r"C:\Users\w\Desktop"));
        assert!(matches(r"C:\**\Desktop", r"C:\Users\w\Desktop"));
    }

    #[test]
    fn missing_list_falls_back_to_the_defaults_but_an_empty_list_is_empty() {
        let d = patterns_from(&serde_json::json!({}));
        assert!(d.iter().any(|p| p == "*.pst"));
        assert!(is_protected(r"C:\Users\w\x\mail.pst", &d));
        assert!(patterns_from(&serde_json::json!({ "protectedPaths": [] })).is_empty());
    }

    #[test]
    fn default_list_protects_browser_secrets_but_not_their_caches() {
        let d = tiers::table().default_protected.clone();
        let ud = r"C:\Users\w\AppData\Local\Google\Chrome\User Data";
        assert!(is_protected(&format!(r"{ud}\Default\Login Data"), &d));
        assert!(is_protected(&format!(r"{ud}\Default\Network\Cookies"), &d));
        assert!(!is_protected(&format!(r"{ud}\Default\Cache\Cache_Data\f_000001"), &d));
        assert!(!is_protected(r"C:\Users\w\AppData\Local\Temp\x.tmp", &d));
        assert!(is_protected(r"C:\Users\w\OneDrive - Acme Corp\a.docx", &d));
    }
}
