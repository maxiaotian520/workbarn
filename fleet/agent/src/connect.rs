//! Outbound connection logic: the agent dials the host, keeps the link alive
//! with heartbeats, reconnects with backoff if it drops, and dispatches each
//! inbound op to the executor. Mirrors messages.md §1.
//!
//! The timing/state logic lives here behind a `Transport` trait so it can be
//! verified deterministically with an in-memory fake. The real encrypted
//! socket is a concrete `Transport` added on top of this; nothing about the
//! "agent dials out, host never dials in" model changes.

use crate::executor::Executor;
use crate::protocol::Envelope;
#[cfg(test)]
use std::collections::VecDeque;

#[derive(Debug, PartialEq, Eq)]
pub enum TransportError {
    ConnectFailed,
    SendFailed,
}

/// A bidirectional message channel. `try_recv` is non-blocking.
pub trait Transport {
    fn connect(&mut self, addr: &str) -> Result<(), TransportError>;
    fn send(&mut self, msg: &Envelope) -> Result<(), TransportError>;
    fn try_recv(&mut self) -> Option<Envelope>;
    fn is_connected(&self) -> bool;
}

/// Exponential backoff for reconnection, capped. `next_at == 0` means "ready
/// now" (used for the very first attempt).
#[derive(Debug)]
pub struct Backoff {
    step: u64,
    max: u64,
    next_at: u64,
}

impl Backoff {
    pub fn new(max: u64) -> Self {
        Backoff { step: 1, max, next_at: 0 }
    }
    pub fn ready(&self, now: u64) -> bool {
        now >= self.next_at
    }
    pub fn reset(&mut self) {
        self.step = 1;
        self.next_at = 0;
    }
    /// Schedule the next attempt and grow the delay (1,2,4,… capped at `max`).
    pub fn fail(&mut self, now: u64) {
        self.next_at = now + self.step;
        self.step = (self.step * 2).min(self.max);
    }
    pub fn next_at(&self) -> u64 {
        self.next_at
    }
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum ConnState {
    Disconnected,
    Connected,
}

/// Drives connect → heartbeat → dispatch → reconnect over a `Transport`.
pub struct Connection<T: Transport> {
    transport: T,
    hosts: Vec<String>,
    host_idx: usize,
    state: ConnState,
    backoff: Backoff,
    last_heartbeat: u64,
    heartbeat_interval: u64,
    device_id: String,
    msg_seq: u64,
    // Enrollment + reported identity.
    enrollment_code: String,
    agent_name: String,
    hostname: String,
    os: String,
    account: String,
    ip: String,
    enroll_error: Option<String>,
    /// Per-device secret issued at enrollment; shown on every hello so the
    /// host can tell this agent from anyone who merely knows the device id.
    device_secret: String,
    /// Extra status reported with hello/heartbeat (restore points, console
    /// user, ...), set by the main loop.
    status: serde_json::Map<String, serde_json::Value>,
    auth_error: Option<String>,
    /// After the host rejects our identity, wait before dialing again instead
    /// of reconnecting every second.
    hold_until: u64,
    /// Heartbeat `metrics` (messages.md §8.4), set by the main loop from the
    /// background monitor.
    metrics: serde_json::Value,
    /// A self-update was installed; the main loop exits so the service
    /// manager restarts on the new binary (messages.md §8.6).
    restart_requested: bool,
}

/// Ops that may run for a long time (disk walks, commands): a heartbeat goes
/// out first so the host does not mark the device offline meanwhile.
fn is_long_running(kind: &crate::protocol::Kind) -> bool {
    use crate::protocol::Kind;
    matches!(
        kind,
        Kind::DiskScan
            | Kind::DiskCleanup
            | Kind::CmdRun
            | Kind::CmdReadonly
            | Kind::UserRun
            | Kind::DeskStart
            | Kind::DeskScreen
            | Kind::DeskInput
            | Kind::FilePush
            | Kind::BrowserDo
            | Kind::BrowserOpen
    )
}

/// How long to wait after the host rejects this agent's identity.
pub const AUTH_REJECT_HOLD_SECS: u64 = 300;

impl<T: Transport> Connection<T> {
    pub fn new(transport: T, hosts: Vec<String>, device_id: String, heartbeat_interval: u64) -> Self {
        Connection {
            transport,
            hosts,
            host_idx: 0,
            state: ConnState::Disconnected,
            backoff: Backoff::new(60),
            last_heartbeat: 0,
            heartbeat_interval,
            device_id,
            msg_seq: 0,
            enrollment_code: String::new(),
            agent_name: String::new(),
            hostname: String::new(),
            os: String::new(),
            account: String::new(),
            ip: String::new(),
            enroll_error: None,
            device_secret: String::new(),
            status: serde_json::Map::new(),
            auth_error: None,
            hold_until: 0,
            metrics: serde_json::json!({}),
            restart_requested: false,
        }
    }

