//! `disk_scan` and `disk_cleanup` (messages.md §8.1–8.2, rules.md §15).
//!
//! Everything works on a `Layout` (where Users, Windows, ProgramData, the
//! Recycle Bin and the system drive are), so tests run the real walkers on a
//! temp folder. Safety rules enforced here:
//! - reparse points (junctions, symlinks) are never followed: walks check
//!   FILE_ATTRIBUTE_REPARSE_POINT on the entry's own metadata;
//! - a cleanup root whose real (canonical) path differs from its literal path
//!   is skipped, and every deleted path's canonical form must stay inside its
//!   root;
//! - files on the operator's protection list are skipped;
//! - category roots themselves are kept, only their contents are deleted;
//! - every walk stops at its time budget and reports partial numbers.

use crate::protect;
use serde_json::json;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::fs;
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::{Duration, Instant, UNIX_EPOCH};

pub const SCAN_BUDGET: Duration = Duration::from_secs(30);
pub const CLEANUP_BUDGET: Duration = Duration::from_secs(60);
/// Part of the cleanup budget the pre-walk for the employee notice may use.
pub const ESTIMATE_BUDGET: Duration = Duration::from_secs(8);

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_ATTRIBUTE_OFFLINE: u32 = 0x1000;
const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x4_0000;
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x40_0000;

/// Cleanup categories in display order (tiers.json `diskCleanup`).
pub const CATEGORIES: &[&str] = &[
    "user_temp",
    "windows_temp",
    "wu_download",
    "delivery_optimization",
    "browser_cache",
    "teams_cache",
    "crash_dumps",
    "recycle_bin",
    "hibernation",
];

/// Profile folders that are not people.
const NOT_PROFILES: &[&str] = &["public", "default", "default user", "all users"];

/// Where things live. `system()` is the real machine; tests build one in a
/// temp folder.
#[derive(Debug, Clone)]
pub struct Layout {
    pub users: PathBuf,
    pub windows: PathBuf,
    pub program_data: PathBuf,
    pub recycle: PathBuf,
    pub drive_root: PathBuf,
}

impl Layout {
    pub fn system() -> Self {
        Layout {
            users: PathBuf::from(r"C:\Users"),
            windows: PathBuf::from(r"C:\Windows"),
            program_data: PathBuf::from(r"C:\ProgramData"),
            recycle: PathBuf::from(r"C:\$Recycle.Bin"),
            drive_root: PathBuf::from(r"C:\"),
        }
    }

    /// The same shape under `root` (tests).
    #[cfg(test)]
    pub fn under(root: &Path) -> Self {
        Layout {
            users: root.join("Users"),
            windows: root.join("Windows"),
            program_data: root.join("ProgramData"),
            recycle: root.join("$Recycle.Bin"),
            drive_root: root.to_path_buf(),
        }
    }
}

pub fn is_reparse(m: &fs::Metadata) -> bool {
    m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

/// Bytes a file really occupies here: cloud placeholders and symlinks count 0.
fn local_size(m: &fs::Metadata) -> u64 {
    let cloud = FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;
    if m.file_attributes() & cloud != 0 || m.file_type().is_symlink() {
        0
    } else {
        m.len()
    }
}

/// An existing real directory (not a junction/symlink).
fn real_dir(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok_and(|m| m.is_dir() && !is_reparse(&m))
}

/// Lowercase, backslashes, no `\\?\`, no trailing `\`.
fn norm(p: &Path) -> String {
    crate::tiers::normalize_path(&p.to_string_lossy()).trim_end_matches('\\').to_string()
}

/// Canonical form (resolves junctions/symlinks/8.3 names), normalized.
fn canonical(p: &Path) -> Option<String> {
    fs::canonicalize(p).ok().map(|c| norm(&c))
}

fn inside(child: &str, root: &str) -> bool {
    child.len() > root.len() && child.starts_with(root) && child.as_bytes()[root.len()] == b'\\'
}

fn modified_iso(m: &fs::Metadata) -> String {
    let secs = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
    crate::clock::iso8601_utc(secs as i64)
}

/// Every person's profile folder under `users` (no junctions, no system ones).
pub fn profiles(users: &Path) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(users) else { return Vec::new() };
    let mut out: Vec<PathBuf> = rd
        .flatten()
        .filter(|e| e.metadata().is_ok_and(|m| m.is_dir() && !is_reparse(&m)))
        .filter(|e| !NOT_PROFILES.contains(&e.file_name().to_string_lossy().to_lowercase().as_str()))
        .map(|e| e.path())
        .collect();
    out.sort();
    out
}

/// A cleanup root: its contents are deleted, the root stays, and `keep`
/// (lowercase names) directly inside it are left alone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Root {
    pub path: PathBuf,
    pub keep: Vec<String>,
}

impl Root {
    fn plain(path: PathBuf) -> Self {
        Root { path, keep: Vec::new() }
    }
}

/// Chromium profile folders (`Default`, `Profile *`) inside a `User Data`.
fn chromium_profiles(user_data: &Path) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(user_data) else { return Vec::new() };
    let mut out: Vec<PathBuf> = rd
        .flatten()
        .filter(|e| e.metadata().is_ok_and(|m| m.is_dir() && !is_reparse(&m)))
        .filter(|e| {
            let n = e.file_name().to_string_lossy().to_lowercase();
            n == "default" || n.starts_with("profile ")
        })
        .map(|e| e.path())
        .collect();
    out.sort();
    out
}

