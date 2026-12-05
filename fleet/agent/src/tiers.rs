//! Tier classification (rules.md §9–10). The rules live in
//! `protocol/tiers.json`, compiled into this binary and shared verbatim with
//! the host (TypeScript). Both sides classify independently; the agent then
//! insists the operator's approval is for at least the tier it computed.
//!
//! Tiers: 0 auto, 1 one confirmation, 2 two-step confirmation (+ restore
//! point), 3 forbidden even with approval.

use crate::protocol::Kind;
use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::OnceLock;

const TIERS_JSON: &str = include_str!("../../protocol/tiers.json");

#[derive(Deserialize)]
struct RawRule {
    id: String,
    re: String,
    #[serde(default, rename = "needsUndo")]
    needs_undo: bool,
}

#[derive(Deserialize)]
struct RawBulk {
    #[serde(rename = "maxFiles")]
    max_files: u64,
    #[serde(rename = "maxBytes")]
    max_bytes: u64,
}

#[derive(Deserialize)]
struct RawDiskCleanup {
    categories: HashMap<String, u8>,
    #[serde(rename = "filesTier")]
    files_tier: u8,
    #[serde(rename = "maxFiles")]
    max_files: usize,
    #[serde(rename = "usersRoot")]
    users_root: String,
}

#[derive(Deserialize)]
struct RawReadonlyForbidden {
    substrings: Vec<String>,
}

#[derive(Deserialize)]
struct RawTable {
    bulk: RawBulk,
    #[serde(rename = "readonlyForbidden")]
    readonly_forbidden: RawReadonlyForbidden,
    #[serde(rename = "diskCleanup")]
    disk_cleanup: RawDiskCleanup,
    #[serde(rename = "defaultProtected")]
    default_protected: Vec<String>,
    kinds: HashMap<String, u8>,
    #[serde(rename = "protectedPrefixes")]
    protected_prefixes: Vec<String>,
    #[serde(rename = "startupMarkers")]
    startup_markers: Vec<String>,
    forbidden: Vec<RawRule>,
    elevated: Vec<RawRule>,
    recoverable: Vec<RawRule>,
    v06: V06Limits,
}

/// `v06` section: limits of the v0.6 actions (rules.md §17).
#[derive(Deserialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct V06Limits {
    pub desk_max_minutes: u64,
    /// Host-only (maintenance windows); parsed so the table stays checked.
    #[allow(dead_code)]
    pub window_max_minutes: u64,
    pub user_run_max_secs: u64,
    pub job_max_minutes: u64,
    pub pull_max_bytes: u64,
    pub push_max_bytes: u64,
}

pub struct Rule {
    pub id: String,
    re: Regex,
    pub needs_undo: bool,
}

/// `diskCleanup` section: per-category tiers and the listed-files limits.
pub struct DiskCleanupRules {
    pub categories: HashMap<String, u8>,
    pub files_tier: u8,
    pub max_files: usize,
    /// Lowercase, e.g. `c:\users\`.
    pub users_root: String,
}

pub struct Table {
    pub bulk_max_files: u64,
    pub bulk_max_bytes: u64,
    pub disk_cleanup: DiskCleanupRules,
    /// The protection list a host starts with (rules.md §15.3).
    pub default_protected: Vec<String>,
    /// Substrings that make a `cmd_readonly` command unsafe (rules.md §16.1).
    pub readonly_forbidden: Vec<String>,
    kinds: HashMap<String, u8>,
    protected_prefixes: Vec<String>,
    startup_markers: Vec<String>,
    forbidden: Vec<Rule>,
    elevated: Vec<Rule>,
    recoverable: Vec<Rule>,
    pub v06: V06Limits,
}

fn compile(rules: Vec<RawRule>) -> Result<Vec<Rule>, String> {
    rules
        .into_iter()
        .map(|r| {
            let re = RegexBuilder::new(&r.re)
                .case_insensitive(true)
                .build()
                .map_err(|e| format!("rule {}: {e}", r.id))?;
            Ok(Rule { id: r.id, re, needs_undo: r.needs_undo })
        })
        .collect()
}

