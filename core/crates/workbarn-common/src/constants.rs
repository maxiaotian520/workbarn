//! Workspace-wide constants and team-mode capability checks.

use serde_json::Value;

// Markers embedded in message text.
pub const WORKBARN_FILES_MARKER: &str = "[[WORKBARN_FILES]]";
pub const WORKBARN_SESSIONS_MARKER: &str = "[[WORKBARN_SESSIONS]]";
pub const WORKBARN_SESSIONS_END_MARKER: &str = "[[/WORKBARN_SESSIONS]]";
pub const WORKBARN_SESSION_MESSAGE_MARKER: &str = "[[WORKBARN_SESSION_MESSAGE]]";
pub const WORKBARN_SESSION_MESSAGE_END_MARKER: &str = "[[/WORKBARN_SESSION_MESSAGE]]";

// Cookies and headers. Already-issued cookies depend on these values.
pub const COOKIE_NAME: &str = "workbarn-session";
pub const COOKIE_MAX_AGE_DAYS: u32 = 30;
pub const CSRF_COOKIE_NAME: &str = "workbarn-csrf-token";
pub const CSRF_HEADER_NAME: &str = "x-csrf-token";
pub const REFRESH_COOKIE_NAME: &str = "workbarn-refresh";
pub const REFRESH_COOKIE_PATH: &str = "/api/auth/refresh";
pub const REFRESH_COOKIE_MAX_AGE_DAYS: u32 = 30;

pub const DEFAULT_HOST: &str = "127.0.0.1";
pub const DEFAULT_PORT: u16 = 25808;
/// Upper bound for ordinary request bodies.
pub const BODY_LIMIT: usize = 10 * 1024 * 1024;
/// Upper bound for file uploads.
pub const UPLOAD_MAX_SIZE: usize = 30 * 1024 * 1024;

/// Top-level keys that may hold an agent's MCP capabilities, in lookup order.
const MCP_CAPABILITY_KEYS: [&str; 3] = ["mcp_capabilities", "mcpCapabilities", "mcp"];
/// Optional MCP transports. stdio is mandatory in the protocol and therefore
/// never announced, so only these prove the agent really speaks MCP.
const OPTIONAL_MCP_TRANSPORTS: [&str; 2] = ["http", "sse"];
/// Top-level flags that switch shell access off when set to `false`.
const SHELL_FLAGS: [&str; 6] = [
    "shell",
    "cli",
    "supports_shell",
    "supportsShell",
    "supports_cli",
    "supportsCli",
];
const EXECUTION_KEY: &str = "execution";
const EXECUTION_SHELL_FLAGS: [&str; 2] = ["shell", "cli"];

/// Whether an agent can take part in a team at all: either through team MCP
/// or by falling back to a command-line tool.
pub fn is_team_capable(backend: &str, agent_capabilities: Option<&Value>) -> bool {
    if backend.trim().is_empty() {
        return false;
    }
    supports_team_mcp(backend, agent_capabilities) || supports_team_cli_fallback(agent_capabilities)
}

/// Whether the agent's handshake announced an optional MCP transport.
///
/// The first capability key that is present decides, even if its value is
/// `null`. The backend name plays no part.
pub fn supports_team_mcp(_backend: &str, agent_capabilities: Option<&Value>) -> bool {
    let Some(mcp) = agent_capabilities.and_then(|caps| MCP_CAPABILITY_KEYS.iter().find_map(|key| caps.get(key))) else {
        return false;
    };
    OPTIONAL_MCP_TRANSPORTS
        .iter()
        .any(|transport| is_bool(mcp.get(transport), true))
}

/// Whether the agent may run shell commands. Assumed unless a known flag is
/// explicitly `false`; missing or non-boolean flags do not count.
pub fn supports_team_cli_fallback(agent_capabilities: Option<&Value>) -> bool {
    let Some(caps) = agent_capabilities else {
        return true;
    };
    let execution = caps.get(EXECUTION_KEY);
    let switched_off = SHELL_FLAGS.iter().any(|flag| is_bool(caps.get(flag), false))
        || EXECUTION_SHELL_FLAGS
            .iter()
            .any(|flag| is_bool(execution.and_then(|section| section.get(flag)), false));
    !switched_off
}

fn is_bool(value: Option<&Value>, expected: bool) -> bool {
    value.and_then(Value::as_bool) == Some(expected)
}