/// The existing roots of one category (messages.md §8.2). Missing roots and
/// roots that are themselves reparse points are left out.
pub fn category_roots(id: &str, layout: &Layout, profiles: &[PathBuf]) -> Vec<Root> {
    let mut roots: Vec<Root> = Vec::new();
    let mut add = |p: PathBuf| roots.push(Root::plain(p));
    match id {
        "user_temp" => profiles.iter().for_each(|p| add(p.join(r"AppData\Local\Temp"))),
        "windows_temp" => add(layout.windows.join("Temp")),
        "wu_download" => add(layout.windows.join(r"SoftwareDistribution\Download")),
        "delivery_optimization" => {
            add(layout.windows.join(r"ServiceProfiles\NetworkService\AppData\Local\Microsoft\Windows\DeliveryOptimization\Cache"))
        }
        "browser_cache" => {
            for p in profiles {
                for b in [r"AppData\Local\Google\Chrome\User Data", r"AppData\Local\Microsoft\Edge\User Data"] {
                    for d in chromium_profiles(&p.join(b)) {
                        for c in ["Cache", "Code Cache", "GPUCache"] {
                            add(d.join(c));
                        }
                    }
                }
            }
        }
        "teams_cache" => {
            for p in profiles {
                for c in ["Cache", "Code Cache", "GPUCache", "tmp"] {
                    add(p.join(r"AppData\Roaming\Microsoft\Teams").join(c));
                }
                for c in ["Cache", "Code Cache", "GPUCache"] {
                    add(p.join(r"AppData\Local\Packages\MSTeams_8wekyb3d8bbwe\LocalCache\Microsoft\MSTeams\EBWebView\Default").join(c));
                }
            }
        }
        "crash_dumps" => {
            profiles.iter().for_each(|p| add(p.join(r"AppData\Local\CrashDumps")));
            add(layout.program_data.join(r"Microsoft\Windows\WER\ReportArchive"));
            add(layout.program_data.join(r"Microsoft\Windows\WER\ReportQueue"));
        }
        "recycle_bin" => {
            if let Ok(rd) = fs::read_dir(&layout.recycle) {
                let mut sids: Vec<PathBuf> =
                    rd.flatten().filter(|e| e.metadata().is_ok_and(|m| m.is_dir() && !is_reparse(&m))).map(|e| e.path()).collect();
                sids.sort();
                for s in sids {
                    roots.push(Root { path: s, keep: vec!["desktop.ini".into()] });
                }
            }
        }
        _ => {}
    }
    roots.retain(|r| real_dir(&r.path));
    roots
}

/// The time budget shared by one op's walks.
pub struct Clock {
    deadline: Instant,
    hit: bool,
}

impl Clock {
    pub fn new(budget: Duration) -> Self {
        Clock { deadline: Instant::now() + budget, hit: false }
    }
    pub fn until(deadline: Instant) -> Self {
        Clock { deadline, hit: false }
    }
    /// True (and remembered) once the budget is spent.
    pub fn over(&mut self) -> bool {
        if !self.hit && Instant::now() >= self.deadline {
            self.hit = true;
        }
        self.hit
    }
    pub fn hit(&self) -> bool {
        self.hit
    }
}

/// Something sizes are added to while walking.
struct Bucket {
    root: PathBuf,
    keep: Vec<String>,
    /// Category buckets do not count protected files (cleanup skips them).
    category: bool,
    bytes: u64,
    files: u64,
}

/// Walk `root` without following reparse points. A directory whose path is a
/// key of `starts` adds those buckets for its subtree. `visit` gets every
/// regular file with the buckets that contain it.
fn walk(
    root: &Path,
    root_buckets: Vec<usize>,
    starts: &HashMap<String, Vec<usize>>,
    clock: &mut Clock,
    visit: &mut dyn FnMut(&Path, &fs::Metadata, &[usize]),
) {
    let mut stack: Vec<(PathBuf, Rc<Vec<usize>>)> = vec![(root.to_path_buf(), Rc::new(root_buckets))];
    while let Some((dir, active)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            if clock.over() {
                return;
            }
            let Ok(m) = e.metadata() else { continue };
            let path = e.path();
            if m.is_dir() {
                if is_reparse(&m) {
                    continue;
                }
                let child = match starts.get(&norm(&path)) {
                    Some(extra) => {
                        let mut v = (*active).clone();
                        v.extend(extra.iter().copied());
                        Rc::new(v)
                    }
                    None => active.clone(),
                };
                stack.push((path, child));
            } else {
                visit(&path, &m, &active);
            }
        }
    }
}

/// Parameters of `disk_scan` (messages.md §8.1).
pub struct ScanParams {
    pub top_files: usize,
    pub min_file_bytes: u64,
    pub patterns: Vec<String>,
}

impl ScanParams {
    pub fn from_json(params: &serde_json::Value) -> Self {
        ScanParams {
            top_files: params.get("topFiles").and_then(|v| v.as_u64()).unwrap_or(30).min(100) as usize,
            min_file_bytes: params.get("minFileBytes").and_then(|v| v.as_u64()).unwrap_or(104_857_600),
            patterns: protect::patterns_from(params),
        }
    }
}

fn file_size(p: &Path) -> Option<u64> {
    fs::symlink_metadata(p).ok().filter(|m| m.is_file()).map(|m| m.len())
}

