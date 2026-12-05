//! Codex sub-agents → the same tool-call rows claude's Task sub-agents produce.
//!
//! A codex sub-agent runs on its OWN thread, and app-server streams that thread
//! over the parent's connection (verified live, codex-cli 0.171.0 app-server):
//!
//! - the parent thread announces it with a `subAgentActivity` item
//!   (`kind: started`, `agentThreadId`, `agentPath`, `model`, `reasoningEffort`;
//!   schema `v2/ItemCompletedNotification.json` → `SubAgentActivityThreadItem`,
//!   kinds `started | interacted | interrupted | completed`). Older codex builds
//!   use a `collabAgentToolCall` item with `tool: spawnAgent` and the child id in
//!   `receiverThreadIds` (same schema);
//! - every child frame (`turn/*`, `thread/status/changed`, `item/*`, deltas) is
//!   tagged with the CHILD `threadId`.
//!
//! The renderer groups a sub-agent from plain tool-call rows: one launch row
//! whose arguments carry `subagent_type`, and every step tagged with
//! `parent_call_id` = that launch's call id (`subagentRuns.ts`). This module
//! produces exactly that: a launch `ToolCall` that stays running while the child
//! works, the child's tool steps re-parented under it, the child's last message
//! as the launch result, and nothing of the child leaking into the parent's own
//! text, usage or turn lifecycle.

use std::collections::HashMap;

use serde_json::{Value, json};

use crate::event::{SessionEvent, SubagentKind, ToolResultContent};

/// `subagent_type` carried on a codex launch row (the renderer only needs it set).
const CODEX_SUBAGENT_TYPE: &str = "codex";

#[derive(Debug, Default)]
struct ChildRun {
    /// Call id of the launch row the child's steps hang under.
    launch_id: String,
    /// The child's latest complete agent message (its answer so far).
    last_text: Option<String>,
    /// The launch row was settled (completed / failed) and not re-opened since.
    settled: bool,
    /// The launch arguments, re-sent on a re-open: storage merges frames with
    /// RFC 7396 merge-patch, so a null input would erase the stored one.
    input: Value,
}

/// Per-connection map of codex child threads to their launch rows.
#[derive(Debug, Default)]
pub(super) struct CodexSubagents {
    children: HashMap<String, ChildRun>,
}