    /// Provide the one-time enrollment code and this machine's identity, used to
    /// register with the host on first connect and refreshed on each heartbeat.
    pub fn set_enrollment(&mut self, code: String, name: String, hostname: String, os: String, account: String, ip: String) {
        self.enrollment_code = code;
        self.agent_name = name;
        self.hostname = hostname;
        self.os = os;
        self.account = account;
        self.ip = ip;
    }

    fn info_json(&self) -> serde_json::Value {
        let mut info = serde_json::json!({ "hostname": self.hostname, "os": self.os, "ip": self.ip, "account": self.account });
        if let Some(obj) = info.as_object_mut() {
            for (k, v) in &self.status {
                obj.insert(k.clone(), v.clone());
            }
        }
        info
    }

    pub fn set_device_secret(&mut self, secret: String) {
        self.device_secret = secret;
    }

    pub fn device_secret(&self) -> &str {
        &self.device_secret
    }

    /// Set one reported status field (merged into `info`).
    pub fn set_status(&mut self, key: &str, value: serde_json::Value) {
        self.status.insert(key.to_string(), value);
    }

    /// Latest heartbeat metrics (numbers only).
    pub fn set_metrics(&mut self, metrics: serde_json::Value) {
        self.metrics = metrics;
    }

    /// True once a self-update was installed and acknowledged.
    pub fn restart_requested(&self) -> bool {
        self.restart_requested
    }

    pub fn take_auth_error(&mut self) -> Option<String> {
        self.auth_error.take()
    }