/// Folders reported per profile (messages.md §8.1).
fn profile_folders(p: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = ["Desktop", "Documents", "Downloads", "Pictures", "Videos", "Music"].iter().map(|n| p.join(n)).collect();
    if let Ok(rd) = fs::read_dir(p) {
        let mut od: Vec<PathBuf> = rd
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().to_lowercase().starts_with("onedrive"))
            .filter(|e| e.metadata().is_ok_and(|m| m.is_dir() && !is_reparse(&m)))
            .map(|e| e.path())
            .collect();
        od.sort();
        v.extend(od);
    }
    v.push(p.join(r"AppData\Local"));
    v.push(p.join(r"AppData\Roaming"));
    v.retain(|f| real_dir(f));
    v
}

/// Read-only scan of `layout` within `budget`; the `disk_scan` output object.
pub fn scan(layout: &Layout, params: &ScanParams, volumes: serde_json::Value, budget: Duration) -> serde_json::Value {
    let started = Instant::now();
    let mut clock = Clock::new(budget);
    let profs = profiles(&layout.users);
    let tiers = &crate::tiers::table().disk_cleanup.categories;

    // Buckets: one per category root, one per reported folder.
    let mut buckets: Vec<Bucket> = Vec::new();
    let mut cat_buckets: Vec<(String, Vec<usize>)> = Vec::new();
    for id in CATEGORIES.iter().filter(|c| **c != "hibernation") {
        let mut idx = Vec::new();
        for r in category_roots(id, layout, &profs) {
            idx.push(buckets.len());
            buckets.push(Bucket { root: r.path, keep: r.keep, category: true, bytes: 0, files: 0 });
        }
        cat_buckets.push((id.to_string(), idx));
    }
    let mut folder_idx = Vec::new();
    for p in &profs {
        for f in profile_folders(p) {
            folder_idx.push(buckets.len());
            buckets.push(Bucket { root: f, keep: Vec::new(), category: false, bytes: 0, files: 0 });
        }
    }

    let users_key = norm(&layout.users);
    let mut starts: HashMap<String, Vec<usize>> = HashMap::new();
    let mut outside: Vec<usize> = Vec::new();
    for (i, b) in buckets.iter().enumerate() {
        let k = norm(&b.root);
        if inside(&k, &users_key) {
            starts.entry(k).or_default().push(i);
        } else {
            outside.push(i);
        }
    }

    let mut large: BinaryHeap<Reverse<(u64, String, String)>> = BinaryHeap::new();
    let patterns = &params.patterns;
    let count = |buckets: &mut Vec<Bucket>, path: &Path, m: &fs::Metadata, active: &[usize]| {
        let size = local_size(m);
        let mut protected: Option<bool> = None;
        for &b in active {
            let bk = &mut buckets[b];
            if bk.category {
                if !bk.keep.is_empty()
                    && path.parent() == Some(bk.root.as_path())
                    && bk.keep.contains(&path.file_name().unwrap_or_default().to_string_lossy().to_lowercase())
                {
                    continue;
                }
                if *protected.get_or_insert_with(|| protect::is_protected(&path.to_string_lossy(), patterns)) {
                    continue;
                }
            }
            bk.bytes += size;
            bk.files += 1;
        }
        size
    };

    // 1. System-side category roots (usually small), each on its own.
    for &i in &outside {
        let root = buckets[i].root.clone();
        let mut visit = |p: &Path, m: &fs::Metadata, a: &[usize]| {
            count(&mut buckets, p, m, a);
        };
        walk(&root, vec![i], &HashMap::new(), &mut clock, &mut visit);
    }

    // 2. One pass over the Users folder: folders, user categories, large files.
    {
        let min = params.min_file_bytes;
        let top = params.top_files;
        let mut visit = |p: &Path, m: &fs::Metadata, a: &[usize]| {
            let size = count(&mut buckets, p, m, a);
            if size >= min && top > 0 {
                large.push(Reverse((size, p.to_string_lossy().into_owned(), modified_iso(m))));
                if large.len() > top {
                    large.pop();
                }
            }
        };
        walk(&layout.users, Vec::new(), &starts, &mut clock, &mut visit);
    }

    // 3. Special files; Windows.old is walked last with what time is left.
    let mut special = Vec::new();
    let hiberfil = layout.drive_root.join("hiberfil.sys");
    let hiber_bytes = file_size(&hiberfil);
    if let Some(b) = hiber_bytes {
        special.push(json!({ "id": "hiberfil", "path": hiberfil.to_string_lossy(), "bytes": b }));
    }
    let pagefile = layout.drive_root.join("pagefile.sys");
    if let Some(b) = file_size(&pagefile) {
        special.push(json!({ "id": "pagefile", "path": pagefile.to_string_lossy(), "bytes": b }));
    }
    let wold = layout.drive_root.join("Windows.old");
    if real_dir(&wold) {
        let mut bytes = 0u64;
        let mut visit = |_: &Path, m: &fs::Metadata, _: &[usize]| bytes += local_size(m);
        walk(&wold, Vec::new(), &HashMap::new(), &mut clock, &mut visit);
        special.push(json!({ "id": "windows_old", "path": wold.to_string_lossy(), "bytes": bytes }));
    }

    let mut categories: Vec<serde_json::Value> = cat_buckets
        .iter()
        .map(|(id, idx)| {
            json!({
                "id": id,
                "tier": tiers.get(id).copied().unwrap_or(3),
                "bytes": idx.iter().map(|&i| buckets[i].bytes).sum::<u64>(),
                "files": idx.iter().map(|&i| buckets[i].files).sum::<u64>(),
                "roots": idx.iter().map(|&i| buckets[i].root.to_string_lossy().into_owned()).collect::<Vec<_>>(),
            })
        })
        .collect();
    categories.push(json!({
        "id": "hibernation",
        "tier": tiers.get("hibernation").copied().unwrap_or(3),
        "bytes": hiber_bytes.unwrap_or(0),
        "files": u64::from(hiber_bytes.is_some()),
        "roots": [],
    }));
    let folders: Vec<serde_json::Value> = folder_idx
        .iter()
        .map(|&i| {
            let path = buckets[i].root.to_string_lossy().into_owned();
            json!({ "path": path, "bytes": buckets[i].bytes, "files": buckets[i].files, "protected": protect::is_protected(&path, patterns) })
        })
        .collect();
    let mut large: Vec<(u64, String, String)> = large.into_iter().map(|Reverse(x)| x).collect();
    large.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let large_files: Vec<serde_json::Value> = large
        .into_iter()
        .map(|(bytes, path, modified)| {
            let protected = protect::is_protected(&path, patterns);
            json!({ "path": path, "bytes": bytes, "modified": modified, "protected": protected })
        })
        .collect();

    json!({
        "volumes": volumes,
        "categories": categories,
        "folders": folders,
        "largeFiles": large_files,
        "special": special,
        "truncated": clock.hit(),
        "elapsedMs": started.elapsed().as_millis() as u64,
    })
}

