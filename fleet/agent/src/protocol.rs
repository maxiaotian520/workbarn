//! Wire format shared between the Workbarn host ("mother") and this agent.
//! Mirrors protocol/messages.md. Keep field names in sync with that document.

use serde::{Deserialize, Serialize};

/// Action kinds the agent understands. The agent has no repair knowledge of its
/// own: the host's AI composes every repair as one of these primitives.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    // --- No approval required ---
    Info,
    CmdReadonly,
    FsList,
    FsRead,
    FsSearch,
    FsCreate,
    // --- Approval required for pre-existing data ---
    FsWrite,
    FsDelete,
    FsMove,
    CmdRun,
    ReadSensitive,
    BrowserOpen,
    BrowserClose,
    // --- Undo of a prior op ---
    Undo,
    // --- v0.4: disk space (rules.md §15) ---
    /// Read-only: free space, cleanable caches, folder sizes, large files.
    DiskScan,
    /// Really deletes agent-defined cache folders and/or listed files.
    DiskCleanup,
    // --- v0.6 (rules.md §17, messages.md §9) ---
    /// Start a remote desktop session in the employee's console session.
    DeskStart,
    DeskStop,
    /// Screenshot / mouse+keyboard: only inside a live desk session.
    DeskScreen,
    DeskInput,
    /// A command as the signed-in employee (their non-elevated token).
    UserRun,
    /// Background command (as SYSTEM, or as the employee with `asUser`).
    JobStart,
    JobStatus,
    JobCancel,
    /// Binary file transfer agent → host / host → agent.
    FilePull,
    FilePush,
    /// One action in the clean browser opened by `browser_open`.
    BrowserDo,
}

/// What this agent build can do beyond v0.5 (reported in hello/heartbeat).
pub const CAPABILITIES: &[&str] = &["desk", "user_run", "jobs", "files", "browser_do"];

impl Kind {
    /// Whether this kind, in principle, requires an operator approval token.
    /// Note: `FsWrite`/`FsDelete`/`FsMove` only need approval when the target
    /// is pre-existing data (not agent-created) — decided later by the policy
    /// engine, which has the ledger. This returns the *maximum* requirement.
    pub fn may_require_approval(&self) -> bool {
        matches!(
            self,
            Kind::FsWrite
                | Kind::FsDelete
                | Kind::FsMove
                | Kind::CmdRun
                | Kind::ReadSensitive
                | Kind::BrowserOpen
                | Kind::DiskCleanup
                | Kind::DeskStart
                | Kind::UserRun
                | Kind::JobStart
                | Kind::FilePush
                | Kind::FilePull
        )
    }

    /// Kinds that are always auto-allowed regardless of target.
    pub fn is_always_auto(&self) -> bool {
        matches!(
            self,
            Kind::Info
                | Kind::CmdReadonly
                | Kind::FsList
                | Kind::FsRead
                | Kind::FsSearch
                | Kind::FsCreate
                | Kind::BrowserClose
                | Kind::DiskScan
        )
    }
}

/// How fully an executed op can be rolled back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UndoLevel {
    Full,
    Partial,
    None,
}

/// A single operation request from the host.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OpRequest {
    pub op_id: String,
    pub kind: Kind,
    /// Kind-specific parameters. Shape depends on `kind`; see messages.md.
    pub params: serde_json::Value,
    /// Operator-facing reason shown in the approval card.
    pub reason: String,
    /// Present only when the operator clicked "同意". Verified by the policy
    /// engine before any mutating work begins.
    #[serde(default)]
    pub approval: Option<Approval>,
}

/// Approval token minted by the host when the operator clicks "同意".
/// Binds the approval to one device, one exact operation, a short window,
/// and a single use. See messages.md §5.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Approval {
    pub op_id: String,
    pub device_id: String,
    /// sha256 over the canonical JSON of (kind, params). Prevents approving A
    /// then executing B.
    pub op_hash: String,
    pub issued_at: String,
    pub expires_at: String,
    /// Single-use random value; the agent remembers spent nonces.
    pub nonce: String,
    /// The tier the operator confirmed (1 = one click, 2 = two-step). Signed,
    /// and must be at least the tier the agent computes itself (rules.md §9).
    #[serde(default)]
    pub tier: u8,
    /// Ed25519 signature by the host's private key over the fields above.
    pub sig: String,
}

