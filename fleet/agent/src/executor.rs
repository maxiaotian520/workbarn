//! Ties the guardrail to real work. For each request the executor:
//!   1. asks `policy::evaluate` whether it is allowed,
//!   2. if an approval token is attached, verifies its Ed25519 signature
//!      against the host key and that its nonce is unused,
//!   3. performs the file action, saving an undo record first,
//!   4. returns an `OpResult` with an undo handle.
//!
//! It performs no repair logic: it only runs the primitives the host composed.
//! Arbitrary command execution (`cmd_run`) and browser tunneling are wired in
//! the connection round; this round delivers the fully reversible file ops.

use crate::backup::BackupStore;
use crate::crypto::verify_approval_sig;
use crate::ledger::Ledger;
use crate::policy::{self, Decision, PolicyCtx};
use crate::protocol::{Kind, OpRequest, OpResult, UndoHandle, UndoLevel};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

pub struct Executor {
    pub device_id: String,
    pub agent_root: String,
    pub host_pubkey_hex: String,
    pub ledger: Ledger,
    pub backup: BackupStore,
    /// Parent directory for throwaway browser profiles.
    pub browser_parent: std::path::PathBuf,
    /// The single active clean-browser session, if any.
    pub browser: Option<crate::browser::BrowserSession>,
    /// Make a system restore point before tier-2 ops (rules.md §6.1). Off in
    /// unit tests, which must not touch the machine's restore points.
    pub restore_points: bool,
    /// Messages for the employee's tray (notices, clean browser). The main
    /// loop drains and broadcasts them (rules.md §13).
    pub tray: Vec<crate::notify::TrayMsg>,
    /// Service mode: the clean browser opens on the employee's desktop through
    /// the tray, because a service cannot show windows.
    pub browser_via_tray: bool,
    /// Whether a tray is connected right now (set by the main loop).
    pub tray_available: bool,
    /// When a tray-opened browser must be closed.
    pub tray_browser_until: Option<u64>,
    /// Throttle for the generic "IT is working" notice.
    pub last_working_notice: u64,
    /// Service mode: notices that must show before the work starts (disk
    /// cleanup) go straight to the tray instead of waiting for the main loop.
    pub tray_hub: Option<crate::notify::TrayHub>,
    /// Facts kept fresh by background threads (account, Tailscale) for `info`.
    pub status: crate::status::SharedStatus,
    /// Where disk_scan / disk_cleanup look (the real C: outside tests).
    pub layout: crate::disk::Layout,
    /// Present in service mode: what self-update needs.
    pub self_update: Option<crate::update::UpdateCtx>,
    /// v0.6 state: remote desktop session, jobs, file staging, user browser.
    pub v06: V06,
}

/// v0.6 state (rules.md §17).
pub struct V06 {
    /// Running as the Windows service: desktop work goes through the
    /// employee's own token in their console session.
    pub in_service: bool,
    /// This program (started again as the `--desk` helper).
    pub exe: std::path::PathBuf,
    pub desk: Option<crate::desk::DeskSession>,
    pub jobs: crate::jobs::Jobs,
    pub staging: crate::files::Staging,
    /// Scratch folder of the agent's own for `user_run` output.
    pub scratch: std::path::PathBuf,
    /// Clean browser started on the employee's desktop (service mode).
    pub user_browser: Option<crate::browser::UserBrowser>,
    /// DevTools port of the clean browser started in this session (debug runs).
    pub browser_port: Option<u16>,
}

impl V06 {
    pub fn under(data_dir: &Path, in_service: bool) -> V06 {
        V06 {
            in_service,
            exe: std::env::current_exe().unwrap_or_default(),
            desk: None,
            jobs: crate::jobs::Jobs::new(data_dir.join("jobs")),
            staging: crate::files::Staging { dir: data_dir.join("staging") },
            scratch: data_dir.join("scratch"),
            user_browser: None,
            browser_port: None,
        }
    }
}

fn param_str<'a>(req: &'a OpRequest, key: &str) -> &'a str {
    req.params.get(key).and_then(|v| v.as_str()).unwrap_or_default()
}

fn param_u64(req: &OpRequest, key: &str) -> Option<u64> {
    req.params.get(key).and_then(|v| v.as_u64())
}

fn param_bool(req: &OpRequest, key: &str) -> bool {
    req.params.get(key).and_then(|v| v.as_bool()).unwrap_or(false)
}

/// Tier-2 ops get a restore point first (rules.md §6.1) — except disk
/// cleanup, which must never create one (§15.1: it would not keep the deleted
/// files and fails or eats space on a nearly full disk).
pub fn needs_restore_point(kind: &Kind, tier: u8) -> bool {
    tier >= 2 && *kind != Kind::DiskCleanup
}

/// The protection-list patterns hit by an op's `path`/`to`, if any.
fn protected_target(req: &OpRequest) -> Option<String> {
    let patterns = crate::protect::patterns_from(&req.params);
    ["path", "to"]
        .iter()
        .filter_map(|k| req.params.get(*k).and_then(|v| v.as_str()))
        .find(|p| crate::protect::is_protected(p, &patterns))
        .map(str::to_string)
}

fn fingerprint(path: &Path) -> std::io::Result<String> {
    let data = fs::read(path)?;
    let mut h = Sha256::new();
    h.update(&data);
    Ok(hex::encode(h.finalize()))
}

/// `user_run` outside the service (debug runs are the signed-in user already).
fn run_local(script: &str, timeout_secs: u64, scratch: &Path, tag: &str) -> Result<String, String> {
    fs::create_dir_all(scratch).map_err(|e| e.to_string())?;
    let out = scratch.join(format!("user-run-{}.log", crate::usersession::sanitize(tag)));
    let proc = crate::usersession::spawn_system(script, &out, None)?;
    let res = match proc.wait_ms((timeout_secs * 1000).min(u32::MAX as u64) as u32) {
        Some(c) => Ok(format!("{}\n[exit {c}]", crate::usersession::read_output(&out).trim_end())),
        None => {
            proc.kill_tree();
            Err("timeout".to_string())
        }
    };
    drop(proc);
    let _ = fs::remove_file(&out);
    res
}

fn refuse(op_id: &str, msg: impl Into<String>) -> OpResult {
    OpResult { op_id: op_id.to_string(), ok: false, error: Some(msg.into()), ..Default::default() }
}