/// `disk_cleanup` parameters, already tier-checked by the policy gate.
pub struct CleanupParams {
    pub categories: Vec<String>,
    pub files: Vec<String>,
    pub patterns: Vec<String>,
}

impl CleanupParams {
    pub fn from_json(params: &serde_json::Value) -> Self {
        let list = |k: &str| -> Vec<String> {
            params.get(k).and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
        };
        let mut categories: Vec<String> = Vec::new();
        for c in list("categories") {
            if !categories.contains(&c) {
                categories.push(c);
            }
        }
        CleanupParams { categories, files: list("files"), patterns: protect::patterns_from(params) }
    }
}

/// Check every listed file before anything is deleted: an existing regular
/// file (not a directory, not a reparse point) whose real path is inside a
/// profile folder of `layout.users`, and not protected. One bad file refuses
/// the whole op. Returns (path, bytes) pairs.
pub fn validate_files(files: &[String], layout: &Layout, patterns: &[String]) -> Result<Vec<(PathBuf, u64)>, String> {
    if files.is_empty() {
        return Ok(Vec::new());
    }
    let users = canonical(&layout.users).ok_or("users folder not found")?;
    let mut out = Vec::new();
    for f in files {
        let p = PathBuf::from(f.trim());
        let m = fs::symlink_metadata(&p).map_err(|e| format!("{f}: {e}"))?;
        if !m.is_file() || is_reparse(&m) {
            return Err(format!("{f}: not a regular file"));
        }
        let c = canonical(&p).ok_or_else(|| format!("{f}: cannot resolve"))?;
        if c != norm(&p) {
            return Err(format!("{f}: reached through a junction or link"));
        }
        let under_profile = inside(&c, &users) && c[users.len() + 1..].contains('\\');
        if !under_profile {
            return Err(format!("{f}: not inside a user profile"));
        }
        if crate::tiers::is_protected(f) || protect::is_protected(f, patterns) || protect::is_protected(&c, patterns) {
            return Err(format!("{f}: protected"));
        }
        out.push((p, m.len()));
    }
    Ok(out)
}

/// Bytes a cleanup would free, from a quick walk (for the employee notice).
/// Returns (bytes, complete).
pub fn estimate(layout: &Layout, p: &CleanupParams, files: &[(PathBuf, u64)], budget: Duration) -> (u64, bool) {
    let mut clock = Clock::new(budget);
    let profs = profiles(&layout.users);
    let mut total: u64 = files.iter().map(|(_, b)| b).sum();
    for id in &p.categories {
        if id == "hibernation" {
            total += file_size(&layout.drive_root.join("hiberfil.sys")).unwrap_or(0);
            continue;
        }
        for r in category_roots(id, layout, &profs) {
            let mut visit = |path: &Path, m: &fs::Metadata, _: &[usize]| {
                let kept = path.parent() == Some(r.path.as_path())
                    && r.keep.contains(&path.file_name().unwrap_or_default().to_string_lossy().to_lowercase());
                if !kept && !is_reparse(m) && !protect::is_protected(&path.to_string_lossy(), &p.patterns) {
                    total += m.len();
                }
            };
            walk(&r.path, Vec::new(), &HashMap::new(), &mut clock, &mut visit);
        }
    }
    (total, !clock.hit())
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct CatStats {
    pub freed: u64,
    pub deleted: u64,
    pub skipped: u64,
}

fn remove_file(p: &Path, m: &fs::Metadata) -> std::io::Result<()> {
    match fs::remove_file(p) {
        Ok(()) => Ok(()),
        Err(e) if m.permissions().readonly() => {
            let mut perm = m.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            perm.set_readonly(false);
            fs::set_permissions(p, perm).map_err(|_| e)?;
            fs::remove_file(p)
        }
        Err(e) => Err(e),
    }
}

/// Deletes the contents of cleanup roots under the §8.2 rules.
pub struct Cleaner<'a> {
    pub patterns: &'a [String],
    pub clock: Clock,
}

