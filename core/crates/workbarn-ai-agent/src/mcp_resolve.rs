//! Neutral MCP server resolution (Wave 0c E) — the SINGLE source of truth for
//! turning a conversation's configured MCP servers into the SDK-free
//! [`SessionMcpServer`] shape the clean-slate session stack carries in
//! `SessionConfig.init.mcp_servers`.
//!
//! The legacy per-backend resolver (`factory::acp::load_user_mcp_servers` →
//! `Vec<agent_client_protocol::McpServer>`) emits an SDK-specific type. This
//! module emits the NEUTRAL `workbarn_api_types::SessionMcpServer` so the app
//! boundary (`workbarn-app`) can convert it once into the crate-local
//! `workbarn_session::McpServerSpec`, and each backend serializes that into its own
//! wire shape. Same row-walking + selection + stdio-launch-resolution logic as
//! the legacy ACP path, but vendor-neutral.

use std::sync::Arc;

use workbarn_api_types::{SessionMcpServer, SessionMcpTransport, TEAM_MCP_SERVER_NAME};
use workbarn_db::IMcpServerRepository;
use workbarn_db::models::McpServerRow;
use workbarn_realtime::EventBroadcaster;
use workbarn_runtime::ensure_runtime_command;
use tracing::{info, warn};

/// Resolve a conversation's user-configured MCP servers into neutral
/// [`SessionMcpServer`]s. `selected_ids = Some` → that frozen snapshot defines the
/// session (injected regardless of the row's global `enabled` flag); `None` → all
/// enabled rows. Builtin rows are excluded (guide/team MCP are folded separately
/// by the caller). Stdio launch commands are RESOLVED here (e.g. `npx` → the
/// bundled-node absolute path) so the spec that reaches `open_session` is final —
/// the Wave 0c contract that `McpTransport::Stdio.command` is pre-resolved.
///
/// Best-effort: a repo error, a capability-unsupported transport, or a malformed
/// `transport_config` row is warn-logged and skipped, never fatal. `broadcaster`
/// is accepted for parity with the legacy reporter path (runtime-resolution status
/// reporting) and reserved for that use.
pub async fn resolve_session_mcp_servers(
    repo: &dyn IMcpServerRepository,
    user_id: &str,
    selected_ids: Option<&[String]>,
    conversation_id: &str,
    _broadcaster: Arc<dyn EventBroadcaster>,
) -> Vec<SessionMcpServer> {
    let rows_result = match selected_ids {
        Some(ids) => repo.list_by_ids_any(user_id, ids).await,
        None => repo.list(user_id).await,
    };
    let rows = match rows_result {
        Ok(r) => r,
        Err(err) => {
            warn!(conversation_id, error = %err, "mcp_resolve: list() failed; skipping injection");
            return Vec::new();
        }
    };

    let mut servers = Vec::with_capacity(rows.len());
    for row in rows {
        let selected = selected_ids
            .map(|ids| ids.iter().any(|id| id == &row.id))
            .unwrap_or(row.enabled);
        // `workbarn-team` is a reserved wire-level name: the team coordination MCP
        // must win, so a user row that collides with it is skipped (never
        // injected), regardless of selection state.
        if !selected || row.builtin || row.name == TEAM_MCP_SERVER_NAME {
            continue;
        }
        match row_to_session_mcp_server(&row).await {
            Ok(server) => servers.push(server),
            Err(err) => {
                warn!(
                    conversation_id,
                    server_id = %row.id,
                    server_name = %row.name,
                    error = %err,
                    "mcp_resolve: failed to convert row; skipping"
                );
            }
        }
    }

    if !servers.is_empty() {
        info!(
            conversation_id,
            count = servers.len(),
            "mcp_resolve: resolved user MCP servers"
        );
    }
    servers
}