impl CodexSubagents {
    /// A MAIN-thread `item/started` / `item/completed`: opens a launch row when the
    /// item announces a sub-agent, settles it when codex reports it finished.
    pub(super) fn on_main_item(&mut self, params: &Value) -> Vec<SessionEvent> {
        let item = params.get("item").unwrap_or(&Value::Null);
        match item.get("type").and_then(Value::as_str) {
            Some("subAgentActivity") => self.on_activity(item),
            Some("collabAgentToolCall") if item.get("tool").and_then(Value::as_str) == Some("spawnAgent") => {
                let mut out = Vec::new();
                let launch_id = item.get("id").and_then(Value::as_str).unwrap_or_default();
                for child in item
                    .get("receiverThreadIds")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    out.extend(self.open(child, launch_id, None, item));
                }
                out
            }
            _ => Vec::new(),
        }
    }

    fn on_activity(&mut self, item: &Value) -> Vec<SessionEvent> {
        let Some(child) = item.get("agentThreadId").and_then(Value::as_str) else {
            return Vec::new();
        };
        match item.get("kind").and_then(Value::as_str) {
            Some("started") => {
                let launch_id = item.get("id").and_then(Value::as_str).unwrap_or_default();
                let name = item
                    .get("agentPath")
                    .and_then(Value::as_str)
                    .and_then(|p| p.rsplit('/').find(|s| !s.is_empty()));
                self.open(child, launch_id, name, item)
            }
            // The parent sent the child more work: show it running again.
            Some("interacted") => self.reopen(child),
            Some("completed") => self.settle(child, false),
            Some("interrupted") => self.settle(child, true),
            _ => Vec::new(),
        }
    }

    fn open(&mut self, child: &str, launch_id: &str, name: Option<&str>, item: &Value) -> Vec<SessionEvent> {
        if launch_id.is_empty() || self.children.contains_key(child) {
            return Vec::new();
        }
        let mut input = json!({ "subagent_type": CODEX_SUBAGENT_TYPE, "agent_thread_id": child });
        if let Some(name) = name {
            input["description"] = json!(name);
        }
        for (key, field) in [
            ("model", "model"),
            ("reasoning_effort", "reasoningEffort"),
            ("prompt", "prompt"),
        ] {
            if let Some(v) = item.get(field).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                input[key] = json!(v);
            }
        }
        self.children.insert(
            child.to_string(),
            ChildRun {
                launch_id: launch_id.to_string(),
                input: input.clone(),
                ..ChildRun::default()
            },
        );
        vec![launch_call(launch_id, input)]
    }

    fn reopen(&mut self, child: &str) -> Vec<SessionEvent> {
        let Some(run) = self.children.get_mut(child) else {
            return Vec::new();
        };
        if !run.settled {
            return Vec::new();
        }
        run.settled = false;
        // Same call id + Running: the relay updates the existing row's status.
        vec![launch_call(&run.launch_id, run.input.clone())]
    }

    fn settle(&mut self, child: &str, is_error: bool) -> Vec<SessionEvent> {
        let Some(run) = self.children.get_mut(child) else {
            return Vec::new();
        };
        if run.settled {
            return Vec::new();
        }
        run.settled = true;
        let content = run
            .last_text
            .clone()
            .map(|t| vec![ToolResultContent::Text(t)])
            .unwrap_or_default();
        vec![SessionEvent::ToolResult {
            tool_use_id: run.launch_id.clone(),
            is_error,
            content,
            parent_tool_use_id: None,
        }]
    }

    /// A frame from a CHILD thread, already mapped by the caller (`mapped` =
    /// `map_notification(method, params)`). Returns what may reach the parent's
    /// stream: the child's tool steps under its launch row, and the launch's
    /// own running → settled transitions. Everything else of the child (its
    /// text, reasoning, usage, MCP start-up, item brackets, lifecycle) is the
    /// child's business, not the parent turn's.
    pub(super) fn on_child_frame(
        &mut self,
        child: &str,
        method: &str,
        params: &Value,
        mapped: Vec<SessionEvent>,
    ) -> Vec<SessionEvent> {
        match method {
            "item/completed" => {
                let item = params.get("item").unwrap_or(&Value::Null);
                if item.get("type").and_then(Value::as_str) == Some("agentMessage")
                    && let Some(text) = item
                        .get("text")
                        .and_then(Value::as_str)
                        .filter(|t| !t.trim().is_empty())
                    && let Some(run) = self.children.get_mut(child)
                {
                    run.last_text = Some(text.to_string());
                }
            }
            "turn/started" => return self.reopen(child),
            "turn/completed" => {
                let status = params
                    .get("turn")
                    .and_then(|t| t.get("status"))
                    .and_then(Value::as_str)
                    .unwrap_or("completed");
                return self.settle(child, status != "completed");
            }
            "error" if params.get("willRetry").and_then(Value::as_bool) != Some(true) => {
                return self.settle(child, true);
            }
            _ => {}
        }
        let Some(launch_id) = self.children.get(child).map(|r| r.launch_id.clone()) else {
            // An unknown child (announced before this connection, or by a codex
            // that sends neither announcement): keep it out of the parent's
            // text, but still show its tool steps as before.
            return mapped
                .into_iter()
                .filter(|e| matches!(e, SessionEvent::ToolCall { .. } | SessionEvent::ToolResult { .. }))
                .collect();
        };
        mapped
            .into_iter()
            .filter_map(|ev| match ev {
                SessionEvent::ToolCall {
                    tool_use_id,
                    name,
                    subagent,
                    input,
                    parent_tool_use_id,
                } => Some(SessionEvent::ToolCall {
                    tool_use_id,
                    name,
                    subagent,
                    input,
                    parent_tool_use_id: parent_tool_use_id.or_else(|| Some(launch_id.clone())),
                }),
                SessionEvent::ToolResult {
                    tool_use_id,
                    is_error,
                    content,
                    parent_tool_use_id,
                } => Some(SessionEvent::ToolResult {
                    tool_use_id,
                    is_error,
                    content,
                    parent_tool_use_id: parent_tool_use_id.or_else(|| Some(launch_id.clone())),
                }),
                // A grandchild spawned by this child keeps its own roster entry.
                ev @ SessionEvent::SubagentUpdate { .. } => Some(ev),
                _ => None,
            })
            .collect()
    }
}