fn load(json: &str) -> Result<Table, String> {
    let raw: RawTable = serde_json::from_str(json).map_err(|e| e.to_string())?;
    Ok(Table {
        bulk_max_files: raw.bulk.max_files,
        bulk_max_bytes: raw.bulk.max_bytes,
        disk_cleanup: DiskCleanupRules {
            categories: raw.disk_cleanup.categories,
            files_tier: raw.disk_cleanup.files_tier,
            max_files: raw.disk_cleanup.max_files,
            users_root: raw.disk_cleanup.users_root.to_lowercase(),
        },
        default_protected: raw.default_protected,
        readonly_forbidden: raw.readonly_forbidden.substrings,
        kinds: raw.kinds,
        protected_prefixes: raw.protected_prefixes.iter().map(|p| p.to_lowercase()).collect(),
        startup_markers: raw.startup_markers.iter().map(|p| p.to_lowercase()).collect(),
        forbidden: compile(raw.forbidden)?,
        elevated: compile(raw.elevated)?,
        recoverable: compile(raw.recoverable)?,
        v06: raw.v06,
    })
}

/// The compiled rule table. The JSON is part of the binary, so a parse failure
/// is a build defect caught by the tests below.
pub fn table() -> &'static Table {
    static TABLE: OnceLock<Table> = OnceLock::new();
    TABLE.get_or_init(|| load(TIERS_JSON).expect("protocol/tiers.json must parse"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Classified {
    pub tier: u8,
    /// Which rule decided the tier (for refusals, the approval card and logs).
    pub rule: String,
}

impl Classified {
    fn new(tier: u8, rule: impl Into<String>) -> Self {
        Classified { tier, rule: rule.into() }
    }
}

/// Lowercase, backslashes, without the `\\?\` long-path prefix.
pub fn normalize_path(p: &str) -> String {
    let n = p.replace('/', "\\").to_lowercase();
    match n.strip_prefix(r"\\?\") {
        Some(rest) => rest.to_string(),
        None => n,
    }
}

pub fn is_protected(path: &str) -> bool {
    let n = normalize_path(path);
    table().protected_prefixes.iter().any(|p| n.starts_with(p.as_str()))
}

pub fn is_startup(path: &str) -> bool {
    let n = normalize_path(path);
    table().startup_markers.iter().any(|m| n.contains(m.as_str()))
}

fn kind_key(kind: &Kind) -> String {
    serde_json::to_value(kind).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()
}

fn str_param<'a>(params: &'a serde_json::Value, key: &str) -> Option<&'a str> {
    params.get(key).and_then(|v| v.as_str())
}

/// The AI may only raise a tier (`minTier`), never lower it.
pub fn min_tier(params: &serde_json::Value) -> u8 {
    params.get("minTier").and_then(|v| v.as_u64()).map(|m| m.min(3) as u8).unwrap_or(0)
}

/// Classify a `cmd_run` request: forbidden → 3, elevated → 2, a whole-command
/// match of a recoverable rule (with its undo command when required) → 1,
/// anything else → 2. Main, backup and undo commands are all checked.
fn classify_command(params: &serde_json::Value) -> Classified {
    let t = table();
    let main = str_param(params, "command").unwrap_or("").trim();
    let undo = str_param(params, "undoCommand").unwrap_or("").trim();
    let backup = str_param(params, "backupCommand").unwrap_or("").trim();
    let all: Vec<&str> = [main, backup, undo].into_iter().filter(|c| !c.is_empty()).collect();

    for c in &all {
        if let Some(r) = t.forbidden.iter().find(|r| r.re.is_match(c)) {
            return Classified::new(3, r.id.clone());
        }
    }
    for c in &all {
        if let Some(r) = t.elevated.iter().find(|r| r.re.is_match(c)) {
            return Classified::new(2, r.id.clone());
        }
    }
    // A newline is a statement separator in PowerShell, so it is never "one
    // recoverable action".
    if !main.contains('\n') && !main.contains('\r') {
        if let Some(r) = t.recoverable.iter().find(|r| r.re.is_match(main)) {
            if r.needs_undo && undo.is_empty() {
                return Classified::new(2, format!("{}-needs-undo", r.id));
            }
            return Classified::new(1, r.id.clone());
        }
    }
    Classified::new(2, "unrecognized-command")
}