impl Executor {
    /// `now_utc` is used for approval expiry checks; `now_secs` stamps backups.
    pub fn handle(&mut self, req: &OpRequest, now_utc: &str, now_secs: u64) -> OpResult {
        // 1. Policy gate: tier (rules.md §9), paths, sensitivity, ownership,
        //    and an approval for at least the computed tier.
        let decision = {
            let ctx = PolicyCtx { device_id: &self.device_id, now_utc, ledger: &self.ledger };
            policy::evaluate(req, &ctx, &self.agent_root)
        };
        let tier = match decision {
            Decision::Allow(t) => t,
            Decision::Refuse(reason) => return refuse(req.op_id.as_str(), format!("refused: {:?}", reason)),
        };

        // 2. If an approval is attached, its signature must verify and its
        //    nonce must be fresh. (Auto-allowed ops carry no approval.)
        let owned_by_agent = req.approval.is_none();
        if let Some(a) = &req.approval {
            if verify_approval_sig(&self.host_pubkey_hex, a).is_err() {
                return refuse(req.op_id.as_str(), "refused: bad approval signature");
            }
            if self.ledger.is_nonce_spent(&a.nonce) {
                return refuse(req.op_id.as_str(), "refused: nonce reused");
            }
        }

        // Execution-time protection check with the signed list (rules.md
        // §15.3), before any restore point or spent nonce.
        if let Err(e) = self.precheck(req) {
            return OpResult { tier, ..refuse(req.op_id.as_str(), format!("refused: {e}")) };
        }

        // 3. Tier 2: restore point first (only if System Protection is already
        //    on). A failure here stops the op before anything changes, and the
        //    approval stays unspent so the operator can retry.
        let restore_point = if needs_restore_point(&req.kind, tier) && self.restore_points {
            let outcome = crate::restore::checkpoint(&req.op_id);
            if outcome.starts_with("failed") {
                return OpResult {
                    tier,
                    restore_point: Some(outcome.clone()),
                    ..refuse(req.op_id.as_str(), format!("refused: restore point {outcome}; nothing was changed"))
                };
            }
            Some(outcome)
        } else {
            None
        };

        // Tell the employee (security.md §6.1): sensitive reads always, the
        // generic "IT is working" notice at most once a minute. A disk cleanup
        // always gets its own notice (shown by do_disk_cleanup before it
        // deletes, never throttled).
        if tier >= 1 {
            if req.kind == Kind::DiskCleanup || req.kind == Kind::DeskStart {
                // Their own notices (desk_start: after the helper is up).
                self.last_working_notice = now_secs;
            } else if req.kind == Kind::ReadSensitive || (req.kind == Kind::FilePull && param_bool(req, "sensitive")) {
                let what = req.params.get("path").and_then(|v| v.as_str()).unwrap_or("");
                self.tray.push(crate::notify::sensitive_notice(what));
            } else if now_secs.saturating_sub(self.last_working_notice) >= 60 || self.last_working_notice == 0 {
                self.tray.push(crate::notify::working_notice());
                self.last_working_notice = now_secs;
            }
        }

        // 4. Execute. Nonce is spent only once execution is actually attempted,
        //    so a refusal above never burns the operator's approval.
        if let Some(a) = &req.approval {
            let nonce = a.nonce.clone();
            self.ledger.mark_nonce_spent(&nonce);
        }

        let result = match req.kind {
            Kind::FsCreate => self.do_create(req, now_secs),
            Kind::FsWrite => self.do_write(req, now_secs),
            Kind::FsDelete => self.do_delete(req, now_secs),
            Kind::FsMove => self.do_move(req, now_secs),
            Kind::CmdReadonly => self.do_cmd_readonly(req),
            Kind::FsRead => self.do_read(req),
            Kind::Info => self.do_info(),
            Kind::FsList => self.do_list(req),
            Kind::DiskScan => self.do_disk_scan(req),
            Kind::DiskCleanup => self.do_disk_cleanup(req),
            // Search and sensitive reads are acknowledged as no-undo reads.
            Kind::FsSearch | Kind::ReadSensitive => Ok(("".to_string(), None)),
            Kind::CmdRun => self.do_cmd_run(req, now_secs),
            Kind::BrowserOpen => self.do_browser_open(req, now_secs),
            Kind::BrowserClose => self.do_browser_close(),
            Kind::Undo => return refuse(req.op_id.as_str(), "undo arrives via undo(), not handle()"),
            Kind::DeskStart => self.do_desk_start(req, now_secs),
            Kind::DeskStop => self.do_desk_stop(),
            Kind::DeskScreen => self.desk_call(req, "screen", now_secs),
            Kind::DeskInput => self.desk_call(req, "input", now_secs),
            Kind::UserRun => self.do_user_run(req),
            Kind::JobStart => self.do_job_start(req, now_secs),
            Kind::JobStatus => self
                .v06
                .jobs
                .status(param_str(req, "jobId"), param_u64(req, "offset"), param_u64(req, "maxBytes").unwrap_or(65536))
                .map(|v| (v.to_string(), None))
                .map_err(std::io::Error::other),
            Kind::JobCancel => self.v06.jobs.cancel(param_str(req, "jobId")).map(|s| (s, None)).map_err(std::io::Error::other),
            Kind::FilePull => self.do_file_pull(req),
            Kind::FilePush => self.do_file_push(req, now_secs),
            Kind::BrowserDo => self.do_browser_do(req, now_secs),
        };

        match result {
            Ok((output, undo)) => OpResult {
                op_id: req.op_id.clone(),
                ok: true,
                output,
                undo,
                owned_by_agent,
                error: None,
                tier,
                restore_point,
            },
            // messages.md §8.7: a killed command reports exactly `timeout`.
            Err(e) if e.to_string() == "timeout" => OpResult { tier, restore_point, ..refuse(req.op_id.as_str(), "timeout") },
            Err(e) => OpResult { tier, restore_point, ..refuse(req.op_id.as_str(), format!("execution failed: {e}")) },
        }
    }

    /// Checks right before execution: the operator's protection list on file
    /// targets (and inside a folder that would be deleted or moved), and the
    /// listed files of a disk cleanup (one bad file refuses the whole op).
    fn precheck(&self, req: &OpRequest) -> Result<(), String> {
        match req.kind {
            Kind::FsCreate | Kind::FsWrite | Kind::FsDelete | Kind::FsMove | Kind::FsRead => {
                if let Some(p) = protected_target(req) {
                    return Err(format!("{p} is on the protection list"));
                }
                if matches!(req.kind, Kind::FsDelete | Kind::FsMove) {
                    let path = req.params.get("path").and_then(|v| v.as_str()).unwrap_or_default();
                    let patterns = crate::protect::patterns_from(&req.params);
                    if let Some(hit) = crate::disk::protected_inside(Path::new(path), &patterns)? {
                        return Err(format!("{hit} inside it is on the protection list"));
                    }
                }
                Ok(())
            }
            Kind::DiskCleanup => {
                let p = crate::disk::CleanupParams::from_json(&req.params);
                let known = &crate::tiers::table().disk_cleanup.categories;
                if let Some(c) = p.categories.iter().find(|c| !known.contains_key(*c)) {
                    return Err(format!("unknown cleanup category {c}"));
                }
                crate::disk::validate_files(&p.files, &self.layout, &p.patterns).map(|_| ())
            }
            _ => Ok(()),
        }
    }

    /// Show a notice now (service: straight to the tray) rather than after
    /// the op, which is when the main loop drains `tray`.
    fn notify_now(&mut self, msg: crate::notify::TrayMsg) {
        match &self.tray_hub {
            Some(h) => h.broadcast(&msg),
            None => self.tray.push(msg),
        }
    }

    /// messages.md §8.6: verify and install a host-signed new version.
    /// Returns the installed version; the caller replies and restarts.
    pub fn self_update(&mut self, body: &serde_json::Value, device_id: &str) -> Result<String, String> {
        let Some(ctx) = &self.self_update else {
            return Err("self-update is only available when the agent runs as the Windows service".into());
        };
        crate::update::apply(ctx, body, device_id, &self.host_pubkey_hex)
    }

    fn do_info(&mut self) -> std::io::Result<(String, Option<UndoHandle>)> {
        let (os, build) = crate::sysinfo::os_name_build();
        let (mem_total, mem_free) = crate::sysinfo::memory().unwrap_or((0, 0));
        let (account, tailscale) = self.status.lock().map(|s| (s.account.clone(), s.tailscale.clone())).unwrap_or_default();
        let account = if account.is_empty() { std::env::var("USERNAME").unwrap_or_default() } else { account };
        let out = serde_json::json!({
            "hostname": std::env::var("COMPUTERNAME").unwrap_or_default(),
            "os": os,
            "osBuild": build,
            "uptimeSecs": crate::sysinfo::uptime_secs(),
            "memTotalBytes": mem_total,
            "memFreeBytes": mem_free,
            "volumes": crate::sysinfo::volumes(),
            "account": account,
            "tailscale": if tailscale.is_empty() { serde_json::Value::Null } else { serde_json::json!(tailscale) },
            "agentVersion": env!("CARGO_PKG_VERSION"),
        });
        Ok((out.to_string(), None))
    }