    pub fn state(&self) -> ConnState {
        self.state
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    pub fn take_enroll_error(&mut self) -> Option<String> {
        self.enroll_error.take()
    }

    fn next_id(&mut self) -> String {
        self.msg_seq += 1;
        format!("msg_{}", self.msg_seq)
    }

    /// Advance the machine once. Call in a loop with real clock + sleeps, or
    /// step it directly in tests. `now_utc` stamps outgoing messages and feeds
    /// the executor's approval-expiry check.
    pub fn tick(&mut self, now_secs: u64, now_utc: &str, exec: &mut Executor) {
        match self.state {
            ConnState::Disconnected => self.try_connect(now_secs, now_utc),
            ConnState::Connected => {
                if !self.transport.is_connected() {
                    // Link dropped under us; schedule a reconnect.
                    self.state = ConnState::Disconnected;
                    self.backoff.fail(now_secs);
                    return;
                }
                self.maybe_heartbeat(now_secs, now_utc);
                self.drain_inbound(now_secs, now_utc, exec);
                // Enforce the clean-browser time cap even with no new ops.
                exec.expire_browser(now_secs);
            }
        }
    }

    fn try_connect(&mut self, now_secs: u64, now_utc: &str) {
        if self.hosts.is_empty() || !self.backoff.ready(now_secs) || now_secs < self.hold_until {
            return;
        }
        let addr = self.hosts[self.host_idx].clone();
        match self.transport.connect(&addr) {
            Ok(()) => {
                self.state = ConnState::Connected;
                self.backoff.reset();
                self.last_heartbeat = now_secs;
                if self.device_id.is_empty() && !self.enrollment_code.is_empty() {
                    // Not yet registered: report in with the one-time code.
                    let id = self.next_id();
                    let enroll = Envelope::new(
                        "enroll.request",
                        "",
                        now_utc,
                        &id,
                        serde_json::json!({
                            "code": self.enrollment_code,
                            "name": self.agent_name,
                            "info": self.info_json(),
                        }),
                    );
                    let _ = self.transport.send(&enroll);
                } else {
                    self.send_hello(now_utc);
                }
            }
            Err(_) => {
                // Try the next candidate address next time, and back off.
                self.host_idx = (self.host_idx + 1) % self.hosts.len();
                self.backoff.fail(now_secs);
            }
        }
    }

    fn send_hello(&mut self, now_utc: &str) {
        let id = self.next_id();
        let body = serde_json::json!({ "agentVersion": env!("CARGO_PKG_VERSION"), "secret": self.device_secret, "info": self.info_json(), "metrics": self.metrics, "capabilities": crate::protocol::CAPABILITIES });
        let hello = Envelope::new("hello", &self.device_id, now_utc, &id, body);
        let _ = self.transport.send(&hello);
    }

    fn maybe_heartbeat(&mut self, now_secs: u64, now_utc: &str) {
        // Can't heartbeat until the host has assigned us a device id.
        if self.device_id.is_empty() {
            return;
        }
        if now_secs.saturating_sub(self.last_heartbeat) < self.heartbeat_interval {
            return;
        }
        self.send_heartbeat(now_secs, now_utc);
    }

    fn send_heartbeat(&mut self, now_secs: u64, now_utc: &str) {
        self.last_heartbeat = now_secs;
        let id = self.next_id();
        let body = serde_json::json!({ "agentVersion": env!("CARGO_PKG_VERSION"), "info": self.info_json(), "metrics": self.metrics, "capabilities": crate::protocol::CAPABILITIES });
        let hb = Envelope::new("heartbeat", &self.device_id, now_utc, &id, body);
        if self.transport.send(&hb).is_err() {
            self.state = ConnState::Disconnected;
            self.backoff.fail(now_secs);
        }
    }

    fn drain_inbound(&mut self, now_secs: u64, now_utc: &str, exec: &mut Executor) {
        while let Some(env) = self.transport.try_recv() {
            // Approvals are bound to the device id the host assigned.
            if exec.device_id != self.device_id {
                exec.device_id = self.device_id.clone();
            }
            match env.typ.as_str() {
                "enroll.result" => {
                    if let Some(id) = env.body.get("deviceId").and_then(|v| v.as_str()) {
                        self.device_id = id.to_string();
                        if let Some(secret) = env.body.get("deviceSecret").and_then(|v| v.as_str()) {
                            self.device_secret = secret.to_string();
                        }
                        self.send_hello(now_utc);
                    }
                }
                "enroll.rejected" => {
                    let msg = env.body.get("error").and_then(|v| v.as_str()).unwrap_or("enrollment rejected");
                    self.enroll_error = Some(msg.to_string());
                }
                "auth.rejected" => {
                    let msg = env.body.get("error").and_then(|v| v.as_str()).unwrap_or("identity rejected");
                    self.auth_error = Some(msg.to_string());
                    self.state = ConnState::Disconnected;
                    self.hold_until = now_secs + AUTH_REJECT_HOLD_SECS;
                    return;
                }
                "op.request" => self.handle_op(&env, now_secs, now_utc, exec),
                "undo.request" => self.handle_undo(&env, now_utc, exec),
                "agent.update" => self.handle_update(&env, now_utc, exec),
                // v0.6 upload bytes, staged in the agent's own folder only; the
                // signed `file_push` that follows decides whether they are used.
                "file.chunk" => {
                    let max = crate::tiers::table().v06.push_max_bytes;
                    let _ = exec.v06.staging.chunk(&env.body, max);
                }
                // hello/heartbeat/results flow the other way; ignore anything
                // else so an unknown type can never trigger work.
                _ => {}
            }
        }
    }

    fn handle_op(&mut self, env: &Envelope, now_secs: u64, now_utc: &str, exec: &mut Executor) {
        let result = match serde_json::from_value::<crate::protocol::OpRequest>(env.body.clone()) {
            Ok(req) => {
                if is_long_running(&req.kind) && !self.device_id.is_empty() && now_secs > self.last_heartbeat {
                    self.send_heartbeat(now_secs, now_utc);
                }
                exec.handle(&req, now_utc, now_secs)
            }
            Err(e) => crate::protocol::OpResult {
                op_id: env.id.clone(),
                ok: false,
                output: String::new(),
                undo: None,
                owned_by_agent: false,
                error: Some(format!("malformed op.request: {e}")),
                ..Default::default()
            },
        };
        self.send_result("op.result", result, now_utc);
    }

    fn handle_undo(&mut self, env: &Envelope, now_utc: &str, exec: &mut Executor) {
        let op_id = env.body.get("undoId").and_then(|v| v.as_str()).unwrap_or_default();
        let result = exec.undo(op_id);
        self.send_result("undo.result", result, now_utc);
    }

    /// messages.md §8.6: verify + install, reply, then ask the main loop to
    /// exit so the service restarts on the new binary. Only one update per run.
    fn handle_update(&mut self, env: &Envelope, now_utc: &str, exec: &mut Executor) {
        let body = if self.restart_requested {
            serde_json::json!({ "ok": false, "error": "an update is already installed; restarting" })
        } else {
            match exec.self_update(&env.body, &self.device_id) {
                Ok(version) => {
                    self.restart_requested = true;
                    serde_json::json!({ "ok": true, "version": version })
                }
                Err(e) => serde_json::json!({ "ok": false, "error": e }),
            }
        };
        let id = self.next_id();
        let reply = Envelope::new("agent.update.result", &self.device_id, now_utc, &id, body);
        let _ = self.transport.send(&reply);
    }

    fn send_result(&mut self, typ: &str, result: crate::protocol::OpResult, now_utc: &str) {
        let id = self.next_id();
        let body = serde_json::to_value(&result).unwrap_or(serde_json::Value::Null);
        let env = Envelope::new(typ, &self.device_id, now_utc, &id, body);
        let _ = self.transport.send(&env);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::BackupStore;
    use crate::ledger::Ledger;
    use crate::protocol::{Kind, OpRequest};
    use serde_json::json;

    /// Scriptable in-memory transport for deterministic tests.
    struct MockTransport {
        connected: bool,
        fail_connects: usize,
        connect_calls: usize,
        inbound: VecDeque<Envelope>,
        outbound: Vec<Envelope>,
    }
    impl MockTransport {
        fn new(fail_connects: usize) -> Self {
            MockTransport {
                connected: false,
                fail_connects,
                connect_calls: 0,
                inbound: VecDeque::new(),
                outbound: Vec::new(),
            }
        }
    }
    impl Transport for MockTransport {
        fn connect(&mut self, _addr: &str) -> Result<(), TransportError> {
            self.connect_calls += 1;
            if self.fail_connects > 0 {
                self.fail_connects -= 1;
                return Err(TransportError::ConnectFailed);
            }
            self.connected = true;
            Ok(())
        }
        fn send(&mut self, msg: &Envelope) -> Result<(), TransportError> {
            if !self.connected {
                return Err(TransportError::SendFailed);
            }
            self.outbound.push(msg.clone());
            Ok(())
        }
        fn try_recv(&mut self) -> Option<Envelope> {
            self.inbound.pop_front()
        }
        fn is_connected(&self) -> bool {
            self.connected
        }
    }

    fn make_exec() -> (Executor, tempfile::TempDir) {
        let tmp = tempfile::tempdir().unwrap();
        let backup = BackupStore::new(tmp.path().join("backups")).unwrap();
        let exec = Executor {
            device_id: "dev_1".into(),
            agent_root: tmp.path().join("self").to_string_lossy().into_owned(),
            host_pubkey_hex: "00".repeat(32),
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
        (exec, tmp)
    }

    #[test]
    fn backoff_grows_then_resets() {
        let mut b = Backoff::new(60);
        assert!(b.ready(0));
        b.fail(100);
        assert_eq!(b.next_at(), 101); // now + step(1)
        b.fail(101);
        assert_eq!(b.next_at(), 103); // now + step(2)
        b.reset();
        assert!(b.ready(0));
    }

    #[test]
    fn connects_and_sends_hello() {
        let (mut exec, _t) = make_exec();
        let mut c = Connection::new(MockTransport::new(0), vec!["hostA".into()], "dev_1".into(), 30);
        c.tick(0, "2026-10-20T10:00:00Z", &mut exec);
        assert_eq!(c.state(), ConnState::Connected);
        assert_eq!(c.transport.outbound.len(), 1);
        assert_eq!(c.transport.outbound[0].typ, "hello");
    }

    #[test]
    fn enrollment_secret_is_kept_and_shown_on_every_hello() {
        let (mut exec, _t) = make_exec();
        let mut c = Connection::new(MockTransport::new(0), vec!["hostA".into()], String::new(), 30);
        c.set_enrollment("code1".into(), "PC".into(), "PC".into(), "Windows".into(), "w".into(), "10.0.0.2".into());
        c.set_status("restorePoint", serde_json::json!("enabled"));
        c.tick(0, "t", &mut exec); // connect + enroll.request
        assert_eq!(c.transport.outbound[0].typ, "enroll.request");
        c.transport.inbound.push_back(Envelope::new(
            "enroll.result",
            "dev_9",
            "t",
            "e1",
            serde_json::json!({ "ok": true, "deviceId": "dev_9", "deviceSecret": "s3cr3t" }),
        ));
        c.tick(1, "t", &mut exec);
        assert_eq!(c.device_id(), "dev_9");
        assert_eq!(c.device_secret(), "s3cr3t");
        let hello = c.transport.outbound.iter().find(|e| e.typ == "hello").expect("hello after enroll");
        assert_eq!(hello.body["secret"], "s3cr3t");
        assert_eq!(hello.body["info"]["restorePoint"], "enabled");
    }

    #[test]
    fn identity_rejection_holds_off_reconnecting() {
        let (mut exec, _t) = make_exec();
        let mut c = Connection::new(MockTransport::new(0), vec!["hostA".into()], "dev_1".into(), 30);
        c.set_device_secret("wrong".into());
        c.tick(0, "t", &mut exec); // connect + hello
        c.transport.inbound.push_back(Envelope::new("auth.rejected", "", "t", "r1", serde_json::json!({ "error": "unknown device" })));
        c.tick(1, "t", &mut exec);
        assert_eq!(c.state(), ConnState::Disconnected);
        assert_eq!(c.take_auth_error().as_deref(), Some("unknown device"));
        let calls = c.transport.connect_calls;
        c.tick(60, "t", &mut exec); // still inside the hold window
        assert_eq!(c.transport.connect_calls, calls);
        c.tick(1 + AUTH_REJECT_HOLD_SECS, "t", &mut exec); // hold over: dial again
        assert_eq!(c.transport.connect_calls, calls + 1);
    }

    #[test]
    fn retries_with_backoff_until_connected() {
        let (mut exec, _t) = make_exec();
        // First two connects fail, third succeeds.
        let mut c = Connection::new(MockTransport::new(2), vec!["hostA".into()], "dev_1".into(), 30);

        c.tick(0, "t", &mut exec); // attempt 1 (fails), next_at = 0+1 = 1
        assert_eq!(c.state(), ConnState::Disconnected);
        c.tick(0, "t", &mut exec); // not ready yet (now 0 < 1): no new attempt
        assert_eq!(c.transport.connect_calls, 1);
        c.tick(1, "t", &mut exec); // attempt 2 (fails), next_at = 1+2 = 3
        assert_eq!(c.transport.connect_calls, 2);
        c.tick(3, "t", &mut exec); // attempt 3 (succeeds)
        assert_eq!(c.state(), ConnState::Connected);
        assert_eq!(c.transport.connect_calls, 3);
    }

    #[test]
    fn heartbeat_emitted_on_interval() {
        let (mut exec, _t) = make_exec();
        let mut c = Connection::new(MockTransport::new(0), vec!["hostA".into()], "dev_1".into(), 30);
        c.tick(0, "t", &mut exec); // connect + hello
        c.tick(10, "t", &mut exec); // too soon, no heartbeat
        let before = c.transport.outbound.len();
        c.tick(40, "t", &mut exec); // 40 - 0 >= 30 -> heartbeat
        let after = c.transport.outbound.len();
        assert_eq!(after, before + 1);
        assert_eq!(c.transport.outbound.last().unwrap().typ, "heartbeat");
    }

    #[test]
    fn heartbeat_carries_metrics_and_tailscale_state() {
        let (mut exec, _t) = make_exec();
        let mut c = Connection::new(MockTransport::new(0), vec!["hostA".into()], "dev_1".into(), 30);
        c.set_metrics(json!({ "disk": 91.5, "diskFreeGB": 12.0, "mem": 40.0 }));
        c.set_status("tailscale", json!("needs-login"));
        c.tick(0, "t", &mut exec);
        c.tick(40, "t", &mut exec);
        let hb = c.transport.outbound.last().unwrap();
        assert_eq!(hb.typ, "heartbeat");
        assert_eq!(hb.body["metrics"]["disk"], 91.5);
        assert_eq!(hb.body["info"]["tailscale"], "needs-login");
    }

    #[test]
    fn a_long_op_is_preceded_by_a_heartbeat_and_uses_the_assigned_device_id() {
        let (mut exec, _t) = make_exec();
        exec.device_id = String::new(); // stale config value
        let req = OpRequest { op_id: "op_s".into(), kind: Kind::DiskScan, params: json!({ "protectedPaths": [] }), reason: "r".into(), approval: None };
        let mut transport = MockTransport::new(0);
        transport.inbound.push_back(Envelope::new("op.request", "dev_1", "t", "m1", serde_json::to_value(&req).unwrap()));
        let mut c = Connection::new(transport, vec!["hostA".into()], "dev_1".into(), 30);
        c.tick(0, "t", &mut exec); // connect + hello
        c.tick(20, "t", &mut exec); // op arrives 20 s after the last heartbeat
        let types: Vec<&str> = c.transport.outbound.iter().map(|e| e.typ.as_str()).collect();
        assert_eq!(types, vec!["hello", "heartbeat", "op.result"]);
        assert_eq!(exec.device_id, "dev_1");
    }

    #[test]
    fn an_update_that_fails_verification_is_answered_and_does_not_restart() {
        let (mut exec, _t) = make_exec();
        let mut transport = MockTransport::new(0);
        transport.inbound.push_back(Envelope::new("agent.update", "dev_1", "t", "u1", json!({ "version": "9.9.9" })));
        let mut c = Connection::new(transport, vec!["hostA".into()], "dev_1".into(), 30);
        c.tick(0, "t", &mut exec);
        c.tick(1, "t", &mut exec);
        let r = c.transport.outbound.iter().find(|e| e.typ == "agent.update.result").expect("a reply");
        assert_eq!(r.body["ok"], false);
        assert!(r.body["error"].as_str().unwrap().contains("service"));
        assert!(!c.restart_requested());
    }

    #[test]
    fn inbound_op_is_executed_and_result_sent() {
        let (mut exec, tmp) = make_exec();
        // A readable file + an auto-allowed fs_read op coming from the host.
        let f = tmp.path().join("cfg.ini");
        std::fs::write(&f, b"hello=1").unwrap();
        let req = OpRequest {
            op_id: "op_r".into(),
            kind: Kind::FsRead,
            params: json!({ "path": f.to_string_lossy() }),
            reason: "r".into(),
            approval: None,
        };
        let env = Envelope::new("op.request", "dev_1", "t", "msg_in", serde_json::to_value(&req).unwrap());
        let mut transport = MockTransport::new(0);
        transport.inbound.push_back(env);

        let mut c = Connection::new(transport, vec!["hostA".into()], "dev_1".into(), 30);
        c.tick(0, "2026-10-20T10:00:00Z", &mut exec); // connect + hello
        c.tick(0, "2026-10-20T10:00:00Z", &mut exec); // drain inbound op

        let result = c.transport.outbound.iter().find(|e| e.typ == "op.result");
        assert!(result.is_some(), "an op.result must be sent back");
        assert_eq!(result.unwrap().body.get("ok").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(result.unwrap().body.get("output").and_then(|v| v.as_str()), Some("hello=1"));
    }
}