/// Fold a conversation's inline MCP snapshot (`session_mcp_servers`, frozen when the
/// conversation was created) into the servers already resolved from the repo.
///
/// A snapshot entry that names a connection still present in Settings → Tools
/// (same id, else same name) runs with that connection's CURRENT config: the
/// snapshot fixes which servers a conversation uses, not how they start. Without
/// this, a connection fixed later (e.g. a mailbox moved to its own sign-in cache)
/// kept failing in every older conversation, and when the conversation also
/// selected the connection by id it appeared twice under one name — a working
/// copy and the stale one. An entry already resolved (same id or name) is
/// skipped; an entry with no live row (per-conversation servers such as memory or
/// the browser, or a deleted connection) is kept exactly as stored. The reserved
/// team coordination name is always skipped.
pub async fn merge_session_snapshots(
    repo: Option<&dyn IMcpServerRepository>,
    user_id: &str,
    conversation_id: &str,
    resolved: &mut Vec<SessionMcpServer>,
    snapshots: &[SessionMcpServer],
) {
    for snapshot in snapshots {
        if snapshot.name == TEAM_MCP_SERVER_NAME {
            continue;
        }
        if resolved
            .iter()
            .any(|server| server.id == snapshot.id || server.name == snapshot.name)
        {
            continue;
        }
        let live = match repo {
            Some(repo) => live_row_for(repo, user_id, snapshot).await,
            None => None,
        };
        let server = match live {
            Some(row) => match row_to_session_mcp_server(&row).await {
                Ok(server) => {
                    if server.transport != snapshot.transport {
                        info!(
                            conversation_id,
                            server_name = %snapshot.name,
                            "mcp_resolve: stale snapshot replaced by the current connection config"
                        );
                    }
                    server
                }
                Err(err) => {
                    warn!(
                        conversation_id,
                        server_name = %snapshot.name,
                        error = %err,
                        "mcp_resolve: current connection config unreadable; using the snapshot"
                    );
                    snapshot.clone()
                }
            },
            None => snapshot.clone(),
        };
        resolved.push(server);
    }
}

/// The live, non-builtin, non-deleted Settings → Tools row a snapshot entry refers to.
async fn live_row_for(
    repo: &dyn IMcpServerRepository,
    user_id: &str,
    snapshot: &SessionMcpServer,
) -> Option<McpServerRow> {
    let by_id = repo.find_by_id(user_id, &snapshot.id).await.ok().flatten();
    let row = match by_id {
        Some(row) => Some(row),
        None => repo.find_by_name(user_id, &snapshot.name).await.ok().flatten(),
    }?;
    (!row.builtin && row.deleted_at.is_none() && row.name != TEAM_MCP_SERVER_NAME).then_some(row)
}

/// Parse one `McpServerRow` into a neutral `SessionMcpServer`, resolving the stdio
/// launch command. Mirrors `factory::acp::row_to_sdk_mcp_server` but emits the
/// neutral type. Returns an error string when `transport_config` is malformed.
///
/// This is the SINGLE shared row→neutral conversion: `workbarn-conversation` (team
/// snapshot refresh) and the session stack reuse it so the stdio command is
/// always normalized exactly once, the same way the direct claude/codex path
/// consumes it.
pub async fn row_to_session_mcp_server(row: &McpServerRow) -> Result<SessionMcpServer, String> {
    let value: serde_json::Value =
        serde_json::from_str(&row.transport_config).map_err(|e| format!("invalid transport_config JSON: {e}"))?;

    let transport = match row.transport_type.as_str() {
        "stdio" => {
            let command = value
                .get("command")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "stdio: missing command".to_owned())?;
            let args: Vec<String> = value
                .get("args")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let mut env: std::collections::HashMap<String, String> = value
                .get("env")
                .and_then(|v| v.as_object())
                .map(|obj| {
                    obj.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                        .collect()
                })
                .unwrap_or_default();

            // Resolve the launch command (npx/bun → bundled path) + fold in the
            // runtime-provided args prefix + env, exactly like the legacy
            // `ensure_stdio_launch`. The resolved form is what the agent spawns.
            let resolved = ensure_runtime_command(command).await.map_err(|e| e.to_string())?;
            let mut final_args: Vec<String> = resolved
                .args_prefix
                .iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect();
            final_args.extend(args);
            for (k, v) in resolved.env {
                env.insert(k.to_string_lossy().into_owned(), v.to_string_lossy().into_owned());
            }
            SessionMcpTransport::Stdio {
                command: resolved.program.to_string_lossy().into_owned(),
                args: final_args,
                env,
            }
        }
        "http" | "streamable_http" => {
            let url = value
                .get("url")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "http: missing url".to_owned())?
                .to_owned();
            SessionMcpTransport::StreamableHttp {
                url,
                headers: parse_headers(value.get("headers")),
            }
        }
        "sse" => {
            let url = value
                .get("url")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "sse: missing url".to_owned())?
                .to_owned();
            SessionMcpTransport::Sse {
                url,
                headers: parse_headers(value.get("headers")),
            }
        }
        other => return Err(format!("unknown transport type: {other}")),
    };

    Ok(SessionMcpServer {
        id: row.id.clone(),
        name: row.name.clone(),
        transport,
    })
}