    fn do_list(&mut self, req: &OpRequest) -> std::io::Result<(String, Option<UndoHandle>)> {
        let path = req.params.get("path").and_then(|v| v.as_str()).unwrap_or_default();
        let limit = req.params.get("limit").and_then(|v| v.as_u64()).unwrap_or(200).min(1000) as usize;
        let out = crate::disk::list_dir(path, limit).map_err(std::io::Error::other)?;
        Ok((out.to_string(), None))
    }

    fn do_disk_scan(&mut self, req: &OpRequest) -> std::io::Result<(String, Option<UndoHandle>)> {
        let params = crate::disk::ScanParams::from_json(&req.params);
        let volumes = serde_json::to_value(crate::sysinfo::volumes()).unwrap_or_default();
        let out = crate::disk::scan(&self.layout, &params, volumes, crate::disk::SCAN_BUDGET);
        Ok((out.to_string(), None))
    }

    /// Real deletion, no quarantine, no restore point (rules.md §15). The
    /// employee is told first, with an estimate from a quick pre-walk; the
    /// pre-walk counts against the 60 s budget.
    fn do_disk_cleanup(&mut self, req: &OpRequest) -> std::io::Result<(String, Option<UndoHandle>)> {
        use crate::disk;
        let started = std::time::Instant::now();
        let deadline = started + disk::CLEANUP_BUDGET;
        let p = disk::CleanupParams::from_json(&req.params);
        let files = disk::validate_files(&p.files, &self.layout, &p.patterns).map_err(|e| std::io::Error::other(format!("refused: {e}")))?;
        let (estimate, complete) = disk::estimate(&self.layout, &p, &files, disk::ESTIMATE_BUDGET);
        self.notify_now(crate::notify::cleanup_notice(&p.categories, estimate, complete, files.len()));
        let out = disk::cleanup(&self.layout, &p, &files, deadline, started, &disk::hibernate_off);
        Ok((out.to_string(), None))
    }

    /// Undo a prior op. File ops restore from backup/quarantine; a `cmd.run`
    /// entry runs its stored undo command.
    pub fn undo(&mut self, op_id: &str) -> OpResult {
        use crate::backup::EntryKind;
        let manifest = match self.backup.load_manifest(op_id) {
            Ok(m) => m,
            Err(e) => return refuse(op_id, format!("undo failed: no record ({e})")),
        };

        if manifest.kind == EntryKind::Command {
            let Some(cmd) = manifest.undo_command.filter(|c| !c.is_empty()) else {
                return refuse(op_id, "this change was marked not undoable");
            };
            return match crate::commands::run_command(&cmd) {
                Ok(out) => {
                    let _ = self.backup.drop_entry(op_id);
                    OpResult {
                        op_id: op_id.to_string(),
                        ok: true,
                        output: format!("undo command ran: {out}"),
                        undo: None,
                        owned_by_agent: false,
                        error: None,
                        ..Default::default()
                    }
                }
                Err(e) => refuse(op_id, format!("undo command failed: {e}")),
            };
        }

        match self.backup.restore(op_id) {
            Ok(restored_path) => {
                self.ledger.forget(&restored_path);
                let _ = self.backup.drop_entry(op_id);
                OpResult {
                    op_id: op_id.to_string(),
                    ok: true,
                    output: format!("restored {restored_path}"),
                    undo: None,
                    owned_by_agent: false,
                    error: None,
                    ..Default::default()
                }
            }
            Err(e) => refuse(op_id, format!("undo failed: {e}")),
        }
    }

