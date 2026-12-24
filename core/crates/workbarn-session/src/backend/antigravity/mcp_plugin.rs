//! Hands a conversation's MCP servers to agy as a plugin.
//!
//! agy has no `--mcp-config`. It reads `mcp_config.json` from its global config, which is the user's own, and from
//! the `.agents/plugins/<name>/` of every workspace directory, `--add-dir` ones included (measured on 1.6.4, where it
//! also waits for servers that need 9 seconds to start). So each turn gets a private directory holding one plugin:
//! nothing is written into the user's workspace or into `~/.gemini`. The file can carry credentials, so the directory
//! is readable by the user only and is deleted when the turn's process has ended.

use std::path::Path;
use std::time::Duration;

use serde_json::{Map, Value, json};
use tempfile::TempDir;

use crate::backend::{McpServerSpec, McpTransport};

/// agy names a plugin's server `<plugin>_<server>`, hence the short name.
const PLUGIN_NAME: &str = "wb";
const DIR_PREFIX: &str = "workbarn-agy-";
/// Longer than any turn can last (`argv::PRINT_TIMEOUT`), so an older directory was left by a crash.
const ABANDONED_AFTER: Duration = Duration::from_secs(2 * 60 * 60);

/// The configured name of a server that agy reports with this plugin's prefix; other names are returned as they are.
pub(crate) fn server_name(reported: &str) -> &str {
    reported
        .strip_prefix(PLUGIN_NAME)
        .and_then(|rest| rest.strip_prefix('_'))
        .unwrap_or(reported)
}

fn config(servers: &[McpServerSpec]) -> Value {
    let pairs = |pairs: &[(String, String)]| -> Map<String, Value> {
        pairs.iter().map(|(k, v)| (k.clone(), json!(v))).collect()
    };
    let mut map = Map::new();
    for server in servers {
        let entry = match &server.transport {
            McpTransport::Stdio { command, args, env } => json!({"command": command, "args": args, "env": pairs(env)}),
            McpTransport::Http { url, headers } => json!({"serverUrl": url, "headers": pairs(headers)}),
            McpTransport::Sse { .. } => {
                tracing::warn!(backend = "antigravity", server = %server.name, "skipping unsupported SSE MCP server");
                continue;
            }
        };
        map.insert(server.name.clone(), entry);
    }
    Value::Object(map)
}

/// Write the plugin; the returned directory goes to `--add-dir` and must outlive the turn's process.
pub(crate) fn write(servers: &[McpServerSpec]) -> std::io::Result<Option<TempDir>> {
    write_in(&std::env::temp_dir(), servers)
}

fn write_in(parent: &Path, servers: &[McpServerSpec]) -> std::io::Result<Option<TempDir>> {
    let servers = config(servers);
    if servers.as_object().is_none_or(Map::is_empty) {
        return Ok(None);
    }
    remove_abandoned(parent, ABANDONED_AFTER);
    let root = tempfile::Builder::new().prefix(DIR_PREFIX).tempdir_in(parent)?;
    let plugin = root.path().join(".agents").join("plugins").join(PLUGIN_NAME);
    std::fs::create_dir_all(&plugin)?;
    std::fs::write(plugin.join("plugin.json"), json!({"name": PLUGIN_NAME}).to_string())?;
    std::fs::write(
        plugin.join("mcp_config.json"),
        json!({"mcpServers": servers}).to_string(),
    )?;
    Ok(Some(root))
}

fn remove_abandoned(parent: &Path, age: Duration) {
    for entry in std::fs::read_dir(parent).into_iter().flatten().flatten() {
        let ours = entry.file_name().to_string_lossy().starts_with(DIR_PREFIX);
        let old = || {
            entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| t.elapsed().is_ok_and(|e| e >= age))
        };
        if ours && old() {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(name: &str, transport: McpTransport) -> McpServerSpec {
        McpServerSpec {
            name: name.into(),
            transport,
        }
    }

    #[test]
    fn stdio_and_http_servers_are_written_and_vanish_with_the_guard() {
        let parent = tempfile::tempdir().unwrap();
        let servers = [
            server(
                "files",
                McpTransport::Stdio {
                    command: "node".into(),
                    args: vec!["s.js".into()],
                    env: vec![("K".into(), "V".into())],
                },
            ),
            server(
                "remote",
                McpTransport::Http {
                    url: "https://example.com/mcp".into(),
                    headers: vec![("Authorization".into(), "Bearer t".into())],
                },
            ),
        ];
        let guard = write_in(parent.path(), &servers).unwrap().expect("a plugin");
        let plugin = guard.path().join(".agents/plugins/wb");
        let read =
            |name: &str| -> Value { serde_json::from_slice(&std::fs::read(plugin.join(name)).unwrap()).unwrap() };
        assert_eq!(read("plugin.json")["name"], "wb");
        assert_eq!(
            read("mcp_config.json")["mcpServers"],
            json!({
                "files": {"command": "node", "args": ["s.js"], "env": {"K": "V"}},
                "remote": {"serverUrl": "https://example.com/mcp", "headers": {"Authorization": "Bearer t"}},
            })
        );
        let path = guard.path().to_owned();
        drop(guard);
        assert!(!path.exists(), "the file can hold credentials and must not stay behind");
    }

    #[test]
    fn nothing_is_written_without_a_usable_server() {
        let parent = tempfile::tempdir().unwrap();
        let sse = server(
            "old",
            McpTransport::Sse {
                url: "https://example.com/sse".into(),
                headers: Vec::new(),
            },
        );
        assert!(write_in(parent.path(), &[]).unwrap().is_none());
        assert!(write_in(parent.path(), &[sse]).unwrap().is_none());
        assert_eq!(std::fs::read_dir(parent.path()).unwrap().count(), 0);
    }

    #[test]
    fn only_our_own_old_directories_are_removed() {
        let parent = tempfile::tempdir().unwrap();
        for name in ["workbarn-agy-left", "someone-else"] {
            std::fs::create_dir(parent.path().join(name)).unwrap();
        }
        remove_abandoned(parent.path(), ABANDONED_AFTER);
        assert!(
            parent.path().join("workbarn-agy-left").exists(),
            "a running turn's directory must stay"
        );
        remove_abandoned(parent.path(), Duration::ZERO);
        assert!(!parent.path().join("workbarn-agy-left").exists());
        assert!(parent.path().join("someone-else").exists());
    }

    #[test]
    fn the_plugin_prefix_is_taken_off_once() {
        assert_eq!(server_name("wb_workbarn_project_memory"), "workbarn_project_memory");
        assert_eq!(server_name("wb_wb_x"), "wb_x");
        assert_eq!(server_name("wbx"), "wbx");
        assert_eq!(server_name("other"), "other");
    }
}
