//! Workbarn MCP hub routing.
//!
//! Workbarn runs an MCP hub that starts each stdio MCP server ONCE and keeps it running; every
//! conversation's CLI then connects to the hub over local HTTP instead of spawning its own copy of
//! every server (each spawn costs seconds per new conversation). Workbarn passes the hub's base URL
//! in `WORKBARN_MCP_HUB_URL`.
//!
//! Before a claude/codex session starts, its stdio servers are offered to the hub. Servers the hub
//! takes get an HTTP transport; for claude the hub also returns HTTP entries for the stdio servers in
//! the user's own Claude Code config — same name, so they replace claude's own spawned copies. Any
//! failure (no hub, timeout, bad answer) leaves the list untouched: the session starts exactly as
//! before.

use std::collections::HashMap;
use std::time::Duration;

use workbarn_session::{McpServerSpec, McpTransport};
use serde::{Deserialize, Serialize};
use tracing::{debug, warn};

/// Env var with the hub's base URL (`http://127.0.0.1:<port>/<secret>`).
pub const HUB_ENV: &str = "WORKBARN_MCP_HUB_URL";
/// The hub answers from memory; a slow answer means something is wrong, so do not hold up the session.
const ROUTE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Serialize)]
struct RouteRequest<'a> {
    backend: &'a str,
    /// Lets the hub add what this one conversation needs (a team member's project memory).
    conversation: &'a str,
    servers: Vec<RouteServer<'a>>,
}

#[derive(Debug, Serialize)]
struct RouteServer<'a> {
    name: &'a str,
    command: &'a str,
    args: &'a [String],
    env: HashMap<&'a str, &'a str>,
}

#[derive(Debug, Default, Deserialize, PartialEq)]
pub struct RouteResponse {
    /// server name → hub URL for the stdio servers the hub took.
    #[serde(default)]
    pub routes: HashMap<String, String>,
    /// Extra HTTP servers to add (claude: the user's own config servers, by the same name).
    #[serde(default)]
    pub extra: Vec<ExtraServer>,
}

#[derive(Debug, Deserialize, PartialEq)]
pub struct ExtraServer {
    pub name: String,
    pub url: String,
}

/// Applies the hub's answer: routed stdio servers become HTTP; extra servers are appended unless a
/// server of that name is already present (the conversation's own servers win).
pub fn apply_routes(servers: &mut Vec<McpServerSpec>, response: RouteResponse) {
    for server in servers.iter_mut() {
        if !matches!(server.transport, McpTransport::Stdio { .. }) {
            continue;
        }
        if let Some(url) = response.routes.get(&server.name) {
            server.transport = McpTransport::Http { url: url.clone(), headers: Vec::new() };
        }
    }
    for extra in response.extra {
        if servers.iter().any(|server| server.name == extra.name) {
            continue;
        }
        servers.push(McpServerSpec {
            name: extra.name,
            transport: McpTransport::Http { url: extra.url, headers: Vec::new() },
        });
    }
}

/// Routes a claude/codex/antigravity session's stdio MCP servers through the Workbarn hub when one is running.
pub async fn route_through_hub(servers: &mut Vec<McpServerSpec>, backend: &str, conversation: &str) {
    if !matches!(backend, "claude" | "codex" | "antigravity") {
        return;
    }
    let Ok(base) = std::env::var(HUB_ENV) else {
        return;
    };
    let base = base.trim_end_matches('/');
    if base.is_empty() {
        return;
    }
    let request = RouteRequest {
        backend,
        conversation,
        servers: servers
            .iter()
            .filter_map(|server| match &server.transport {
                McpTransport::Stdio { command, args, env } => Some(RouteServer {
                    name: &server.name,
                    command,
                    args,
                    env: env.iter().map(|(key, value)| (key.as_str(), value.as_str())).collect(),
                }),
                _ => None,
            })
            .collect(),
    };
    let client = match reqwest::Client::builder().timeout(ROUTE_TIMEOUT).build() {
        Ok(client) => client,
        Err(error) => {
            warn!(error = %error, "workbarn hub: client build failed; MCP servers start directly");
            return;
        }
    };
    let response = match client.post(format!("{base}/route")).json(&request).send().await {
        Ok(response) if response.status().is_success() => response.json::<RouteResponse>().await,
        Ok(response) => {
            warn!(status = %response.status(), "workbarn hub refused; MCP servers start directly");
            return;
        }
        Err(error) => {
            warn!(error = %error, "workbarn hub unreachable; MCP servers start directly");
            return;
        }
    };
    match response {
        Ok(response) => {
            debug!(routed = response.routes.len(), extra = response.extra.len(), backend, "workbarn hub routes");
            apply_routes(servers, response);
        }
        Err(error) => warn!(error = %error, "workbarn hub answer unreadable; MCP servers start directly"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stdio(name: &str) -> McpServerSpec {
        McpServerSpec {
            name: name.to_string(),
            transport: McpTransport::Stdio { command: "node".into(), args: vec!["s.js".into()], env: Vec::new() },
        }
    }

    #[test]
    fn routed_stdio_servers_become_http_and_extra_servers_are_added_once() {
        let mut servers = vec![
            stdio("workbarn_project_memory"),
            stdio("not-routed"),
            McpServerSpec {
                name: "remote".into(),
                transport: McpTransport::Http { url: "https://x/mcp".into(), headers: Vec::new() },
            },
        ];
        let response = RouteResponse {
            routes: HashMap::from([("workbarn_project_memory".to_string(), "http://127.0.0.1:1/s/m".to_string())]),
            extra: vec![
                ExtraServer { name: "extra-tools".into(), url: "http://127.0.0.1:1/s/q".into() },
                ExtraServer { name: "not-routed".into(), url: "http://127.0.0.1:1/s/dup".into() },
            ],
        };
        apply_routes(&mut servers, response);
        assert_eq!(
            servers[0].transport,
            McpTransport::Http { url: "http://127.0.0.1:1/s/m".into(), headers: Vec::new() }
        );
        assert!(matches!(servers[1].transport, McpTransport::Stdio { .. }), "not routed, not replaced");
        assert_eq!(servers.len(), 4, "extra-tools added; the duplicate name is not");
        assert_eq!(servers[3].name, "extra-tools");
    }

    #[tokio::test]
    async fn without_a_hub_the_servers_are_left_alone() {
        // SAFETY of the test: the variable is only read by this module.
        unsafe { std::env::remove_var(HUB_ENV) };
        let mut servers = vec![stdio("a")];
        route_through_hub(&mut servers, "claude", "conv-1").await;
        assert!(matches!(servers[0].transport, McpTransport::Stdio { .. }));
    }

    #[test]
    fn the_hub_answer_parses_with_missing_fields() {
        let parsed: RouteResponse = serde_json::from_str("{}").unwrap();
        assert_eq!(parsed, RouteResponse::default());
    }
}