    fn do_create(&mut self, req: &OpRequest, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        let path = req.params.get("path").and_then(|v| v.as_str()).unwrap_or_default();
        let p = Path::new(path);
        if p.exists() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "path exists; this is a modify, not a create",
            ));
        }
        let content = req.params.get("content").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(p, content)?;
        let fp = fingerprint(p)?;
        self.ledger.record_created(path, &fp);
        self.backup.record_creation(&req.op_id, p, now_secs)?;
        Ok(("created".into(), Some(UndoHandle { undo_id: req.op_id.clone(), level: UndoLevel::Full })))
    }

    fn do_write(&mut self, req: &OpRequest, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        let path = req.params.get("path").and_then(|v| v.as_str()).unwrap_or_default();
        let p = Path::new(path);
        let content = req.params.get("content").and_then(|v| v.as_str()).unwrap_or("");
        self.backup.backup_before_write(&req.op_id, p, now_secs)?;
        fs::write(p, content)?;
        let fp = fingerprint(p)?;
        self.ledger.record_created(path, &fp); // now agent-owned at this content
        Ok(("written".into(), Some(UndoHandle { undo_id: req.op_id.clone(), level: UndoLevel::Full })))
    }

    fn do_delete(&mut self, req: &OpRequest, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        let path = req.params.get("path").and_then(|v| v.as_str()).unwrap_or_default();
        let p = Path::new(path);
        self.backup.quarantine(&req.op_id, p, now_secs)?;
        self.ledger.forget(path);
        Ok(("deleted (quarantined)".into(), Some(UndoHandle { undo_id: req.op_id.clone(), level: UndoLevel::Full })))
    }

    fn do_cmd_run(&mut self, req: &OpRequest, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        let command = req.params.get("command").and_then(|v| v.as_str()).unwrap_or_default();
        let backup_command = req.params.get("backupCommand").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let undo_command = req.params.get("undoCommand").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let undo_level = match req.params.get("undoLevel").and_then(|v| v.as_str()) {
            Some("full") => UndoLevel::Full,
            Some("partial") => UndoLevel::Partial,
            _ => UndoLevel::None,
        };

        // Give the op a backup dir and expose it to the AI's commands as %BACKUP%
        // so a backup command can, e.g., `reg export ... %BACKUP%\x.reg`.
        let dir = self.backup.command_entry_dir(&req.op_id)?;
        let backup_token = dir.to_string_lossy().into_owned();
        let subst = |c: &str| c.replace("%BACKUP%", &backup_token);

        if let Some(bc) = backup_command {
            crate::commands::run_command(&subst(bc)).map_err(std::io::Error::other)?;
        }

        let out = crate::commands::run_command(&subst(command)).map_err(std::io::Error::other)?;

        self.backup.record_command(&req.op_id, undo_command.map(|c| subst(c)), now_secs)?;
        Ok((out, Some(UndoHandle { undo_id: req.op_id.clone(), level: undo_level })))
    }

    fn do_browser_open(&mut self, req: &OpRequest, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        use crate::browser::{BrowserSession, DEFAULT_MAX_SECS};
        let port = req.params.get("debugPort").and_then(|v| v.as_u64()).unwrap_or(9333) as u16;
        if self.browser_via_tray {
            // v0.6: the service starts Edge on the employee's desktop as them
            // (no tray needed), so it can also reach the DevTools port.
            if let Some(old) = self.v06.user_browser.take() {
                old.close();
            }
            let script = crate::browser::user_launch_script(&req.op_id, port);
            let out = crate::usersession::run_as_user(&script, 60, false, &self.v06.scratch, &req.op_id).map_err(std::io::Error::other)?;
            let (pid, profile) = crate::browser::parse_user_launch(&out).map_err(std::io::Error::other)?;
            self.v06.user_browser = Some(crate::browser::UserBrowser { pid, profile, port, until: now_secs + DEFAULT_MAX_SECS });
            self.notify_now(crate::notify::browser_notice());
            return Ok((format!("clean browser opened on the employee desktop (DevTools 127.0.0.1:{port}); drive it with browser_do"), None));
        }
        // Close any previous session first (only one at a time).
        if let Some(mut old) = self.browser.take() {
            let _ = old.close();
        }
        let mut session = BrowserSession::prepare(&self.browser_parent, &req.op_id, now_secs, DEFAULT_MAX_SECS)?;
        session.launch(port)?;
        self.browser = Some(session);
        self.v06.browser_port = Some(port);
        // No undo: closing the throwaway browser is BrowserClose, not an undo.
        Ok((format!("clean browser opened on 127.0.0.1:{port}"), None))
    }

    fn do_browser_close(&mut self) -> std::io::Result<(String, Option<UndoHandle>)> {
        if self.browser_via_tray {
            // An older tray may still hold a browser it opened.
            self.tray.push(crate::notify::TrayMsg::BrowserClose);
            self.tray_browser_until = None;
            return Ok(match self.v06.user_browser.take() {
                Some(b) => {
                    b.close();
                    ("clean browser closed".into(), None)
                }
                None => ("no active browser".into(), None),
            });
        }
        self.v06.browser_port = None;
        if let Some(mut s) = self.browser.take() {
            s.close()?;
            Ok(("clean browser closed".into(), None))
        } else {
            Ok(("no active browser".into(), None))
        }
    }

    /// Close an expired browser session if present. Called from the connection
    /// loop each tick so the 30-minute cap is enforced even with no new ops.
    /// Also ends an expired (or dead) remote desktop session.
    pub fn expire_browser(&mut self, now_secs: u64) {
        if self.tray_browser_until.is_some_and(|until| now_secs >= until) {
            self.tray.push(crate::notify::TrayMsg::BrowserClose);
            self.tray_browser_until = None;
        }
        if let Some(s) = &self.browser {
            if s.is_expired(now_secs) {
                if let Some(mut s) = self.browser.take() {
                    let _ = s.close();
                }
                self.v06.browser_port = None;
            }
        }
        if self.v06.user_browser.as_ref().is_some_and(|b| b.is_expired(now_secs)) {
            if let Some(b) = self.v06.user_browser.take() {
                b.close();
            }
        }
        if self.v06.desk.as_ref().is_some_and(|d| d.is_expired(now_secs) || !d.alive()) {
            if let Some(d) = self.v06.desk.take() {
                d.stop();
            }
        }
    }

    /// Unix time a live remote desktop session / clean browser ends (for the
    /// heartbeat), 0 when none.
    pub fn desk_until(&self) -> u64 {
        self.v06.desk.as_ref().map(|d| d.until).unwrap_or(0)
    }

    pub fn browser_until(&self) -> u64 {
        self.v06
            .user_browser
            .as_ref()
            .map(|b| b.until)
            .or(self.browser.as_ref().map(|b| b.opened_secs + b.max_secs))
            .or(self.tray_browser_until)
            .unwrap_or(0)
    }

    // --- v0.6 (rules.md §17) -------------------------------------------------

    fn do_desk_start(&mut self, req: &OpRequest, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        let max = crate::tiers::table().v06.desk_max_minutes;
        let minutes = param_u64(req, "minutes").unwrap_or(max).clamp(1, max);
        if self.v06.in_service && !crate::usersession::console_user_available() {
            return Err(std::io::Error::other("no-console-user: nobody is signed in at this PC's screen"));
        }
        if let Some(old) = self.v06.desk.take() {
            old.stop();
        }
        let until = now_secs + minutes * 60;
        let session = crate::desk::DeskSession::start(&self.v06.exe, until, self.v06.in_service).map_err(std::io::Error::other)?;
        self.v06.desk = Some(session);
        self.notify_now(crate::notify::desk_notice(minutes));
        let user = self.status.lock().map(|s| s.account.clone()).unwrap_or_default();
        Ok((serde_json::json!({ "until": until, "minutes": minutes, "user": user }).to_string(), None))
    }

    fn do_desk_stop(&mut self) -> std::io::Result<(String, Option<UndoHandle>)> {
        Ok(match self.v06.desk.take() {
            Some(d) => {
                d.stop();
                ("stopped".into(), None)
            }
            None => ("no session".into(), None),
        })
    }

    /// `desk_screen` / `desk_input`: only inside a live, approved session.
    fn desk_call(&mut self, req: &OpRequest, cmd: &str, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        let live = self.v06.desk.as_ref().is_some_and(|d| !d.is_expired(now_secs));
        let Some(desk) = self.v06.desk.as_mut().filter(|_| live) else {
            return Err(std::io::Error::other("no-desk-session: start one with desk_start (needs the operator's approval)"));
        };
        if cmd == "input" {
            crate::desk::validate_actions(req.params.get("actions").unwrap_or(&serde_json::Value::Null)).map_err(std::io::Error::other)?;
        }
        let mut body = req.params.clone();
        if !body.is_object() {
            body = serde_json::json!({});
        }
        body["cmd"] = serde_json::json!(cmd);
        let timeout = std::time::Duration::from_secs(if cmd == "input" { 300 } else { 30 });
        match desk.call(&body, timeout) {
            Ok(mut v) => {
                if let Some(o) = v.as_object_mut() {
                    o.remove("ok");
                }
                Ok((v.to_string(), None))
            }
            Err(e) => {
                if !desk.alive() {
                    if let Some(d) = self.v06.desk.take() {
                        d.stop();
                    }
                }
                Err(std::io::Error::other(e))
            }
        }
    }

    fn do_user_run(&mut self, req: &OpRequest) -> std::io::Result<(String, Option<UndoHandle>)> {
        let command = param_str(req, "command");
        if command.trim().is_empty() {
            return Err(std::io::Error::other("user_run needs a command"));
        }
        let max = crate::tiers::table().v06.user_run_max_secs;
        let timeout = param_u64(req, "timeoutSecs").unwrap_or(120).clamp(1, max);
        let out = if self.v06.in_service {
            crate::usersession::run_as_user(command, timeout, param_bool(req, "visible"), &self.v06.scratch, &req.op_id)
        } else {
            // Debug runs already are the signed-in user.
            run_local(command, timeout, &self.v06.scratch, &req.op_id)
        };
        out.map(|s| (s, None)).map_err(std::io::Error::other)
    }

    fn do_job_start(&mut self, req: &OpRequest, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        let command = param_str(req, "command");
        if command.trim().is_empty() {
            return Err(std::io::Error::other("job_start needs a command"));
        }
        let max = crate::tiers::table().v06.job_max_minutes;
        let mins = param_u64(req, "timeoutMins").unwrap_or(60).clamp(1, max);
        let as_user = param_bool(req, "asUser") && self.v06.in_service;
        let cwd = req.params.get("cwd").and_then(|v| v.as_str());
        let id = self.v06.jobs.start(&req.op_id, command, as_user, mins, cwd, now_secs).map_err(std::io::Error::other)?;
        Ok((serde_json::json!({ "jobId": id, "timeoutMins": mins }).to_string(), None))
    }

    fn do_file_pull(&mut self, req: &OpRequest) -> std::io::Result<(String, Option<UndoHandle>)> {
        let max = crate::tiers::table().v06.pull_max_bytes;
        let v = crate::files::pull(param_str(req, "path"), param_u64(req, "offset").unwrap_or(0), param_u64(req, "length").unwrap_or(max), max)
            .map_err(std::io::Error::other)?;
        Ok((v.to_string(), None))
    }

    fn do_file_push(&mut self, req: &OpRequest, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        let path = param_str(req, "path");
        let size = param_u64(req, "size").unwrap_or(u64::MAX);
        if size > crate::tiers::table().v06.push_max_bytes {
            return Err(std::io::Error::other("file larger than the 1 GiB limit"));
        }
        let staged = self
            .v06
            .staging
            .take_verified(param_str(req, "transferId"), size, param_str(req, "sha256"))
            .map_err(std::io::Error::other)?;
        let target = Path::new(path);
        if target.is_dir() {
            return Err(std::io::Error::other(format!("{path} is a folder; give the full file path")));
        }
        let existed = target.exists();
        if existed {
            if !param_bool(req, "overwrite") && !self.ledger.is_agent_owned_unchanged(path) {
                return Err(std::io::Error::other(format!("{path} already exists; ask again with overwrite: true")));
            }
            self.backup.backup_before_write(&req.op_id, target, now_secs)?;
        }
        let written = crate::files::place(&staged, target).map_err(std::io::Error::other)?;
        let fp = fingerprint(target)?;
        self.ledger.record_created(path, &fp);
        if !existed {
            self.backup.record_creation(&req.op_id, target, now_secs)?;
        }
        Ok((serde_json::json!({ "written": written, "path": path, "replaced": existed }).to_string(), Some(UndoHandle { undo_id: req.op_id.clone(), level: UndoLevel::Full })))
    }

    fn do_browser_do(&mut self, req: &OpRequest, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        let port = match &self.v06.user_browser {
            Some(b) if !b.is_expired(now_secs) => Some(b.port),
            _ => self.v06.browser_port.filter(|_| self.browser.is_some()),
        };
        let Some(port) = port else {
            return Err(std::io::Error::other("no-browser: open the clean browser first with browser_open"));
        };
        crate::cdp::run(port, &req.params).map(|v| (v.to_string(), None)).map_err(std::io::Error::other)
    }

    fn do_cmd_readonly(&mut self, req: &OpRequest) -> std::io::Result<(String, Option<UndoHandle>)> {
        let command = req.params.get("command").and_then(|v| v.as_str()).unwrap_or_default();
        match crate::commands::run_readonly(command) {
            Ok(out) => Ok((out, None)),
            Err(e) => Err(std::io::Error::other(e)),
        }
    }

    fn do_read(&mut self, req: &OpRequest) -> std::io::Result<(String, Option<UndoHandle>)> {
        // Sensitive paths are already blocked for FsRead by the policy gate.
        let path = req.params.get("path").and_then(|v| v.as_str()).unwrap_or_default();
        let content = fs::read_to_string(Path::new(path))?;
        Ok((content, None))
    }

    fn do_move(&mut self, req: &OpRequest, now_secs: u64) -> std::io::Result<(String, Option<UndoHandle>)> {
        let from = req.params.get("path").and_then(|v| v.as_str()).unwrap_or_default();
        let to = req.params.get("to").and_then(|v| v.as_str()).unwrap_or_default();
        let (pf, pt) = (Path::new(from), Path::new(to));
        if let Some(parent) = pt.parent() {
            fs::create_dir_all(parent)?;
        }
        if fs::rename(pf, pt).is_err() {
            fs::copy(pf, pt)?;
            fs::remove_file(pf)?;
        }
        self.backup.record_move(&req.op_id, pf, pt, now_secs)?;
        self.ledger.forget(from);
        Ok(("moved".into(), Some(UndoHandle { undo_id: req.op_id.clone(), level: UndoLevel::Full })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::signing_payload;
    use crate::protocol::{op_hash, Approval};
    use ed25519_dalek::{Signer, SigningKey};
    use serde_json::json;

    struct Fix {
        exec: Executor,
        sk: SigningKey,
        tmp: tempfile::TempDir,
    }

    fn setup() -> Fix {
        let tmp = tempfile::tempdir().unwrap();
        let sk = SigningKey::from_bytes(&[5u8; 32]);
        let pk_hex = hex::encode(sk.verifying_key().to_bytes());
        let backup = BackupStore::new(tmp.path().join("backups")).unwrap();
        let exec = Executor {
            device_id: "dev_1".into(),
            agent_root: tmp.path().join("agent_self").to_string_lossy().into_owned(),
            host_pubkey_hex: pk_hex,
            ledger: Ledger::in_memory(),
            backup,
            browser_parent: tmp.path().join("browsers"),
            browser: None,
            restore_points: false,
            tray: Vec::new(),
            browser_via_tray: false,
            tray_available: false,
            tray_browser_until: None,
            last_working_notice: 0,
            tray_hub: None,
            status: crate::status::new_shared(),
            layout: crate::disk::Layout::under(&tmp.path().join("machine")),
            self_update: None,
            v06: crate::executor::V06::under(tmp.path(), false),
        };
        Fix { exec, sk, tmp }
    }

    fn signed_req(sk: &SigningKey, kind: Kind, params: serde_json::Value) -> OpRequest {
        let mut req = OpRequest {
            op_id: format!("op_{:?}", kind),
            kind: kind.clone(),
            params: params.clone(),
            reason: "test".into(),
            approval: None,
        };
        let mut a = Approval {
            op_id: req.op_id.clone(),
            device_id: "dev_1".into(),
            op_hash: op_hash(&kind, &params),
            issued_at: "2026-10-20T09:59:00Z".into(),
            expires_at: "2026-10-20T10:04:00Z".into(),
            nonce: format!("nonce_{:?}", kind),
            tier: 2,
            sig: String::new(),
        };
        a.sig = hex::encode(sk.sign(signing_payload(&a).as_bytes()).to_bytes());
        req.approval = Some(a);
        req
    }

    const NOW: &str = "2026-10-20T10:00:00Z";

    #[test]
    fn create_write_delete_then_undo_roundtrip() {
        let mut fx = setup();
        let f = fx.tmp.path().join("work").join("note.txt");
        let fs_path = f.to_string_lossy().into_owned();

        // Create (auto-allowed, no approval).
        let create = OpRequest {
            op_id: "op_create".into(),
            kind: Kind::FsCreate,
            params: json!({ "path": fs_path, "content": "v1" }),
            reason: "r".into(),
            approval: None,
        };
        let r = fx.exec.handle(&create, NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        assert!(r.owned_by_agent);
        assert_eq!(fs::read_to_string(&f).unwrap(), "v1");

        // Overwrite with approval, then undo restores v1.
        let write = signed_req(&fx.sk, Kind::FsWrite, json!({ "path": fs_path, "content": "v2" }));
        let r = fx.exec.handle(&write, NOW, 200);
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(fs::read_to_string(&f).unwrap(), "v2");
        let undo = fx.exec.undo(&write.op_id);
        assert!(undo.ok, "{:?}", undo.error);
        assert_eq!(fs::read_to_string(&f).unwrap(), "v1");

        // Delete with approval, then undo brings the file back.
        let del = signed_req(&fx.sk, Kind::FsDelete, json!({ "path": fs_path }));
        let r = fx.exec.handle(&del, NOW, 300);
        assert!(r.ok, "{:?}", r.error);
        assert!(!f.exists());
        let undo = fx.exec.undo(&del.op_id);
        assert!(undo.ok, "{:?}", undo.error);
        assert!(f.exists());
    }

    #[test]
    fn delete_without_approval_is_refused_and_file_survives() {
        let mut fx = setup();
        let f = fx.tmp.path().join("keep.txt");
        fs::write(&f, b"important").unwrap();
        let del = OpRequest {
            op_id: "op_del".into(),
            kind: Kind::FsDelete,
            params: json!({ "path": f.to_string_lossy() }),
            reason: "r".into(),
            approval: None,
        };
        let r = fx.exec.handle(&del, NOW, 100);
        assert!(!r.ok);
        assert!(f.exists(), "file must survive a refused delete");
    }

    #[test]
    fn forged_signature_is_refused() {
        let mut fx = setup();
        let f = fx.tmp.path().join("x.txt");
        fs::write(&f, b"orig").unwrap();
        let mut del = signed_req(&fx.sk, Kind::FsDelete, json!({ "path": f.to_string_lossy() }));
        // Corrupt the signature.
        if let Some(a) = del.approval.as_mut() {
            a.sig = "aa".repeat(64);
        }
        let r = fx.exec.handle(&del, NOW, 100);
        assert!(!r.ok);
        assert!(f.exists());
    }

    #[test]
    fn same_approval_cannot_be_replayed() {
        let mut fx = setup();
        let f = fx.tmp.path().join("y.txt");
        fs::write(&f, b"orig").unwrap();
        let del = signed_req(&fx.sk, Kind::FsDelete, json!({ "path": f.to_string_lossy() }));
        let r1 = fx.exec.handle(&del, NOW, 100);
        assert!(r1.ok, "{:?}", r1.error);
        // Recreate the file and replay the exact same approved request.
        fs::write(&f, b"orig-again").unwrap();
        let r2 = fx.exec.handle(&del, NOW, 101);
        assert!(!r2.ok, "replayed approval must be refused");
        assert!(f.exists());
    }

    #[test]
    fn read_returns_file_content() {
        let mut fx = setup();
        let f = fx.tmp.path().join("cfg.ini");
        fs::write(&f, b"key=value").unwrap();
        let read = OpRequest {
            op_id: "op_read".into(),
            kind: Kind::FsRead,
            params: json!({ "path": f.to_string_lossy() }),
            reason: "r".into(),
            approval: None,
        };
        let r = fx.exec.handle(&read, NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.output, "key=value");
    }

    #[cfg(windows)]
    #[test]
    fn cmd_readonly_runs_whoami() {
        let mut fx = setup();
        let req = OpRequest {
            op_id: "op_who".into(),
            kind: Kind::CmdReadonly,
            params: json!({ "command": "whoami" }),
            reason: "r".into(),
            approval: None,
        };
        let r = fx.exec.handle(&req, NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        assert!(!r.output.trim().is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn cmd_run_executes_and_undo_reverses() {
        let mut fx = setup();
        let marker = fx.tmp.path().join("made_by_cmd.txt");
        let mp = marker.to_string_lossy().replace('\'', "''");
        let req = signed_req(
            &fx.sk,
            Kind::CmdRun,
            json!({
                "command": format!("Set-Content -Path '{mp}' -Value ok"),
                "undoCommand": format!("Remove-Item -Path '{mp}' -Force"),
                "undoLevel": "full",
            }),
        );
        let r = fx.exec.handle(&req, NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        assert!(marker.exists(), "command should have created the file");

        let u = fx.exec.undo(&req.op_id);
        assert!(u.ok, "{:?}", u.error);
        assert!(!marker.exists(), "undo command should have removed the file");
    }

    #[test]
    fn approved_changes_notify_the_employee_but_at_most_once_a_minute() {
        let mut fx = setup();
        let f1 = fx.tmp.path().join("n1.txt");
        let f2 = fx.tmp.path().join("n2.txt");
        fs::write(&f1, b"a").unwrap();
        fs::write(&f2, b"b").unwrap();
        let mut d1 = signed_req(&fx.sk, Kind::FsDelete, json!({ "path": f1.to_string_lossy() }));
        d1.op_id = "op_n1".into();
        if let Some(a) = d1.approval.as_mut() {
            a.op_id = "op_n1".into();
            a.nonce = "nonce_n1".into();
            a.sig = hex::encode(fx.sk.sign(signing_payload(a).as_bytes()).to_bytes());
        }
        assert!(fx.exec.handle(&d1, NOW, 1000).ok);
        assert_eq!(fx.exec.tray.len(), 1, "first change shows the working notice");
        let d2 = signed_req(&fx.sk, Kind::FsDelete, json!({ "path": f2.to_string_lossy() }));
        assert!(fx.exec.handle(&d2, NOW, 1010).ok);
        assert_eq!(fx.exec.tray.len(), 1, "a second change within a minute stays quiet");
        // Viewing never notifies.
        let read = OpRequest { op_id: "op_r".into(), kind: Kind::FsList, params: json!({}), reason: "r".into(), approval: None };
        fx.exec.handle(&read, NOW, 2000);
        assert_eq!(fx.exec.tray.len(), 1);
    }

    #[test]
    fn service_mode_opens_the_clean_browser_as_the_employee_and_closes_it_on_time() {
        use crate::notify::TrayMsg;
        let mut fx = setup();
        fx.exec.browser_via_tray = true;
        let open = signed_req(&fx.sk, Kind::BrowserOpen, json!({ "debugPort": 9444 }));
        // Not SYSTEM here (a test run), so there is no employee token to use:
        // refused with a clear error, nothing marked open.
        let r = fx.exec.handle(&open, NOW, 100);
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("signed-in user"));
        assert!(fx.exec.v06.user_browser.is_none());
        assert_eq!(fx.exec.browser_until(), 0);
        // A browser the service had opened is closed and forgotten on time.
        let profile = fx.tmp.path().join("ub");
        std::fs::create_dir_all(&profile).unwrap();
        fx.exec.v06.user_browser = Some(crate::browser::UserBrowser { pid: u32::MAX - 7, profile: profile.clone(), port: 9444, until: 200 });
        assert_eq!(fx.exec.browser_until(), 200);
        fx.exec.expire_browser(199);
        assert!(fx.exec.v06.user_browser.is_some());
        fx.exec.expire_browser(200);
        assert!(fx.exec.v06.user_browser.is_none());
        assert!(!profile.exists(), "the throwaway profile is deleted");
        // browser_close also tells an older tray to close what it opened.
        let close = plain_req("op_c", Kind::BrowserClose, json!({}));
        let r = fx.exec.handle(&close, NOW, 300);
        assert!(r.ok);
        assert_eq!(r.output, "no active browser");
        assert!(fx.exec.tray.contains(&TrayMsg::BrowserClose));
    }

    #[test]
    fn desk_actions_need_an_approved_live_session() {
        let mut fx = setup();
        for kind in [Kind::DeskScreen, Kind::DeskInput] {
            let r = fx.exec.handle(&plain_req("op_d", kind, json!({ "actions": [{ "type": "key", "keys": "enter" }] })), NOW, 100);
            assert!(!r.ok);
            assert!(r.error.unwrap().contains("no-desk-session"));
        }
        // Starting one is tier 1: refused without the operator's approval.
        let r = fx.exec.handle(&plain_req("op_s", Kind::DeskStart, json!({ "minutes": 5 })), NOW, 100);
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("ApprovalRequired"));
        let r = fx.exec.handle(&plain_req("op_x", Kind::DeskStop, json!({})), NOW, 100);
        assert_eq!(r.output, "no session");
    }

    #[test]
    fn user_commands_and_jobs_need_approval_and_status_is_free() {
        let mut fx = setup();
        for (kind, params) in [
            (Kind::UserRun, json!({ "command": "git status" })),
            (Kind::JobStart, json!({ "command": "npm run build" })),
            (Kind::JobStart, json!({ "command": "npm run build", "asUser": true })),
        ] {
            let r = fx.exec.handle(&plain_req("op_u", kind, params), NOW, 100);
            assert!(!r.ok);
            assert!(r.error.unwrap().contains("ApprovalRequired"));
        }
        let r = fx.exec.handle(&plain_req("op_j", Kind::JobStatus, json!({ "jobId": "nope" })), NOW, 100);
        assert!(r.error.unwrap().contains("unknown job"));
        // With the operator's approval a user command runs (as this user here).
        let run = signed_req(&fx.sk, Kind::UserRun, json!({ "command": "Write-Output 'hi from user'" }));
        let r = fx.exec.handle(&run, NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        assert!(r.output.contains("hi from user") && r.output.contains("[exit 0]"), "{}", r.output);
    }

    #[test]
    fn file_push_places_a_verified_upload_and_can_be_undone() {
        use base64::Engine;
        let mut fx = setup();
        let target = fx.tmp.path().join("pushed").join("tool.txt");
        let data = b"new tool";
        fx.exec
            .v06
            .staging
            .chunk(&json!({ "transferId": "t9", "offset": 0, "data": base64::engine::general_purpose::STANDARD.encode(data) }), 1 << 20)
            .unwrap();
        let sha = hex::encode(Sha256::digest(data));
        let push = plain_req("op_p", Kind::FilePush, json!({ "path": target.to_string_lossy(), "sha256": sha, "size": 8, "transferId": "t9" }));
        let r = fx.exec.handle(&push, NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(std::fs::read(&target).unwrap(), data);
        // The agent created it, so it is the agent's own (tier 0 to change).
        assert!(fx.exec.ledger.is_agent_owned_unchanged(&target.to_string_lossy()));
        assert!(fx.exec.undo("op_p").ok);
        assert!(!target.exists());
        // Pushing over an employee's file without approval is refused.
        let theirs = fx.tmp.path().join("theirs.ini");
        std::fs::write(&theirs, b"x=1").unwrap();
        fx.exec.v06.staging.chunk(&json!({ "transferId": "t10", "offset": 0, "data": base64::engine::general_purpose::STANDARD.encode(data) }), 1 << 20).unwrap();
        let over = plain_req("op_o", Kind::FilePush, json!({ "path": theirs.to_string_lossy(), "sha256": sha, "size": 8, "transferId": "t10" }));
        let r = fx.exec.handle(&over, NOW, 100);
        assert!(!r.ok);
        assert_eq!(std::fs::read(&theirs).unwrap(), b"x=1");
    }

    #[test]
    fn file_pull_reads_chunks_but_not_sensitive_or_agent_files() {
        let mut fx = setup();
        let f = fx.tmp.path().join("app.log");
        std::fs::write(&f, b"log line").unwrap();
        let r = fx.exec.handle(&plain_req("op_l", Kind::FilePull, json!({ "path": f.to_string_lossy() })), NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        let v: serde_json::Value = serde_json::from_str(&r.output).unwrap();
        assert_eq!(v["size"], 8);
        assert_eq!(v["eof"], true);
        let r = fx.exec.handle(&plain_req("op_k", Kind::FilePull, json!({ "path": r"C:\Users\w\.ssh\id_rsa" })), NOW, 100);
        assert!(r.error.unwrap().contains("SensitiveBlocked"));
        let r = fx.exec.handle(&plain_req("op_k2", Kind::FilePull, json!({ "path": r"C:\ProgramData\Workbarn Fleet Agent\device-secret.txt" })), NOW, 100);
        assert!(r.error.unwrap().contains("ProtectedPath"));
    }

    /// Live, as SYSTEM only (a one-off scheduled task runs it):
    /// `FLEET_AGENT_EXE=<fleet-agent.exe> <test exe> --ignored live_system --test-threads=1`.
    /// Exercises the service-mode paths that act as the signed-in employee.
    #[test]
    #[ignore]
    fn live_system_service_mode_acts_as_the_employee() {
        let mut fx = setup();
        fx.exec.browser_via_tray = true;
        fx.exec.v06.in_service = true;
        fx.exec.v06.exe = std::env::var("FLEET_AGENT_EXE").expect("set FLEET_AGENT_EXE").into();
        assert!(crate::usersession::console_user_available(), "someone is signed in at the console");
        let counter = std::cell::Cell::new(0);
        let signed = |sk: &SigningKey, kind: Kind, params: serde_json::Value| {
            counter.set(counter.get() + 1);
            let n = counter.get();
            let mut r = signed_req(sk, kind, params);
            r.op_id = format!("op_live_{n}");
            if let Some(a) = r.approval.as_mut() {
                a.op_id = r.op_id.clone();
                a.nonce = format!("nonce_live_{n}");
                a.tier = 2;
                a.sig = hex::encode(sk.sign(signing_payload(a).as_bytes()).to_bytes());
            }
            r
        };
        // 1. user_run runs as the employee, not SYSTEM.
        let r = fx.exec.handle(&signed(&fx.sk, Kind::UserRun, json!({ "command": "whoami" })), NOW, 100);
        assert!(r.ok, "user_run: {:?}", r.error);
        assert!(!r.output.to_lowercase().contains("nt authority\\system"), "{}", r.output);
        println!("LIVE user_run -> {}", r.output.lines().next().unwrap_or(""));
        // 2. Remote desktop session: helper on the employee's desktop.
        let now = crate::clock::now_unix_secs();
        let r = fx.exec.handle(&signed(&fx.sk, Kind::DeskStart, json!({ "minutes": 2 })), NOW, now);
        assert!(r.ok, "desk_start: {:?}", r.error);
        let r = fx.exec.handle(&plain_req("op_ls", Kind::DeskScreen, json!({ "maxWidth": 800 })), NOW, now + 1);
        assert!(r.ok, "desk_screen: {:?}", r.error);
        let v: serde_json::Value = serde_json::from_str(&r.output).unwrap();
        assert_eq!(v["format"], "jpeg");
        assert!(v.get("note").is_none(), "screen should not be black: {:?}", v.get("note"));
        println!("LIVE desk_screen -> {}x{} of {}x{}", v["width"], v["height"], v["screenWidth"], v["screenHeight"]);
        let r = fx.exec.handle(&plain_req("op_li", Kind::DeskInput, json!({ "actions": [{ "type": "wait", "ms": 10 }] })), NOW, now + 2);
        assert!(r.ok, "desk_input: {:?}", r.error);
        assert_eq!(fx.exec.handle(&plain_req("op_lx", Kind::DeskStop, json!({})), NOW, now + 3).output, "stopped");
        // 3. Clean browser as the employee, driven over DevTools.
        let r = fx.exec.handle(&signed(&fx.sk, Kind::BrowserOpen, json!({ "debugPort": 9339 })), NOW, now);
        assert!(r.ok, "browser_open: {:?}", r.error);
        std::thread::sleep(std::time::Duration::from_secs(3));
        let r = fx.exec.handle(&plain_req("op_lb", Kind::BrowserDo, json!({ "action": "eval", "js": "6 * 7" })), NOW, now + 4);
        assert!(r.ok, "browser_do: {:?}", r.error);
        assert!(r.output.contains("42"), "{}", r.output);
        let profile = fx.exec.v06.user_browser.as_ref().unwrap().profile.clone();
        assert!(fx.exec.handle(&plain_req("op_lc", Kind::BrowserClose, json!({})), NOW, now + 5).ok);
        assert!(!profile.exists(), "throwaway profile deleted");
        println!("LIVE browser_do -> {}", r.output);
        // 4. A background job as the employee.
        let r = fx.exec.handle(&signed(&fx.sk, Kind::JobStart, json!({ "command": "whoami; Start-Sleep -Milliseconds 500", "asUser": true })), NOW, now);
        assert!(r.ok, "job_start: {:?}", r.error);
        let id = serde_json::from_str::<serde_json::Value>(&r.output).unwrap()["jobId"].as_str().unwrap().to_string();
        let mut last = serde_json::Value::Null;
        for _ in 0..60 {
            let s = fx.exec.handle(&plain_req("op_lj", Kind::JobStatus, json!({ "jobId": id, "offset": 0 })), NOW, now);
            last = serde_json::from_str(&s.output).unwrap();
            if last["state"] != "running" {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        assert_eq!(last["state"], "exited", "{last}");
        assert!(!last["data"].as_str().unwrap().to_lowercase().contains("nt authority\\system"));
        println!("LIVE job -> {}", last["data"].as_str().unwrap().trim());
    }

    #[test]
    fn browser_do_needs_an_open_clean_browser() {
        let mut fx = setup();
        let r = fx.exec.handle(&plain_req("op_b", Kind::BrowserDo, json!({ "action": "read" })), NOW, 100);
        assert!(r.error.unwrap().contains("no-browser"));
    }
    fn plain_req(op_id: &str, kind: Kind, params: serde_json::Value) -> OpRequest {
        OpRequest { op_id: op_id.into(), kind, params, reason: "r".into(), approval: None }
    }

    #[test]
    fn info_reports_this_pc_and_the_agent_version() {
        let mut fx = setup();
        let r = fx.exec.handle(&plain_req("op_info", Kind::Info, json!({})), NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        let v: serde_json::Value = serde_json::from_str(&r.output).unwrap();
        assert_eq!(v["agentVersion"], env!("CARGO_PKG_VERSION"));
        assert!(v["memTotalBytes"].as_u64().unwrap() > 0);
        assert!(v["volumes"].as_array().unwrap().iter().any(|x| x["drive"] == "C:"));
        assert!(!v["os"].as_str().unwrap().is_empty());
    }

    #[test]
    fn fs_list_needs_no_approval_and_lists_names_and_sizes() {
        let mut fx = setup();
        fs::write(fx.tmp.path().join("a.txt"), b"12345").unwrap();
        let r = fx.exec.handle(&plain_req("op_ls", Kind::FsList, json!({ "path": fx.tmp.path().to_string_lossy() })), NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        let v: serde_json::Value = serde_json::from_str(&r.output).unwrap();
        assert!(v["entries"].as_array().unwrap().iter().any(|e| e["name"] == "a.txt" && e["bytes"] == 5));
        assert!(fx.exec.tray.is_empty(), "viewing never notifies");
    }

    #[test]
    fn disk_scan_runs_without_approval_and_returns_the_contract_shape() {
        let mut fx = setup();
        fs::create_dir_all(fx.exec.layout.users.join(r"w\AppData\Local\Temp")).unwrap();
        fs::write(fx.exec.layout.users.join(r"w\AppData\Local\Temp\x.tmp"), b"abc").unwrap();
        let r = fx.exec.handle(&plain_req("op_scan", Kind::DiskScan, json!({ "protectedPaths": [] })), NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        let v: serde_json::Value = serde_json::from_str(&r.output).unwrap();
        for k in ["volumes", "categories", "folders", "largeFiles", "special", "truncated", "elapsedMs"] {
            assert!(v.get(k).is_some(), "missing {k}");
        }
        assert_eq!(v["categories"].as_array().unwrap().iter().find(|c| c["id"] == "user_temp").unwrap()["bytes"], 3);
    }

    #[test]
    fn disk_cleanup_tells_the_employee_first_and_never_makes_a_restore_point() {
        use crate::notify::TrayMsg;
        let mut fx = setup();
        let temp = fx.exec.layout.users.join(r"w\AppData\Local\Temp");
        fs::create_dir_all(&temp).unwrap();
        fs::write(temp.join("x.tmp"), b"abcd").unwrap();
        fx.exec.last_working_notice = 1; // the generic notice was just shown
        let req = signed_req(&fx.sk, Kind::DiskCleanup, json!({ "categories": ["user_temp", "recycle_bin"], "protectedPaths": [] }));
        let r = fx.exec.handle(&req, NOW, 2);
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(r.tier, 2);
        assert!(r.restore_point.is_none());
        assert!(r.undo.is_none());
        assert!(!temp.join("x.tmp").exists() && temp.is_dir());
        let v: serde_json::Value = serde_json::from_str(&r.output).unwrap();
        assert_eq!(v["freedBytes"], 4);
        assert_eq!(v["hibernation"], "not-requested");
        // Exactly one notice: the cleanup one, despite the 60 s throttle.
        assert_eq!(fx.exec.tray.len(), 1);
        let TrayMsg::Notice { text, .. } = &fx.exec.tray[0] else { panic!() };
        assert!(text.contains("temporary files, Recycle Bin"), "{text}");
        assert!(!needs_restore_point(&Kind::DiskCleanup, 2));
        assert!(needs_restore_point(&Kind::CmdRun, 2));
    }

    #[test]
    fn a_cleanup_with_a_bad_listed_file_is_refused_before_anything_happens() {
        let mut fx = setup();
        let temp = fx.exec.layout.users.join(r"w\AppData\Local\Temp");
        fs::create_dir_all(&temp).unwrap();
        fs::write(temp.join("x.tmp"), b"abcd").unwrap();
        let missing = fx.exec.layout.users.join(r"w\Downloads\gone.iso").to_string_lossy().into_owned();
        let req = signed_req(&fx.sk, Kind::DiskCleanup, json!({ "categories": ["user_temp"], "files": [missing], "protectedPaths": [] }));
        let r = fx.exec.handle(&req, NOW, 2);
        assert!(!r.ok);
        assert!(temp.join("x.tmp").exists());
        assert!(fx.exec.tray.is_empty());
        assert!(!fx.exec.ledger.is_nonce_spent("nonce_DiskCleanup"), "a refusal keeps the approval usable");
    }

    #[test]
    fn deleting_a_folder_with_a_protected_file_inside_is_refused() {
        let mut fx = setup();
        let dir = fx.tmp.path().join("old-stuff");
        fs::create_dir_all(dir.join("mail")).unwrap();
        fs::write(dir.join(r"mail\archive.pst"), b"m").unwrap();
        let del = signed_req(&fx.sk, Kind::FsDelete, json!({ "path": dir.to_string_lossy(), "protectedPaths": ["*.pst"] }));
        let r = fx.exec.handle(&del, NOW, 100);
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("protection list"));
        assert!(dir.join(r"mail\archive.pst").exists());
    }

    #[test]
    fn self_update_is_refused_outside_service_mode() {
        let mut fx = setup();
        assert!(fx.exec.self_update(&json!({}), "dev_1").unwrap_err().contains("service"));
    }

    #[test]
    fn move_then_undo_restores_location() {
        let mut fx = setup();
        let from = fx.tmp.path().join("a").join("src.txt");
        fs::create_dir_all(from.parent().unwrap()).unwrap();
        fs::write(&from, b"data").unwrap();
        let to = fx.tmp.path().join("b").join("dst.txt");
        let mv = signed_req(
            &fx.sk,
            Kind::FsMove,
            json!({ "path": from.to_string_lossy(), "to": to.to_string_lossy() }),
        );
        let r = fx.exec.handle(&mv, NOW, 100);
        assert!(r.ok, "{:?}", r.error);
        assert!(!from.exists() && to.exists());
        let undo = fx.exec.undo(&mv.op_id);
        assert!(undo.ok, "{:?}", undo.error);
        assert!(from.exists() && !to.exists());
    }
}