fn launch_call(launch_id: &str, input: Value) -> SessionEvent {
    SessionEvent::ToolCall {
        tool_use_id: launch_id.to_string(),
        name: "spawn_agent".to_string(),
        subagent: SubagentKind::Inline,
        input,
        parent_tool_use_id: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn activity(kind: &str, id: &str) -> Value {
        json!({ "item": {
            "type": "subAgentActivity", "id": id, "kind": kind,
            "agentThreadId": "child-th", "agentPath": "/root/probe",
            "model": "gpt-x", "reasoningEffort": "high"
        }})
    }

    fn step_call(id: &str) -> SessionEvent {
        SessionEvent::ToolCall {
            tool_use_id: id.into(),
            name: "Run echo".into(),
            subagent: SubagentKind::Inline,
            input: Value::Null,
            parent_tool_use_id: None,
        }
    }

    #[test]
    fn started_activity_opens_a_launch_row_with_subagent_type() {
        let mut s = CodexSubagents::default();
        let out = s.on_main_item(&activity("started", "call_1"));
        assert_eq!(out.len(), 1, "{out:?}");
        let SessionEvent::ToolCall { tool_use_id, input, .. } = &out[0] else {
            panic!("launch ToolCall, got {out:?}")
        };
        assert_eq!(tool_use_id, "call_1");
        assert_eq!(input["subagent_type"], "codex");
        assert_eq!(input["description"], "probe");
        assert_eq!(input["model"], "gpt-x");
        // The started item's completed edge repeats it: no second launch row.
        assert!(s.on_main_item(&activity("started", "call_1")).is_empty());
    }

    #[test]
    fn child_steps_hang_under_the_launch_and_child_text_stays_out() {
        let mut s = CodexSubagents::default();
        s.on_main_item(&activity("started", "call_1"));
        let mapped = vec![
            SessionEvent::MessageDelta {
                item_id: "m".into(),
                text: "child words".into(),
            },
            step_call("exec-1"),
        ];
        let out = s.on_child_frame("child-th", "item/started", &json!({}), mapped);
        assert_eq!(out.len(), 1, "child text must not reach the parent, got {out:?}");
        assert!(
            matches!(&out[0], SessionEvent::ToolCall { parent_tool_use_id: Some(p), .. } if p == "call_1"),
            "{out:?}"
        );
    }

    #[test]
    fn child_last_message_becomes_the_launch_result_once() {
        let mut s = CodexSubagents::default();
        s.on_main_item(&activity("started", "call_1"));
        s.on_child_frame(
            "child-th",
            "item/completed",
            &json!({"item":{"type":"agentMessage","text":"CHILD SAW probe-child"}}),
            vec![],
        );
        let done = s.on_child_frame(
            "child-th",
            "turn/completed",
            &json!({"turn":{"status":"completed"}}),
            vec![],
        );
        let [
            SessionEvent::ToolResult {
                tool_use_id,
                is_error,
                content,
                ..
            },
        ] = done.as_slice()
        else {
            panic!("one launch ToolResult, got {done:?}")
        };
        assert_eq!(tool_use_id, "call_1");
        assert!(!is_error);
        assert_eq!(content, &vec![ToolResultContent::Text("CHILD SAW probe-child".into())]);
        // The parent's `subAgentActivity completed` arrives right after: absorbed.
        assert!(
            s.on_main_item(&activity("completed", "subagent-completed-x"))
                .is_empty()
        );
    }

    #[test]
    fn failed_child_turn_settles_as_error_and_a_new_round_reopens() {
        let mut s = CodexSubagents::default();
        s.on_main_item(&activity("started", "call_1"));
        let failed = s.on_child_frame(
            "child-th",
            "turn/completed",
            &json!({"turn":{"status":"failed"}}),
            vec![],
        );
        assert!(
            matches!(failed.as_slice(), [SessionEvent::ToolResult { is_error: true, .. }]),
            "{failed:?}"
        );
        let again = s.on_child_frame("child-th", "turn/started", &json!({}), vec![]);
        assert!(
            matches!(again.as_slice(), [SessionEvent::ToolCall { tool_use_id, input, .. }]
                if tool_use_id == "call_1" && input["subagent_type"] == "codex"),
            "a re-open keeps the launch arguments, got {again:?}"
        );
    }

    #[test]
    fn legacy_spawn_agent_collab_item_opens_the_launch_row() {
        let mut s = CodexSubagents::default();
        let out = s.on_main_item(&json!({"item":{
            "type":"collabAgentToolCall","id":"call_2","tool":"spawnAgent","status":"completed",
            "senderThreadId":"main","receiverThreadIds":["child-th"],"prompt":"look around","agentsStates":{}
        }}));
        assert!(
            matches!(out.as_slice(), [SessionEvent::ToolCall { tool_use_id, input, .. }]
                if tool_use_id == "call_2" && input["prompt"] == "look around"),
            "{out:?}"
        );
        // `wait` / other collab tools are not launches.
        assert!(
            s.on_main_item(
                &json!({"item":{"type":"collabAgentToolCall","id":"w","tool":"wait","receiverThreadIds":["x"]}})
            )
            .is_empty()
        );
    }

    #[test]
    fn unknown_child_keeps_tool_steps_but_drops_text() {
        let mut s = CodexSubagents::default();
        let out = s.on_child_frame(
            "stranger",
            "item/started",
            &json!({}),
            vec![
                SessionEvent::MessageDelta {
                    item_id: "m".into(),
                    text: "x".into(),
                },
                step_call("exec-9"),
            ],
        );
        assert!(
            matches!(
                out.as_slice(),
                [SessionEvent::ToolCall {
                    parent_tool_use_id: None,
                    ..
                }]
            ),
            "{out:?}"
        );
    }
}