/// Parse a JSON headers object into a `HashMap` (string values only).
fn parse_headers(value: Option<&serde_json::Value>) -> std::collections::HashMap<String, String> {
    value
        .and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use workbarn_db::models::McpServerRow;

    const TEST_USER_ID: &str = "user-1";

    struct MockRepo {
        rows: Vec<McpServerRow>,
        fail: bool,
    }

    #[async_trait::async_trait]
    impl IMcpServerRepository for MockRepo {
        async fn list(&self, user_id: &str) -> Result<Vec<McpServerRow>, workbarn_db::DbError> {
            if self.fail {
                return Err(workbarn_db::DbError::Init("boom".into()));
            }
            Ok(self.rows.iter().filter(|row| row.user_id == user_id).cloned().collect())
        }
        async fn find_by_id(&self, user_id: &str, id: &str) -> Result<Option<McpServerRow>, workbarn_db::DbError> {
            Ok(self
                .rows
                .iter()
                .find(|row| row.user_id == user_id && row.id == id)
                .cloned())
        }
        async fn find_by_name(&self, user_id: &str, name: &str) -> Result<Option<McpServerRow>, workbarn_db::DbError> {
            Ok(self
                .rows
                .iter()
                .find(|row| row.user_id == user_id && row.name == name)
                .cloned())
        }
        async fn create(
            &self,
            _params: workbarn_db::CreateMcpServerParams<'_>,
        ) -> Result<McpServerRow, workbarn_db::DbError> {
            unimplemented!("not needed")
        }
        async fn update(
            &self,
            _user_id: &str,
            _id: &str,
            _params: workbarn_db::UpdateMcpServerParams<'_>,
        ) -> Result<McpServerRow, workbarn_db::DbError> {
            unimplemented!("not needed")
        }
        async fn delete(&self, _user_id: &str, _id: &str) -> Result<(), workbarn_db::DbError> {
            unimplemented!("not needed")
        }
        async fn batch_upsert(
            &self,
            _user_id: &str,
            _servers: &[workbarn_db::CreateMcpServerParams<'_>],
        ) -> Result<Vec<McpServerRow>, workbarn_db::DbError> {
            unimplemented!("not needed")
        }
        async fn update_status(
            &self,
            _user_id: &str,
            _id: &str,
            _status: &str,
            _last_connected: Option<workbarn_common::TimestampMs>,
        ) -> Result<(), workbarn_db::DbError> {
            unimplemented!("not needed")
        }
        async fn update_tools(
            &self,
            _user_id: &str,
            _id: &str,
            _tools: Option<&str>,
        ) -> Result<(), workbarn_db::DbError> {
            unimplemented!("not needed")
        }
    }

    fn make_row(name: &str, enabled: bool) -> McpServerRow {
        McpServerRow {
            id: format!("mcp_{name}"),
            user_id: TEST_USER_ID.to_owned(),
            name: name.to_owned(),
            description: None,
            enabled,
            transport_type: "http".into(),
            transport_config: r#"{"url":"http://127.0.0.1:9999/mcp"}"#.into(),
            tools: None,
            last_test_status: "disconnected".into(),
            last_connected: None,
            original_json: None,
            builtin: false,
            deleted_at: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn test_broadcaster() -> Arc<dyn EventBroadcaster> {
        Arc::new(workbarn_realtime::BroadcastEventBus::new(16))
    }

    #[tokio::test]
    async fn resolve_skips_reserved_team_mcp_name() {
        let repo = MockRepo {
            rows: vec![make_row("docs", true), make_row(TEAM_MCP_SERVER_NAME, true)],
            fail: false,
        };
        let servers = resolve_session_mcp_servers(&repo, TEST_USER_ID, None, "conv-1", test_broadcaster()).await;
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].name, "docs");
    }

    #[tokio::test]
    async fn resolve_skips_disabled_and_builtin_rows() {
        let repo = MockRepo {
            rows: vec![
                make_row("docs", true),
                make_row("off", false),
                McpServerRow {
                    id: "mcp_builtin".into(),
                    user_id: TEST_USER_ID.to_owned(),
                    name: "chrome-devtools".into(),
                    description: None,
                    enabled: true,
                    transport_type: "stdio".into(),
                    transport_config: r#"{"command":"/bin/true","args":[],"env":{}}"#.into(),
                    tools: None,
                    last_test_status: "disconnected".into(),
                    last_connected: None,
                    original_json: None,
                    builtin: true,
                    deleted_at: None,
                    created_at: 0,
                    updated_at: 0,
                },
            ],
            fail: false,
        };
        let servers = resolve_session_mcp_servers(&repo, TEST_USER_ID, None, "conv-1", test_broadcaster()).await;
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0].name, "docs");
    }

    fn snapshot(id: &str, name: &str, url: &str) -> SessionMcpServer {
        SessionMcpServer {
            id: id.to_owned(),
            name: name.to_owned(),
            transport: SessionMcpTransport::Http {
                url: url.to_owned(),
                headers: Default::default(),
            },
        }
    }

    fn url_of(server: &SessionMcpServer) -> &str {
        match &server.transport {
            SessionMcpTransport::Http { url, .. }
            | SessionMcpTransport::Sse { url, .. }
            | SessionMcpTransport::StreamableHttp { url, .. } => url,
            other => panic!("unexpected transport {other:?}"),
        }
    }

    #[tokio::test]
    async fn merge_runs_a_stale_snapshot_with_the_current_connection_config() {
        let repo = MockRepo {
            rows: vec![make_row("mail", true)],
            fail: false,
        };
        let mut resolved = Vec::new();
        let stale = [snapshot("mcp_mail", "mail", "http://old/mcp")];
        merge_session_snapshots(Some(&repo), TEST_USER_ID, "conv-1", &mut resolved, &stale).await;
        assert_eq!(resolved.len(), 1);
        assert_eq!(
            url_of(&resolved[0]),
            "http://127.0.0.1:9999/mcp",
            "live config wins over the snapshot"
        );
    }

    #[tokio::test]
    async fn merge_finds_the_connection_by_name_when_the_id_changed() {
        let repo = MockRepo {
            rows: vec![make_row("mail", true)],
            fail: false,
        };
        let mut resolved = Vec::new();
        let stale = [snapshot("mcp_old_id", "mail", "http://old/mcp")];
        merge_session_snapshots(Some(&repo), TEST_USER_ID, "conv-1", &mut resolved, &stale).await;
        assert_eq!(url_of(&resolved[0]), "http://127.0.0.1:9999/mcp");
    }

    #[tokio::test]
    async fn merge_never_duplicates_a_server_already_resolved() {
        let repo = MockRepo {
            rows: vec![make_row("mail", true)],
            fail: false,
        };
        let mut resolved = resolve_session_mcp_servers(&repo, TEST_USER_ID, None, "conv-1", test_broadcaster()).await;
        let stale = [
            snapshot("mcp_mail", "mail", "http://old/mcp"),
            snapshot("other-id", "mail", "http://old2/mcp"),
        ];
        merge_session_snapshots(Some(&repo), TEST_USER_ID, "conv-1", &mut resolved, &stale).await;
        assert_eq!(resolved.len(), 1, "one server per name");
        assert_eq!(url_of(&resolved[0]), "http://127.0.0.1:9999/mcp");
    }

    #[tokio::test]
    async fn merge_keeps_snapshots_without_a_live_connection() {
        let mut deleted = make_row("gone", true);
        deleted.deleted_at = Some(1);
        let mut builtin = make_row("builtin", true);
        builtin.builtin = true;
        let repo = MockRepo {
            rows: vec![deleted, builtin],
            fail: false,
        };
        let mut resolved = Vec::new();
        let own = [
            snapshot(
                "workbarn-project-memory",
                "workbarn_project_memory",
                "http://memory/mcp",
            ),
            snapshot("mcp_gone", "gone", "http://gone/mcp"),
            snapshot("mcp_builtin", "builtin", "http://builtin/mcp"),
            snapshot("team", TEAM_MCP_SERVER_NAME, "http://team/mcp"),
        ];
        merge_session_snapshots(Some(&repo), TEST_USER_ID, "conv-1", &mut resolved, &own).await;
        let urls: Vec<&str> = resolved.iter().map(url_of).collect();
        assert_eq!(
            urls,
            ["http://memory/mcp", "http://gone/mcp", "http://builtin/mcp"],
            "team name skipped"
        );
    }

    #[tokio::test]
    async fn merge_without_a_repo_keeps_the_snapshot() {
        let mut resolved = Vec::new();
        let own = [snapshot("mcp_mail", "mail", "http://old/mcp")];
        merge_session_snapshots(None, TEST_USER_ID, "conv-1", &mut resolved, &own).await;
        assert_eq!(url_of(&resolved[0]), "http://old/mcp");
    }
}