/// A command run as the signed-in employee (v0.6 `user_run`, `job_start`
/// with `asUser`): it has only the employee's normal, non-elevated rights, so
/// anything not forbidden or elevated is one confirmation (rules.md §17).
fn classify_user_command(params: &serde_json::Value) -> Classified {
    let t = table();
    let main = str_param(params, "command").unwrap_or("").trim();
    if let Some(r) = t.forbidden.iter().find(|r| r.re.is_match(main)) {
        return Classified::new(3, r.id.clone());
    }
    if let Some(r) = t.elevated.iter().find(|r| r.re.is_match(main)) {
        return Classified::new(2, r.id.clone());
    }
    Classified::new(1, "user-command")
}

fn bool_param(params: &serde_json::Value, key: &str) -> bool {
    params.get(key).and_then(|v| v.as_bool()).unwrap_or(false)
}

/// Is a listed file acceptable for `disk_cleanup` (rules.md §15.2)? It must be
/// under a profile folder of `usersRoot` (`c:\users\<profile>\...`), with no
/// `.`/`..` segment, not under a hard protected prefix and not on the
/// operator's protection list.
pub fn cleanup_file_allowed(path: &str, patterns: &[String]) -> bool {
    let n = normalize_path(path.trim());
    let Some(rest) = n.strip_prefix(table().disk_cleanup.users_root.as_str()) else { return false };
    let segs: Vec<&str> = rest.split('\\').collect();
    if segs.len() < 2 || segs.iter().any(|s| s.is_empty() || *s == "." || *s == "..") {
        return false;
    }
    !is_protected(&n) && !crate::protect::is_protected(&n, patterns)
}

/// A string-array parameter; missing/null is empty, anything else malformed.
fn str_list(params: &serde_json::Value, key: &str) -> Option<Vec<String>> {
    match params.get(key) {
        None | Some(serde_json::Value::Null) => Some(Vec::new()),
        Some(serde_json::Value::Array(a)) => a.iter().map(|v| v.as_str().map(str::to_string)).collect(),
        Some(_) => None,
    }
}

/// `disk_cleanup`: the highest tier of the selected categories, raised to
/// `filesTier` when files are listed; anything unknown or unsafe is 3.
fn classify_cleanup(params: &serde_json::Value) -> Classified {
    let rules = &table().disk_cleanup;
    let (Some(categories), Some(files)) = (str_list(params, "categories"), str_list(params, "files")) else {
        return Classified::new(3, "cleanup-malformed");
    };
    if categories.is_empty() && files.is_empty() {
        return Classified::new(3, "cleanup-nothing-selected");
    }
    let mut tier = 0u8;
    for c in &categories {
        match rules.categories.get(c) {
            Some(t) => tier = tier.max(*t),
            None => return Classified::new(3, "cleanup-unknown-category"),
        }
    }
    if !files.is_empty() {
        if files.len() > rules.max_files {
            return Classified::new(3, "cleanup-too-many-files");
        }
        let patterns = crate::protect::patterns_from(params);
        if !files.iter().all(|f| cleanup_file_allowed(f, &patterns)) {
            return Classified::new(3, "cleanup-file-not-allowed");
        }
        tier = tier.max(rules.files_tier);
    }
    Classified::new(tier, "disk-cleanup")
}

/// Path-like words of a command (rules.md §15.3: a text check, not a sandbox).
fn command_paths(command: &str) -> Vec<&str> {
    command
        .split(|c: char| c.is_whitespace() || "'\"`;|(){},=".contains(c))
        .filter(|w| w.contains('\\') || w.contains('/') || w.contains('.'))
        .collect()
}

/// PowerShell evaluates `(...)`, `{...}`, `$...`, `@(...)` and `[type]::M()`
/// inside arguments, so any of these turns an allowlisted read-only command
/// into arbitrary execution (rules.md §16.1).
pub fn readonly_unsafe(command: &str) -> bool {
    table().readonly_forbidden.iter().any(|s| command.contains(s.as_str()))
}