impl Cleaner<'_> {
    /// Delete what is inside `root` (the root itself stays).
    pub fn clean_root(&mut self, root: &Root, st: &mut CatStats) {
        // A root reached through a junction anywhere on its path is skipped.
        let Some(canon) = canonical(&root.path) else { return };
        if canon != norm(&root.path) {
            st.skipped += 1;
            return;
        }
        self.clean_dir(&root.path, &canon, Some(&root.keep), st);
    }

    fn clean_dir(&mut self, dir: &Path, canon_root: &str, keep: Option<&[String]>, st: &mut CatStats) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            if self.clock.over() {
                return;
            }
            let Ok(m) = e.metadata() else { continue };
            let path = e.path();
            if is_reparse(&m) {
                st.skipped += 1;
                continue;
            }
            if keep.is_some_and(|k| k.contains(&e.file_name().to_string_lossy().to_lowercase())) {
                continue;
            }
            if protect::is_protected(&path.to_string_lossy(), self.patterns) {
                st.skipped += 1;
                continue;
            }
            let contained = canonical(&path).is_some_and(|c| inside(&c, canon_root));
            if !contained {
                st.skipped += 1;
                continue;
            }
            if m.is_dir() {
                self.clean_dir(&path, canon_root, None, st);
                // Only succeeds once the folder is empty.
                let _ = fs::remove_dir(&path);
            } else {
                match remove_file(&path, &m) {
                    Ok(()) => {
                        st.deleted += 1;
                        st.freed += m.len();
                    }
                    Err(_) => st.skipped += 1, // in use or denied
                }
            }
        }
    }
}

/// Run a cleanup. `files` were validated by `validate_files`; `hibernate`
/// turns hibernation off (powercfg in production). Returns the §8.2 output.
pub fn cleanup(
    layout: &Layout,
    p: &CleanupParams,
    files: &[(PathBuf, u64)],
    deadline: Instant,
    started: Instant,
    hibernate: &dyn Fn() -> Result<(), String>,
) -> serde_json::Value {
    let free = || crate::sysinfo::disk_space(&layout.drive_root).map(|(_, f)| f).unwrap_or(0);
    let free_before = free();
    let mut freed_total = 0u64;

    let mut hibernation = "not-requested".to_string();
    if p.categories.iter().any(|c| c == "hibernation") {
        let size = file_size(&layout.drive_root.join("hiberfil.sys")).unwrap_or(0);
        hibernation = match hibernate() {
            Ok(()) => {
                freed_total += size;
                "off".into()
            }
            Err(e) => format!("failed: {e}"),
        };
    }

    let profs = profiles(&layout.users);
    let mut cleaner = Cleaner { patterns: &p.patterns, clock: Clock::until(deadline) };
    let mut cats = Vec::new();
    for id in p.categories.iter().filter(|c| *c != "hibernation") {
        let mut st = CatStats::default();
        for r in category_roots(id, layout, &profs) {
            if cleaner.clock.over() {
                break;
            }
            cleaner.clean_root(&r, &mut st);
        }
        freed_total += st.freed;
        cats.push(json!({ "id": id, "freedBytes": st.freed, "deleted": st.deleted, "skipped": st.skipped }));
    }

    let mut file_results = Vec::new();
    for (path, bytes) in files {
        let r = fs::symlink_metadata(path).and_then(|m| remove_file(path, &m));
        if r.is_ok() {
            freed_total += bytes;
        }
        file_results.push(json!({ "path": path.to_string_lossy(), "ok": r.is_ok(), "error": r.err().map(|e| e.to_string()) }));
    }

    json!({
        "freeBefore": free_before,
        "freeAfter": free(),
        "freedBytes": freed_total,
        "categories": cats,
        "files": file_results,
        "hibernation": hibernation,
        "incomplete": cleaner.clock.hit(),
        "elapsedMs": started.elapsed().as_millis() as u64,
    })
}

/// Most entries `protected_inside` will look at before refusing to guess.
const PROTECT_CHECK_MAX: usize = 50_000;

/// For `fs_delete`/`fs_move` of a folder: the first path inside it that is on
/// the protection list (a `*.pst` deep inside is not visible from the folder
/// name). Err when the folder is too large to check — refuse, don't guess.
pub fn protected_inside(path: &Path, patterns: &[String]) -> Result<Option<String>, String> {
    let Ok(m) = fs::symlink_metadata(path) else { return Ok(None) };
    if !m.is_dir() || is_reparse(&m) || patterns.is_empty() {
        return Ok(None);
    }
    let mut seen = 0usize;
    let mut stack = vec![path.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            seen += 1;
            if seen > PROTECT_CHECK_MAX {
                return Err("the folder is too large to check against the protection list".into());
            }
            let p = e.path().to_string_lossy().into_owned();
            if protect::is_protected(&p, patterns) {
                return Ok(Some(p));
            }
            if e.metadata().is_ok_and(|m| m.is_dir() && !is_reparse(&m)) {
                stack.push(e.path());
            }
        }
    }
    Ok(None)
}

/// `fs_list` (messages.md §8.3): one folder, not recursive, names and sizes
/// only. Reparse points are listed with `"reparse": true` and never entered;
/// asking to list one is refused.
pub fn list_dir(path: &str, limit: usize) -> Result<serde_json::Value, String> {
    let p = Path::new(path);
    let m = fs::symlink_metadata(p).map_err(|e| format!("{path}: {e}"))?;
    if is_reparse(&m) {
        return Err(format!("{path} is a junction or link; it is not entered"));
    }
    if !m.is_dir() {
        return Err(format!("{path} is not a folder"));
    }
    let limit = limit.clamp(1, 1000);
    let mut entries = Vec::new();
    let mut truncated = false;
    for e in fs::read_dir(p).map_err(|e| format!("{path}: {e}"))?.flatten() {
        if entries.len() >= limit {
            truncated = true;
            break;
        }
        let Ok(m) = e.metadata() else { continue };
        let dir = m.is_dir();
        let mut item = json!({
            "name": e.file_name().to_string_lossy(),
            "dir": dir,
            "bytes": if dir { serde_json::Value::Null } else { json!(m.len()) },
            "modified": modified_iso(&m),
        });
        if is_reparse(&m) {
            item["reparse"] = json!(true);
        }
        entries.push(item);
    }
    Ok(json!({ "path": path, "entries": entries, "truncated": truncated }))
}