/// Result returned to the host after an op runs (or is refused).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct OpResult {
    pub op_id: String,
    pub ok: bool,
    #[serde(default)]
    pub output: String,
    #[serde(default)]
    pub undo: Option<UndoHandle>,
    /// True when the op touched only agent-created items (explains to the UI
    /// why no approval was asked).
    #[serde(default)]
    pub owned_by_agent: bool,
    /// Set when `ok == false`: why the agent refused or failed.
    #[serde(default)]
    pub error: Option<String>,
    /// The tier the agent computed for this op (rules.md §9).
    #[serde(default)]
    pub tier: u8,
    /// For tier-2 ops: "created", "recent" (reused one from the last 24 h),
    /// "disabled" (System Protection off) or "failed: …" (rules.md §6.1).
    #[serde(default, rename = "restorePoint", skip_serializing_if = "Option::is_none")]
    pub restore_point: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UndoHandle {
    pub undo_id: String,
    pub level: UndoLevel,
}

/// The outer wrapper every message travels in (messages.md §2). `body` carries
/// the type-specific payload (an `OpRequest`, `OpResult`, heartbeat metrics,
/// etc.) and is parsed according to `typ`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Envelope {
    pub v: u32,
    pub id: String,
    #[serde(rename = "type")]
    pub typ: String,
    pub ts: String,
    #[serde(default, rename = "deviceId")]
    pub device_id: String,
    pub body: serde_json::Value,
}

impl Envelope {
    pub fn new(typ: &str, device_id: &str, now_utc: &str, id: &str, body: serde_json::Value) -> Self {
        Envelope {
            v: 1,
            id: id.to_string(),
            typ: typ.to_string(),
            ts: now_utc.to_string(),
            device_id: device_id.to_string(),
            body,
        }
    }
}

/// Canonical hash of an operation's (kind, params), matching what the host
/// signs. Both sides must serialize identically, so we re-encode through
/// serde_json which sorts nothing — therefore the host must send already
/// canonicalized params and we hash the exact bytes we received for the match.
pub fn op_hash(kind: &Kind, params: &serde_json::Value) -> String {
    use sha2::{Digest, Sha256};
    // Serialize kind as its snake_case tag, then the params, joined by a byte
    // that cannot appear in a JSON token.
    let kind_json = serde_json::to_string(kind).unwrap_or_default();
    let params_json = canonical_json(params);
    let mut hasher = Sha256::new();
    hasher.update(kind_json.as_bytes());
    hasher.update([0u8]);
    hasher.update(params_json.as_bytes());
    hex::encode(hasher.finalize())
}

/// Deterministic JSON: object keys sorted recursively. Guarantees the host and
/// agent compute the same `op_hash` for equal logical values.
fn canonical_json(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .iter()
                .map(|k| format!("{}:{}", serde_json::to_string(k).unwrap(), canonical_json(&map[*k])))
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        serde_json::Value::Array(arr) => {
            let parts: Vec<String> = arr.iter().map(canonical_json).collect();
            format!("[{}]", parts.join(","))
        }
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn op_hash_is_key_order_independent() {
        let a = json!({ "path": "C:\\x", "value": 1 });
        let b = json!({ "value": 1, "path": "C:\\x" });
        assert_eq!(op_hash(&Kind::CmdRun, &a), op_hash(&Kind::CmdRun, &b));
    }

    #[test]
    fn op_hash_changes_with_params() {
        let a = json!({ "path": "C:\\a" });
        let b = json!({ "path": "C:\\b" });
        assert_ne!(op_hash(&Kind::FsDelete, &a), op_hash(&Kind::FsDelete, &b));
    }

    #[test]
    fn op_hash_changes_with_kind() {
        let p = json!({ "path": "C:\\a" });
        assert_ne!(op_hash(&Kind::FsDelete, &p), op_hash(&Kind::FsWrite, &p));
    }

    #[test]
    fn op_hash_matches_host_typescript() {
        // Cross-language interop: this exact value is produced by the host-side
        // TypeScript opHash('fs_delete', { path: 'C:\\a' }). If either side's
        // canonicalization changes, this breaks — which is the point.
        let p = json!({ "path": "C:\\a" });
        assert_eq!(
            op_hash(&Kind::FsDelete, &p),
            "bb29920e064da13a281170551b573af4d31c79a285db922238ae267e4f8735b1"
        );
    }

    #[test]
    fn readonly_kinds_are_auto() {
        assert!(Kind::Info.is_always_auto());
        assert!(Kind::FsRead.is_always_auto());
        assert!(!Kind::CmdRun.is_always_auto());
        assert!(!Kind::FsDelete.is_always_auto());
    }
}