/// Shared classification — identical on host and agent (see the fixture test).
pub fn classify(kind: &Kind, params: &serde_json::Value) -> Classified {
    let t = table();
    let key = kind_key(kind);
    let base = t.kinds.get(&key).copied().unwrap_or(2);
    // The operator's protection list covers every file op target (§15.3).
    if matches!(
        kind,
        Kind::FsCreate | Kind::FsWrite | Kind::FsDelete | Kind::FsMove | Kind::FsRead | Kind::FilePull | Kind::FilePush
    ) {
        let patterns = crate::protect::patterns_from(params);
        let hit = ["path", "to"].iter().filter_map(|k| str_param(params, k)).any(|p| crate::protect::is_protected(p, &patterns));
        if hit {
            return Classified::new(3, "protected-list");
        }
    }
    // A command naming a protected location, when the host sent its list.
    if matches!(kind, Kind::CmdRun | Kind::UserRun | Kind::JobStart) && params.get("protectedPaths").is_some() {
        let patterns = crate::protect::patterns_from(params);
        let hit = ["command", "backupCommand", "undoCommand"]
            .iter()
            .filter_map(|k| str_param(params, k))
            .flat_map(command_paths)
            .any(|w| crate::protect::is_protected(w, &patterns));
        if hit {
            return Classified::new(3, "protected-list");
        }
    }
    let c = match kind {
        Kind::CmdReadonly if readonly_unsafe(str_param(params, "command").unwrap_or("")) => {
            Classified::new(3, "readonly-unsafe-syntax")
        }
        Kind::DiskCleanup => classify_cleanup(params),
        Kind::FsCreate => match str_param(params, "path") {
            Some(p) if is_protected(p) => Classified::new(3, "protected-path"),
            Some(p) if is_startup(p) => Classified::new(1, "startup-folder"),
            _ => Classified::new(base, key),
        },
        Kind::FsWrite | Kind::FsDelete | Kind::FsMove => {
            let hits = ["path", "to"].iter().filter_map(|k| str_param(params, k)).any(is_protected);
            if hits {
                Classified::new(3, "protected-path")
            } else {
                Classified::new(base, "existing-file")
            }
        }
        Kind::CmdRun => classify_command(params),
        Kind::UserRun => classify_user_command(params),
        Kind::JobStart if bool_param(params, "asUser") => classify_user_command(params),
        Kind::JobStart => classify_command(params),
        Kind::FilePush => match str_param(params, "path") {
            Some(p) if is_protected(p) => Classified::new(3, "protected-path"),
            Some(p) if is_startup(p) => Classified::new(1, "startup-folder"),
            _ if bool_param(params, "overwrite") => Classified::new(1, "overwrite"),
            _ => Classified::new(base, key),
        },
        Kind::FilePull if bool_param(params, "sensitive") => Classified::new(1, "sensitive-read"),
        _ => Classified::new(base, key),
    };
    let floor = min_tier(params);
    if c.tier < 3 && floor > c.tier {
        Classified::new(floor, "min-tier")
    } else {
        c
    }
}