/// `powercfg.exe /hibernate off` (bounded, no window). Never run in tests.
pub fn hibernate_off() -> Result<(), String> {
    let mut cmd = std::process::Command::new("powercfg.exe");
    cmd.args(["/hibernate", "off"]);
    let c = crate::commands::run_bounded(cmd, Duration::from_secs(30), 64 * 1024)?;
    if c.success {
        Ok(())
    } else {
        let text = format!("{} {}", String::from_utf8_lossy(&c.stdout), String::from_utf8_lossy(&c.stderr));
        let text: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
        Err(if text.is_empty() { format!("exit {}", c.code.unwrap_or(-1)) } else { text.chars().take(160).collect() })
    }
}

/// Friendly (English, Chinese) names for the employee notice.
pub fn friendly_name(id: &str) -> (&'static str, &'static str) {
    match id {
        "user_temp" => ("temporary files", "临时文件"),
        "windows_temp" => ("Windows temporary files", "Windows 临时文件"),
        "wu_download" => ("Windows Update cache", "Windows 更新缓存"),
        "delivery_optimization" => ("Delivery Optimization cache", "传递优化缓存"),
        "browser_cache" => ("browser cache", "浏览器缓存"),
        "teams_cache" => ("Teams cache", "Teams 缓存"),
        "crash_dumps" => ("crash reports", "崩溃报告"),
        "recycle_bin" => ("Recycle Bin", "回收站"),
        "hibernation" => ("hibernation file", "休眠文件"),
        _ => ("other files", "其他文件"),
    }
}

