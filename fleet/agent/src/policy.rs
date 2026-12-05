//! The guardrail. This is the agent's last line of defense: even if the host
//! is buggy or tricked, nothing that changes pre-existing data runs here
//! without a valid, operator-minted approval token. Mirrors protocol/rules.md.

use crate::ledger::Ledger;
use crate::protocol::{op_hash, Kind, OpRequest};
use crate::tiers::{self, Classified};

/// Outcome of evaluating an op against the rules, *before* execution.
#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    /// May run. Carries the tier the agent computed (0 = no approval needed;
    /// 1/2 = a valid approval for at least that tier was attached).
    Allow(u8),
    /// Refused before any work happens.
    Refuse(RefuseReason),
}

#[derive(Debug, PartialEq, Eq)]
pub enum RefuseReason {
    /// A mutating op arrived without any approval token.
    ApprovalRequired,
    /// Token present but failed a check.
    BadApproval(&'static str),
    /// Target is inside a path the agent must never change remotely.
    ProtectedPath,
    /// Reading sensitive content was requested without the sensitive flag/approval.
    SensitiveBlocked,
    /// Message/params malformed.
    Malformed(&'static str),
    /// Tier 3: on the forbidden list (rules.md §10); the rule id says which.
    Forbidden(String),
    /// The approval was for a lower tier than the agent computed.
    TierTooLow { needed: u8, approved: u8 },
}

/// Environment the policy needs: who we are, and "now" for expiry checks.
pub struct PolicyCtx<'a> {
    pub device_id: &'a str,
    /// RFC3339 "now", compared lexically against ISO-8601 UTC timestamps.
    pub now_utc: &'a str,
    pub ledger: &'a Ledger,
}

fn normalize_path(p: &str) -> String {
    tiers::normalize_path(p)
}

/// Paths the agent refuses to modify remotely, approval or not: the shared
/// protected prefixes (rules.md §5) plus the agent's own configured tree.
pub fn is_protected_path(path: &str, agent_root: &str) -> bool {
    if tiers::is_protected(path) {
        return true;
    }
    let root = normalize_path(agent_root);
    !root.is_empty() && normalize_path(path).starts_with(&root)
}

/// The agent's own program and data folders (never readable in bulk).
pub fn is_agent_tree(path: &str, agent_root: &str) -> bool {
    let n = normalize_path(path);
    let root = normalize_path(agent_root);
    n.starts_with(r"c:\programdata\workbarn fleet agent")
        || n.starts_with(r"c:\program files\workbarn fleet agent")
        || (!root.is_empty() && n.starts_with(&root))
}

fn param_path(req: &OpRequest) -> Option<&str> {
    req.params.get("path").and_then(|v| v.as_str())
}

/// The shared classification plus what only the agent can see: its own
/// install tree, its ledger (agent-owned files drop to tier 0) and the real
/// size of a folder (more than the bulk limits raises delete/move to tier 2).
pub fn classify_for_agent(req: &OpRequest, ledger: &Ledger, agent_root: &str) -> Classified {
    let c = tiers::classify(&req.kind, &req.params);
    if c.tier >= 3 {
        return c;
    }
    let is_fs = matches!(req.kind, Kind::FsCreate | Kind::FsWrite | Kind::FsDelete | Kind::FsMove | Kind::FilePush);
    if is_fs {
        let targets = ["path", "to"].iter().filter_map(|k| req.params.get(*k).and_then(|v| v.as_str()));
        if targets.into_iter().any(|p| is_protected_path(p, agent_root)) {
            return Classified { tier: 3, rule: "protected-path".into() };
        }
    }
    let floor = tiers::min_tier(&req.params);
    let path = param_path(req).unwrap_or("");
    if matches!(req.kind, Kind::FsWrite | Kind::FsDelete | Kind::FsMove)
        && c.tier == 1
        && ledger.is_agent_owned_unchanged(path)
    {
        return Classified { tier: floor, rule: if floor > 0 { "min-tier".into() } else { "agent-owned".into() } };
    }
    // Pushing over a file that is not the agent's own replaces employee data:
    // at least one confirmation, whatever the host said (rules.md §17).
    if req.kind == Kind::FilePush && c.tier < 1 && std::path::Path::new(path).exists() && !ledger.is_agent_owned_unchanged(path) {
        return Classified { tier: 1, rule: "existing-file".into() };
    }
    if matches!(req.kind, Kind::FsDelete | Kind::FsMove) && c.tier < 2 && tiers::exceeds_bulk(std::path::Path::new(path)) {
        return Classified { tier: 2, rule: "bulk".into() };
    }
    c
}

/// Core evaluation. `agent_root` is the agent's own install/data tree.
pub fn evaluate(req: &OpRequest, ctx: &PolicyCtx, agent_root: &str) -> Decision {
    // Shape checks first.
    let needs_path = matches!(
        req.kind,
        Kind::FsCreate | Kind::FsRead | Kind::FsWrite | Kind::FsDelete | Kind::FsMove | Kind::FsList | Kind::FilePull | Kind::FilePush
    );
    if needs_path && param_path(req).is_none() {
        return Decision::Refuse(RefuseReason::Malformed(match req.kind {
            Kind::FsCreate => "fs_create needs path",
            Kind::FsRead => "fs_read needs path",
            Kind::FsList => "fs_list needs path",
            _ => "op needs path",
        }));
    }
    // Plain reads never reach sensitive content; that is `read_sensitive`
    // (or `file_pull` with `sensitive: true`, tier 1).
    if req.kind == Kind::FsRead && param_path(req).is_some_and(is_sensitive_path) {
        return Decision::Refuse(RefuseReason::SensitiveBlocked);
    }
    if req.kind == Kind::FilePull {
        let path = param_path(req).unwrap_or_default();
        let flagged = req.params.get("sensitive").and_then(|v| v.as_bool()).unwrap_or(false);
        if is_sensitive_path(path) && !flagged {
            return Decision::Refuse(RefuseReason::SensitiveBlocked);
        }
        // The agent's own tree holds its device secret and audit trail.
        if is_agent_tree(path, agent_root) {
            return Decision::Refuse(RefuseReason::ProtectedPath);
        }
    }

    let c = classify_for_agent(req, ctx.ledger, agent_root);
    if c.tier >= 3 {
        return Decision::Refuse(if c.rule == "protected-path" {
            RefuseReason::ProtectedPath
        } else {
            RefuseReason::Forbidden(c.rule)
        });
    }
    if c.tier == 0 {
        return Decision::Allow(0);
    }
    if let Some(refusal) = check_approval(req, ctx) {
        return Decision::Refuse(refusal);
    }
    let approved = req.approval.as_ref().map(|a| a.tier).unwrap_or(0);
    if approved < c.tier {
        return Decision::Refuse(RefuseReason::TierTooLow { needed: c.tier, approved });
    }
    Decision::Allow(c.tier)
}

/// Verify the approval token binds to this exact op, device, time window, and
/// has not been used. Signature verification is done by the caller (it needs
/// the host public key) so this stays unit-testable without keys.
fn check_approval(req: &OpRequest, ctx: &PolicyCtx) -> Option<RefuseReason> {
    let Some(appr) = &req.approval else {
        return Some(RefuseReason::ApprovalRequired);
    };
    if appr.op_id != req.op_id {
        return Some(RefuseReason::BadApproval("op_id mismatch"));
    }
    if appr.device_id != ctx.device_id {
        return Some(RefuseReason::BadApproval("device mismatch"));
    }
    if appr.op_hash != op_hash(&req.kind, &req.params) {
        return Some(RefuseReason::BadApproval("op content changed"));
    }
    // Expiry: timestamps are ISO-8601 UTC ("...Z"), lexical compare is valid.
    if ctx.now_utc > appr.expires_at.as_str() {
        return Some(RefuseReason::BadApproval("expired"));
    }
    if ctx.ledger.is_nonce_spent(&appr.nonce) {
        return Some(RefuseReason::BadApproval("nonce reused"));
    }
    None
}

/// Sensitive locations the agent will not read via ordinary `fs_read`.
/// rules.md §4. Matched case-insensitively as substrings/suffixes.
pub fn is_sensitive_path(path: &str) -> bool {
    let n = normalize_path(path);
    const SENSITIVE_MARKERS: &[&str] = &[
        r"\.ssh\",
        r"\appdata\local\google\chrome\user data\",
        r"\appdata\local\microsoft\edge\user data\",
        r"\appdata\roaming\mozilla\firefox\profiles\",
        r"\appdata\local\microsoft\outlook\", // .ost/.pst live here
        r"\appdata\roaming\microsoft\credentials\",
        r"\appdata\roaming\microsoft\protect\",
    ];
    if SENSITIVE_MARKERS.iter().any(|m| n.contains(m)) {
        return true;
    }
    // Personal document folders (content). Anchored under the user profile so
    // only the real `C:\Users\<name>\Desktop\...` etc. count — not any folder
    // that merely happens to be named "desktop" elsewhere on disk.
    if is_in_user_personal_dir(&n) {
        return true;
    }
    // Credential-ish file suffixes anywhere.
    const SENSITIVE_SUFFIXES: &[&str] = &[".pst", ".ost", ".pfx", ".pem", ".key", ".kdbx"];
    SENSITIVE_SUFFIXES.iter().any(|s| n.ends_with(s))
}

/// True if `n` (already normalized: lowercase, backslashes) points inside a
/// user's personal content folder, i.e. `...\users\<name>\<folder>\...` where
/// `<folder>` is Desktop/Documents/Pictures/Downloads/Videos.
fn is_in_user_personal_dir(n: &str) -> bool {
    const USERS: &str = r"\users\";
    let Some(idx) = n.find(USERS) else { return false };
    let rest = &n[idx + USERS.len()..];
    let segs: Vec<&str> = rest.split('\\').collect();
    if segs.len() < 2 {
        return false;
    }
    matches!(segs[1], "desktop" | "documents" | "pictures" | "downloads" | "videos")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::Ledger;
    use crate::protocol::{Approval, Kind, OpRequest};
    use serde_json::json;

    const ROOT: &str = r"C:\Program Files\Workbarn Fleet Agent\";

    fn ctx<'a>(ledger: &'a Ledger) -> PolicyCtx<'a> {
        PolicyCtx { device_id: "dev_1", now_utc: "2026-10-20T10:00:00Z", ledger }
    }

    fn req(kind: Kind, params: serde_json::Value) -> OpRequest {
        OpRequest { op_id: "op_1".into(), kind, params, reason: "r".into(), approval: None }
    }

    fn good_approval(req: &OpRequest) -> Approval {
        Approval {
            op_id: req.op_id.clone(),
            device_id: "dev_1".into(),
            op_hash: op_hash(&req.kind, &req.params),
            issued_at: "2026-10-20T09:59:00Z".into(),
            expires_at: "2026-10-20T10:04:00Z".into(),
            nonce: "n1".into(),
            tier: 2,
            sig: "sig".into(),
        }
    }

    #[test]
    fn view_is_auto() {
        let l = Ledger::in_memory();
        assert_eq!(evaluate(&req(Kind::Info, json!({})), &ctx(&l), ROOT), Decision::Allow(0));
    }

    #[test]
    fn delete_without_approval_refused() {
        let l = Ledger::in_memory();
        let r = req(Kind::FsDelete, json!({ "path": r"C:\Users\w\notes.txt" }));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Refuse(RefuseReason::ApprovalRequired));
    }

    #[test]
    fn delete_with_valid_approval_allowed() {
        let l = Ledger::in_memory();
        let mut r = req(Kind::FsDelete, json!({ "path": r"C:\Users\w\notes.txt" }));
        r.approval = Some(good_approval(&r));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Allow(1));
    }

    #[test]
    fn approval_for_different_op_rejected() {
        let l = Ledger::in_memory();
        let mut r = req(Kind::FsDelete, json!({ "path": r"C:\Users\w\a.txt" }));
        // Approval minted for a DIFFERENT path.
        let other = req(Kind::FsDelete, json!({ "path": r"C:\Users\w\b.txt" }));
        r.approval = Some(good_approval(&other));
        // op_id also differs -> caught; set equal to isolate the hash check.
        if let Some(a) = r.approval.as_mut() {
            a.op_id = r.op_id.clone();
        }
        assert_eq!(
            evaluate(&r, &ctx(&l), ROOT),
            Decision::Refuse(RefuseReason::BadApproval("op content changed"))
        );
    }

    #[test]
    fn expired_approval_rejected() {
        let l = Ledger::in_memory();
        let mut r = req(Kind::CmdRun, json!({ "command": "x" }));
        let mut a = good_approval(&r);
        a.expires_at = "2026-10-20T09:00:00Z".into(); // before now
        r.approval = Some(a);
        assert_eq!(
            evaluate(&r, &ctx(&l), ROOT),
            Decision::Refuse(RefuseReason::BadApproval("expired"))
        );
    }

    #[test]
    fn reused_nonce_rejected() {
        let mut l = Ledger::in_memory();
        l.mark_nonce_spent("n1");
        let mut r = req(Kind::CmdRun, json!({ "command": "x" }));
        r.approval = Some(good_approval(&r));
        assert_eq!(
            evaluate(&r, &ctx(&l), ROOT),
            Decision::Refuse(RefuseReason::BadApproval("nonce reused"))
        );
    }

    #[test]
    fn wrong_device_rejected() {
        let l = Ledger::in_memory();
        let mut r = req(Kind::CmdRun, json!({ "command": "x" }));
        let mut a = good_approval(&r);
        a.device_id = "dev_other".into();
        r.approval = Some(a);
        assert_eq!(
            evaluate(&r, &ctx(&l), ROOT),
            Decision::Refuse(RefuseReason::BadApproval("device mismatch"))
        );
    }

    #[test]
    fn agent_owned_file_deletes_without_approval() {
        let mut l = Ledger::in_memory();
        let path = r"C:\Users\w\AppData\Local\Temp\agent_made.txt";
        l.record_created(path, "deadbeef");
        let r = req(Kind::FsDelete, json!({ "path": path }));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Allow(0));
    }

    #[test]
    fn agent_file_changed_by_someone_needs_approval() {
        let mut l = Ledger::in_memory();
        let path = r"C:\Users\w\AppData\Local\Temp\agent_made.txt";
        l.record_created(path, "deadbeef");
        l.note_external_change(path); // fingerprint no longer matches
        let r = req(Kind::FsDelete, json!({ "path": path }));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Refuse(RefuseReason::ApprovalRequired));
    }

    #[test]
    fn cannot_modify_protected_path_even_with_approval() {
        let l = Ledger::in_memory();
        let mut r = req(Kind::FsDelete, json!({ "path": r"C:\Windows\System32\drivers\etc\hosts" }));
        r.approval = Some(good_approval(&r));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Refuse(RefuseReason::ProtectedPath));
    }

    #[test]
    fn cannot_modify_agent_self_even_with_approval() {
        let l = Ledger::in_memory();
        let p = format!("{}policy.bin", ROOT);
        let mut r = req(Kind::FsWrite, json!({ "path": p }));
        r.approval = Some(good_approval(&r));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Refuse(RefuseReason::ProtectedPath));
    }

    #[test]
    fn create_into_startup_needs_approval() {
        let l = Ledger::in_memory();
        let p = r"C:\Users\w\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup\x.bat";
        let r = req(Kind::FsCreate, json!({ "path": p }));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Refuse(RefuseReason::ApprovalRequired));
    }

    #[test]
    fn create_into_normal_path_is_auto() {
        let l = Ledger::in_memory();
        let r = req(Kind::FsCreate, json!({ "path": r"C:\Users\w\Desktop\new.txt" }));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Allow(0));
    }

    #[test]
    fn reading_ssh_key_is_blocked_from_plain_read() {
        let l = Ledger::in_memory();
        let r = req(Kind::FsRead, json!({ "path": r"C:\Users\w\.ssh\id_rsa" }));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Refuse(RefuseReason::SensitiveBlocked));
    }

    #[test]
    fn reading_personal_doc_blocked_but_config_allowed() {
        let l = Ledger::in_memory();
        let doc = req(Kind::FsRead, json!({ "path": r"C:\Users\w\Documents\salary.xlsx" }));
        assert_eq!(evaluate(&doc, &ctx(&l), ROOT), Decision::Refuse(RefuseReason::SensitiveBlocked));
        let cfg = req(Kind::FsRead, json!({ "path": r"C:\Users\w\AppData\Roaming\App\config.ini" }));
        assert_eq!(evaluate(&cfg, &ctx(&l), ROOT), Decision::Allow(0));
    }

    #[test]
    fn folder_named_desktop_outside_users_is_not_sensitive() {
        // Regression: a path like ...\data\desktop\... must NOT be treated as
        // the user's Desktop. Only \Users\<name>\Desktop\ counts.
        assert!(!is_sensitive_path(r"D:\App\data\desktop\temp\cfg.ini"));
        assert!(is_sensitive_path(r"C:\Users\w\Desktop\private.txt"));
    }

    #[test]
    fn sensitive_read_requires_approval() {
        let l = Ledger::in_memory();
        let r = req(Kind::ReadSensitive, json!({ "path": r"C:\Users\w\.ssh\id_rsa" }));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Refuse(RefuseReason::ApprovalRequired));
    }

    #[test]
    fn one_click_approval_is_not_enough_for_a_two_step_command() {
        let l = Ledger::in_memory();
        let mut r = req(Kind::CmdRun, json!({ "command": "winget install Mozilla.Firefox" }));
        let mut a = good_approval(&r);
        a.tier = 1;
        r.approval = Some(a);
        assert_eq!(
            evaluate(&r, &ctx(&l), ROOT),
            Decision::Refuse(RefuseReason::TierTooLow { needed: 2, approved: 1 })
        );
        // The same command with a two-step (tier 2) approval runs as tier 2.
        let mut r2 = req(Kind::CmdRun, json!({ "command": "winget install Mozilla.Firefox" }));
        r2.approval = Some(good_approval(&r2));
        assert_eq!(evaluate(&r2, &ctx(&l), ROOT), Decision::Allow(2));
    }

    #[test]
    fn forbidden_command_is_refused_even_with_approval() {
        let l = Ledger::in_memory();
        let mut r = req(Kind::CmdRun, json!({ "command": "vssadmin delete shadows /all /quiet" }));
        r.approval = Some(good_approval(&r));
        assert_eq!(
            evaluate(&r, &ctx(&l), ROOT),
            Decision::Refuse(RefuseReason::Forbidden("delete-restore-points".into()))
        );
    }

    #[test]
    fn deleting_a_big_folder_needs_two_step() {
        let l = Ledger::in_memory();
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("many");
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..25 {
            std::fs::write(dir.join(format!("{i}.log")), b"x").unwrap();
        }
        let mut r = req(Kind::FsDelete, json!({ "path": dir.to_string_lossy() }));
        let mut a = good_approval(&r);
        a.tier = 1;
        r.approval = Some(a);
        assert_eq!(
            evaluate(&r, &ctx(&l), ROOT),
            Decision::Refuse(RefuseReason::TierTooLow { needed: 2, approved: 1 })
        );
    }

    #[test]
    fn min_tier_keeps_an_agent_owned_file_at_the_requested_tier() {
        let mut l = Ledger::in_memory();
        let path = r"C:\Users\w\AppData\Local\Temp\agent_made.txt";
        l.record_created(path, "deadbeef");
        let r = req(Kind::FsDelete, json!({ "path": path, "minTier": 2 }));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Refuse(RefuseReason::ApprovalRequired));
    }

    #[test]
    fn agent_data_folder_is_protected() {
        let l = Ledger::in_memory();
        let mut r = req(Kind::FsWrite, json!({ "path": r"C:\ProgramData\Workbarn Fleet Agent\ledger.json" }));
        r.approval = Some(good_approval(&r));
        assert_eq!(evaluate(&r, &ctx(&l), ROOT), Decision::Refuse(RefuseReason::ProtectedPath));
    }
}