/// Agent-only: does deleting/moving `path` touch more than the bulk limits?
/// Counts files under a folder and stops as soon as a limit is crossed.
pub fn exceeds_bulk(path: &Path) -> bool {
    let t = table();
    if !path.is_dir() {
        return false;
    }
    let (mut files, mut bytes) = (0u64, 0u64);
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                stack.push(e.path());
            } else {
                files += 1;
                bytes += e.metadata().map(|m| m.len()).unwrap_or(0);
                if files > t.bulk_max_files || bytes > t.bulk_max_bytes {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXAMPLES: &str = include_str!("../../protocol/tier-examples.json");

    #[test]
    fn table_parses_and_every_rule_compiles() {
        let t = table();
        assert!(t.forbidden.len() > 5 && t.elevated.len() > 5 && t.recoverable.len() > 5);
        assert_eq!(t.bulk_max_files, 20);
    }

    #[test]
    fn shared_examples_classify_exactly_as_the_fixture_says() {
        // The host's TypeScript classifier runs the same fixture; together the
        // two tests keep both sides in lockstep.
        let v: serde_json::Value = serde_json::from_str(EXAMPLES).unwrap();
        let mut failures = Vec::new();
        for ex in v["examples"].as_array().unwrap() {
            let kind: Kind = serde_json::from_value(ex["kind"].clone()).unwrap();
            let got = classify(&kind, &ex["params"]);
            let want = ex["tier"].as_u64().unwrap() as u8;
            if got.tier != want {
                failures.push(format!("{}: want {want}, got {} ({})", ex["note"], got.tier, got.rule));
            }
        }
        assert!(failures.is_empty(), "tier mismatches:\n{}", failures.join("\n"));
    }

    #[test]
    fn min_tier_cannot_lower_a_tier() {
        let p = serde_json::json!({ "command": "format D: /q", "minTier": 0 });
        assert_eq!(classify(&Kind::CmdRun, &p).tier, 3);
        let p = serde_json::json!({ "command": "winget install X", "minTier": 1 });
        assert_eq!(classify(&Kind::CmdRun, &p).tier, 2);
    }

    #[test]
    fn cleanup_limits_and_unsafe_files_are_tier_3() {
        let files: Vec<String> = (0..201).map(|i| format!(r"C:\Users\w\Downloads\{i}.bin")).collect();
        let p = serde_json::json!({ "categories": [], "files": files, "protectedPaths": [] });
        assert_eq!(classify(&Kind::DiskCleanup, &p).tier, 3);
        for bad in [r"C:\Users\w", r"C:\Users\w\..\..\Windows\x.dll", r"C:\Users\x.bin", r"D:\Users\w\a.bin"] {
            let p = serde_json::json!({ "categories": [], "files": [bad], "protectedPaths": [] });
            assert_eq!(classify(&Kind::DiskCleanup, &p).tier, 3, "{bad}");
        }
        let p = serde_json::json!({ "categories": "user_temp", "protectedPaths": [] });
        assert_eq!(classify(&Kind::DiskCleanup, &p).tier, 3, "malformed");
        // A missing list falls back to the defaults (a .pst stays protected).
        let p = serde_json::json!({ "categories": [], "files": [r"C:\Users\w\Documents\a.pst"] });
        assert_eq!(classify(&Kind::DiskCleanup, &p).tier, 3);
        // minTier can raise a cleanup but never lower it.
        let p = serde_json::json!({ "categories": ["user_temp"], "protectedPaths": [], "minTier": 2 });
        assert_eq!(classify(&Kind::DiskCleanup, &p).tier, 2);
    }

    #[test]
    fn a_command_naming_a_protected_place_is_tier_3_when_the_list_is_sent() {
        let p = serde_json::json!({ "command": r"Remove-Item 'C:\Users\w\OneDrive\a.docx'", "protectedPaths": [r"C:\Users\*\OneDrive*"] });
        assert_eq!(classify(&Kind::CmdRun, &p).tier, 3);
        let p = serde_json::json!({ "command": r"Get-ChildItem C:\Users\w\Downloads", "protectedPaths": [r"C:\Users\*\OneDrive*"] });
        assert_eq!(classify(&Kind::CmdRun, &p).tier, 2);
    }

    #[test]
    fn long_path_prefix_is_still_protected() {
        assert!(is_protected(r"\\?\C:\Windows\System32\x.dll"));
        assert!(!is_protected(r"C:\Users\w\Windows\x.txt"));
    }

    #[test]
    fn bulk_limit_counts_files_in_a_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let small = tmp.path().join("small");
        std::fs::create_dir_all(&small).unwrap();
        for i in 0..3 {
            std::fs::write(small.join(format!("{i}.txt")), b"x").unwrap();
        }
        assert!(!exceeds_bulk(&small));
        let big = tmp.path().join("big").join("nested");
        std::fs::create_dir_all(&big).unwrap();
        for i in 0..21 {
            std::fs::write(big.join(format!("{i}.txt")), b"x").unwrap();
        }
        assert!(exceeds_bulk(&tmp.path().join("big")));
        // A single file is never "bulk".
        assert!(!exceeds_bulk(&small.join("0.txt")));
    }
}