/// "12.3 GB" / "850 MB" (1024-based, like Explorer).
pub fn human_size(bytes: u64) -> String {
    const GB: f64 = (1u64 << 30) as f64;
    const MB: f64 = (1u64 << 20) as f64;
    let b = bytes as f64;
    if b >= GB {
        format!("{:.1} GB", b / GB)
    } else {
        format!("{} MB", (b / MB).ceil() as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(p: &Path, bytes: usize) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, vec![b'x'; bytes]).unwrap();
    }

    /// A fake machine in a temp dir (canonicalized so containment checks see
    /// the same long path the walker builds).
    fn machine() -> (tempfile::TempDir, Layout) {
        let tmp = tempfile::tempdir().unwrap();
        let root = PathBuf::from(norm_keep_case(&fs::canonicalize(tmp.path()).unwrap()));
        let l = Layout::under(&root);
        let w = l.users.join("w");
        put(&w.join(r"AppData\Local\Temp\a.tmp"), 100);
        put(&w.join(r"AppData\Local\Temp\sub\b.tmp"), 200);
        put(&w.join(r"AppData\Local\Temp\keep.pst"), 50);
        put(&w.join(r"AppData\Local\Google\Chrome\User Data\Default\Cache\Cache_Data\f1"), 300);
        put(&w.join(r"AppData\Local\Google\Chrome\User Data\Default\Login Data"), 10);
        put(&w.join(r"AppData\Local\Google\Chrome\User Data\Profile 2\Code Cache\js\f2"), 40);
        put(&w.join(r"Downloads\big.iso"), 5000);
        put(&w.join(r"OneDrive - Acme Corp\doc.docx"), 70);
        put(&l.users.join(r"Public\Downloads\shared.bin"), 9000);
        put(&l.windows.join(r"Temp\w.log"), 400);
        put(&l.recycle.join(r"S-1-5-21-1\desktop.ini"), 5);
        put(&l.recycle.join(r"S-1-5-21-1\$RABC.txt"), 600);
        put(&l.drive_root.join("hiberfil.sys"), 1234);
        (tmp, l)
    }

    fn norm_keep_case(p: &Path) -> String {
        let s = p.to_string_lossy().into_owned();
        s.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(s)
    }

    fn cat<'a>(out: &'a serde_json::Value, id: &str) -> &'a serde_json::Value {
        out["categories"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap()
    }

    #[test]
    fn profiles_skip_system_folders() {
        let (_t, l) = machine();
        fs::create_dir_all(l.users.join("Default")).unwrap();
        let names: Vec<String> = profiles(&l.users).iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec!["w".to_string()]);
    }

    #[test]
    fn scan_reports_categories_folders_large_files_and_specials() {
        let (_t, l) = machine();
        let params = ScanParams { top_files: 5, min_file_bytes: 1000, patterns: vec!["*.pst".into(), r"**\OneDrive*".into()] };
        let out = scan(&l, &params, json!([]), SCAN_BUDGET);
        assert_eq!(out["truncated"], false);
        // The protected .pst is not counted as cleanable.
        assert_eq!(cat(&out, "user_temp")["bytes"], 300);
        assert_eq!(cat(&out, "user_temp")["files"], 2);
        assert_eq!(cat(&out, "user_temp")["tier"], 1);
        assert_eq!(cat(&out, "browser_cache")["bytes"], 340);
        assert_eq!(cat(&out, "windows_temp")["bytes"], 400);
        // desktop.ini at the SID level is kept, so not counted.
        assert_eq!(cat(&out, "recycle_bin")["bytes"], 600);
        assert_eq!(cat(&out, "recycle_bin")["tier"], 2);
        assert_eq!(cat(&out, "hibernation")["bytes"], 1234);
        // Public is not a profile, so its file is no "large file" either way...
        let large = out["largeFiles"].as_array().unwrap();
        assert!(large.iter().any(|f| f["path"].as_str().unwrap().ends_with("big.iso") && f["bytes"] == 5000));
        // ...but large files cover all of Users.
        assert_eq!(large[0]["bytes"], 9000);
        let folders = out["folders"].as_array().unwrap();
        let od = folders.iter().find(|f| f["path"].as_str().unwrap().contains("OneDrive")).unwrap();
        assert_eq!(od["protected"], true);
        assert_eq!(od["bytes"], 70);
        let dl = folders.iter().find(|f| f["path"].as_str().unwrap().ends_with("Downloads")).unwrap();
        assert_eq!((dl["bytes"].as_u64(), dl["protected"].as_bool()), (Some(5000), Some(false)));
        assert!(out["special"].as_array().unwrap().iter().any(|s| s["id"] == "hiberfil"));
    }

    #[test]
    fn a_spent_budget_marks_the_scan_truncated() {
        let (_t, l) = machine();
        let params = ScanParams { top_files: 5, min_file_bytes: 1, patterns: vec![] };
        let out = scan(&l, &params, json!([]), Duration::ZERO);
        assert_eq!(out["truncated"], true);
    }

    #[test]
    fn cleanup_deletes_contents_keeps_roots_and_skips_protected() {
        let (_t, l) = machine();
        let p = CleanupParams {
            categories: vec!["user_temp".into(), "browser_cache".into(), "recycle_bin".into()],
            files: vec![],
            patterns: vec!["*.pst".into(), r"**\User Data\**\Login Data*".into()],
        };
        let start = Instant::now();
        let out = cleanup(&l, &p, &[], start + CLEANUP_BUDGET, start, &|| Err("not in tests".into()));
        let temp = l.users.join(r"w\AppData\Local\Temp");
        assert!(temp.is_dir(), "the root itself stays");
        assert!(!temp.join("a.tmp").exists() && !temp.join("sub").exists(), "contents and emptied folders go");
        assert!(temp.join("keep.pst").exists(), "protected file survives");
        let ud = l.users.join(r"w\AppData\Local\Google\Chrome\User Data");
        assert!(ud.join(r"Default\Login Data").exists());
        assert!(ud.join(r"Default\Cache").is_dir() && !ud.join(r"Default\Cache\Cache_Data").exists());
        assert!(l.recycle.join(r"S-1-5-21-1\desktop.ini").exists());
        assert!(!l.recycle.join(r"S-1-5-21-1\$RABC.txt").exists());
        assert_eq!(cat(&out, "user_temp")["freedBytes"], 300);
        assert_eq!(cat(&out, "user_temp")["deleted"], 2);
        assert_eq!(cat(&out, "user_temp")["skipped"], 1);
        assert_eq!(out["freedBytes"], 300 + 340 + 600);
        assert_eq!(out["hibernation"], "not-requested");
        assert_eq!(out["incomplete"], false);
        // Untouched: personal files and other categories.
        assert!(l.users.join(r"w\Downloads\big.iso").exists());
        assert!(l.windows.join(r"Temp\w.log").exists());
    }

    #[test]
    fn hibernation_result_is_reported() {
        let (_t, l) = machine();
        let p = CleanupParams { categories: vec!["hibernation".into()], files: vec![], patterns: vec![] };
        let start = Instant::now();
        let out = cleanup(&l, &p, &[], start + CLEANUP_BUDGET, start, &|| Err("access denied".into()));
        assert_eq!(out["hibernation"], "failed: access denied");
        let out = cleanup(&l, &p, &[], start + CLEANUP_BUDGET, start, &|| Ok(()));
        assert_eq!(out["hibernation"], "off");
        assert_eq!(out["freedBytes"], 1234);
    }

    #[test]
    fn listed_files_are_validated_as_a_whole_then_deleted() {
        let (_t, l) = machine();
        let iso = l.users.join(r"w\Downloads\big.iso").to_string_lossy().into_owned();
        let doc = l.users.join(r"w\OneDrive - Acme Corp\doc.docx").to_string_lossy().into_owned();
        let pats = vec![r"**\OneDrive*".to_string()];
        assert!(validate_files(&[iso.clone(), doc], &l, &pats).is_err(), "one protected file refuses all");
        let folder = l.users.join(r"w\Downloads").to_string_lossy().into_owned();
        assert!(validate_files(&[folder], &l, &pats).is_err(), "folders are not files");
        let outside = l.windows.join(r"Temp\w.log").to_string_lossy().into_owned();
        assert!(validate_files(&[outside], &l, &pats).is_err(), "outside the profiles");
        let missing = l.users.join(r"w\nope.bin").to_string_lossy().into_owned();
        assert!(validate_files(&[missing], &l, &pats).is_err());

        let files = validate_files(&[iso.clone()], &l, &pats).unwrap();
        let p = CleanupParams { categories: vec![], files: vec![iso.clone()], patterns: pats };
        assert_eq!(estimate(&l, &p, &files, ESTIMATE_BUDGET), (5000, true));
        let start = Instant::now();
        let out = cleanup(&l, &p, &files, start + CLEANUP_BUDGET, start, &|| Ok(()));
        assert_eq!(out["files"][0]["ok"], true);
        assert!(out["files"][0]["error"].is_null());
        assert!(!Path::new(&iso).exists());
    }

    #[test]
    fn estimate_sums_what_cleanup_would_remove() {
        let (_t, l) = machine();
        let p = CleanupParams { categories: vec!["user_temp".into(), "hibernation".into()], files: vec![], patterns: vec!["*.pst".into()] };
        assert_eq!(estimate(&l, &p, &[], ESTIMATE_BUDGET), (300 + 1234, true));
    }

    #[test]
    fn junctions_inside_a_root_are_never_followed() {
        let (_t, l) = machine();
        let victim = l.users.join(r"w\Documents\precious.txt");
        put(&victim, 10);
        let temp = l.users.join(r"w\AppData\Local\Temp");
        let link = temp.join("link");
        // A directory symlink needs a privilege; a junction usually does not.
        let made = std::os::windows::fs::symlink_dir(victim.parent().unwrap(), &link).is_ok()
            || std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(victim.parent().unwrap())
                .output()
                .is_ok_and(|o| o.status.success());
        if !made {
            eprintln!("skipping: cannot create a junction or symlink here");
            return;
        }
        // The scan does not count through it (100 + 200 + 50, not + 10).
        let scan_out = scan(&l, &ScanParams { top_files: 5, min_file_bytes: 1, patterns: vec![] }, json!([]), SCAN_BUDGET);
        assert_eq!(cat(&scan_out, "user_temp")["bytes"], 350);
        let p = CleanupParams { categories: vec!["user_temp".into()], files: vec![], patterns: vec![] };
        let start = Instant::now();
        let out = cleanup(&l, &p, &[], start + CLEANUP_BUDGET, start, &|| Ok(()));
        assert!(victim.exists(), "the junction target must survive");
        assert!(fs::symlink_metadata(&link).is_ok(), "the reparse point itself is skipped, not deleted");
        assert!(cat(&out, "user_temp")["skipped"].as_u64().unwrap() >= 1);
        // A listed file reached through the junction is refused.
        let via = link.join("precious.txt").to_string_lossy().into_owned();
        assert!(validate_files(&[via], &l, &[]).is_err());
        let _ = fs::remove_dir(&link);
    }

    #[test]
    fn a_root_reached_through_a_junction_is_skipped() {
        let (_t, l) = machine();
        // Profile v's AppData is a junction, so v\AppData\Local\CrashDumps is
        // a real folder whose canonical path lies elsewhere.
        let real = l.drive_root.join("elsewhere");
        put(&real.join(r"Local\CrashDumps\x.tmp"), 10);
        let v = l.users.join("v");
        fs::create_dir_all(&v).unwrap();
        let appdata = v.join("AppData");
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&appdata).arg(&real).output().is_ok_and(|o| o.status.success());
        if !made {
            eprintln!("skipping: cannot create a junction here");
            return;
        }
        let p = CleanupParams { categories: vec!["crash_dumps".into()], files: vec![], patterns: vec![] };
        let start = Instant::now();
        let out = cleanup(&l, &p, &[], start + CLEANUP_BUDGET, start, &|| Ok(()));
        assert!(real.join(r"Local\CrashDumps\x.tmp").exists(), "nothing behind the junction is deleted");
        assert!(cat(&out, "crash_dumps")["skipped"].as_u64().unwrap() >= 1);
        // A junction as the root itself is not a root at all.
        let crash = l.users.join(r"w\AppData\Local\CrashDumps");
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&crash).arg(&real).output().is_ok_and(|o| o.status.success());
        if made {
            assert!(category_roots("crash_dumps", &l, &profiles(&l.users)).iter().all(|r| r.path != crash));
            let _ = fs::remove_dir(&crash);
        }
        let _ = fs::remove_dir(&appdata);
    }

    #[test]
    fn list_dir_shows_names_sizes_and_marks_links_without_entering() {
        let (_t, l) = machine();
        let w = l.users.join("w");
        let out = list_dir(&w.join("Downloads").to_string_lossy(), 200).unwrap();
        let e = &out["entries"][0];
        assert_eq!((e["name"].as_str(), e["dir"].as_bool(), e["bytes"].as_u64()), (Some("big.iso"), Some(false), Some(5000)));
        assert!(e["modified"].as_str().unwrap().ends_with('Z'));
        assert!(e.get("reparse").is_none());
        let top = list_dir(&w.to_string_lossy(), 1).unwrap();
        assert_eq!(top["truncated"], true);
        assert_eq!(top["entries"].as_array().unwrap().len(), 1);
        assert!(top["entries"][0]["bytes"].is_null());
        assert!(list_dir(&w.join(r"Downloads\big.iso").to_string_lossy(), 10).is_err());
        // A junction is listed, flagged, and refused as a target.
        let link = w.join("link");
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(w.join("Downloads")).output().is_ok_and(|o| o.status.success());
        if made {
            let out = list_dir(&w.to_string_lossy(), 200).unwrap();
            let j = out["entries"].as_array().unwrap().iter().find(|e| e["name"] == "link").unwrap();
            assert_eq!(j["reparse"], true);
            assert!(list_dir(&link.to_string_lossy(), 10).is_err());
            let _ = fs::remove_dir(&link);
        }
    }

    #[test]
    fn sizes_read_like_explorer() {
        assert_eq!(human_size(12 * (1 << 30) + (1 << 29)), "12.5 GB");
        assert_eq!(human_size(1), "1 MB");
        assert_eq!(human_size(0), "0 MB");
    }
}
