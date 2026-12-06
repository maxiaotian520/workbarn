//! Enums whose string form is shared by HTTP/WebSocket JSON and database TEXT
//! columns. The strings are a contract: changing one breaks stored rows and
//! the frontend.

use serde::{Deserialize, Serialize};

/// Declares an enum together with the exact string of every value, so the
/// serde form and any name accessor come from a single table.
///
/// `Value = "wire" | "alias"` also accepts `alias` when deserializing.
/// A trailing `names: <fn>;` adds a method returning the wire string.
macro_rules! wire_enum {
    (
        $(#[$meta:meta])*
        pub enum $name:ident {
            $($(#[$vmeta:meta])* $variant:ident = $wire:literal $(| $alias:literal)*),+ $(,)?
        }
        $(names: $(#[$fmeta:meta])* $names_fn:ident;)?
    ) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        pub enum $name {
            $(
                $(#[$vmeta])*
                #[serde(rename = $wire $(, alias = $alias)*)]
                $variant,
            )+
        }

        wire_enum!(@names $name { $($variant = $wire),+ } $($(#[$fmeta])* $names_fn)?);
    };
    (@names $name:ident { $($variant:ident = $wire:literal),+ }) => {};
    (@names $name:ident { $($variant:ident = $wire:literal),+ } $(#[$fmeta:meta])* $names_fn:ident) => {
        impl $name {
            $(#[$fmeta])*
            pub fn $names_fn(&self) -> &'static str {
                match self {
                    $(Self::$variant => $wire,)+
                }
            }
        }
    };
}

wire_enum! {
    /// How a conversation's agent is driven.
    pub enum AgentType {
        /// Any agent spoken to over ACP; the vendor lives in a separate backend field.
        Acp = "acp",
        OpenclawGateway = "openclaw-gateway",
        Nanobot = "nanobot",
        Remote = "remote",
        /// Retired built-in engine, kept so old records still load.
        LegacyAgent = "legacy_agent" | "legacyagent",
        /// Drives the `agy` command line directly, not ACP.
        Antigravity = "antigravity",
        /// Old records only; new Gemini conversations are `Acp` with a backend.
        Gemini = "gemini",
        /// Old records only; new Codex conversations are `Acp` with a backend.
        Codex = "codex",
    }
    names:
    /// The string this value is serialized as.
    serde_name;
}

impl AgentType {
    /// Whether new conversations may be started with this type.
    pub fn supports_new_conversation(&self) -> bool {
        matches!(self, Self::Acp | Self::Antigravity)
    }

    /// Whether conversations of this type are read-only leftovers.
    pub fn is_deprecated_runtime(&self) -> bool {
        !self.supports_new_conversation()
    }

    /// Directories, relative to the workspace, that the agent's own command
    /// line scans for skills.
    pub fn native_skills_dirs(&self) -> Option<&'static [&'static str]> {
        match self {
            Self::Antigravity => Some(&[".agents/skills"]),
            _ => None,
        }
    }

    /// The id of the mode that runs without asking for confirmation.
    ///
    /// Only ACP agents differ by `backend`; every other type answers `yolo`,
    /// which for some of them is a marker the backend interprets itself.
    pub fn full_auto_mode_id(&self, backend: Option<&str>) -> &'static str {
        const DEFAULT_MODE: &str = "yolo";
        if !matches!(self, Self::Acp) {
            return DEFAULT_MODE;
        }
        match backend {
            Some("claude" | "codebuddy") => "bypassPermissions",
            Some("codex") => "agent-full-access",
            Some("hermes") => "default",
            Some("opencode") => "build",
            Some("cursor") => "agent",
            _ => DEFAULT_MODE,
        }
    }
}

wire_enum! {
    pub enum ConversationStatus {
        Pending = "pending",
        Running = "running",
        Finished = "finished",
    }
}

wire_enum! {
    /// Where a conversation was started from.
    pub enum ConversationSource {
        Workbarn = "workbarn",
        Telegram = "telegram",
        Lark = "lark",
        Dingtalk = "dingtalk",
        Weixin = "weixin",
    }
}

wire_enum! {
    pub enum MessageType {
        Text = "text",
        Tips = "tips",
        ToolCall = "tool_call",
        ToolGroup = "tool_group",
        AgentStatus = "agent_status",
        Permission = "permission",
        AcpToolCall = "acp_tool_call",
        Plan = "plan",
        Thinking = "thinking",
        AvailableCommands = "available_commands",
        SkillSuggest = "skill_suggest",
        CronTrigger = "cron_trigger",
    }
}

wire_enum! {
    pub enum MessagePosition {
        Right = "right",
        Left = "left",
        Center = "center",
        Pop = "pop",
    }
}

wire_enum! {
    pub enum MessageStatus {
        Finish = "finish",
        Pending = "pending",
        Error = "error",
        Work = "work",
    }
}

wire_enum! {
    /// The API dialect a model provider speaks.
    pub enum ProtocolType {
        OpenAI = "openai",
        Anthropic = "anthropic",
        Gemini = "gemini",
        Unknown = "unknown",
    }
}

wire_enum! {
    pub enum RemoteAgentProtocol {
        OpenClaw = "openclaw",
        ZeroClaw = "zeroclaw",
        Acp = "acp",
    }
}

wire_enum! {
    pub enum RemoteAgentAuthType {
        Bearer = "bearer",
        Password = "password",
        None = "none",
    }
}

wire_enum! {
    pub enum RemoteAgentStatus {
        Unknown = "unknown",
        Connected = "connected",
        Pending = "pending",
        Error = "error",
    }
}

wire_enum! {
    /// Why an agent process was stopped.
    pub enum AgentKillReason {
        /// Reclaimed after sitting idle for too long.
        IdleTimeout = "idle_timeout",
        /// A turn ended with a fatal error; the task is replaced before the
        /// next send. The conversation is kept.
        AgentErrorRecovery = "agent_error_recovery",
        /// The process is rebuilt to pick up a new team MCP configuration.
        TeamMcpRebuild = "team_mcp_rebuild",
        /// A team member's backend session anchor was cleared. History is kept.
        TeamContextReset = "team_context_reset",
        /// The owning team was deleted.
        TeamDeleted = "team_deleted",
        /// The conversation was deleted, so nothing may emit events for it.
        ConversationDeleted = "conversation_deleted",
        /// The user's cancel was accepted but the agent did not stop in time.
        /// To the user this is an ordinary cancel.
        UserCancelTimeout = "user_cancel_timeout",
        /// The user asked for a runtime restart; the running turn is cancelled
        /// without reporting an error.
        RuntimeRestart = "runtime_restart",
        /// Required runtime capabilities changed; rebuilt before the next turn.
        RuntimeCapabilityChanged = "runtime_capability_changed",
        /// The user's login session was revoked.
        SessionRevoked = "session_revoked",
        /// The conversation or its team was archived. History is kept and the
        /// agent cold-starts after unarchiving.
        Archived = "archived",
    }
}

wire_enum! {
    pub enum FileChangeOperation {
        Create = "create",
        Modify = "modify",
        Delete = "delete",
    }
}

wire_enum! {
    /// Which tool's configuration an MCP server entry came from.
    pub enum McpSource {
        Claude = "claude",
        Gemini = "gemini",
        Qwen = "qwen",
        Codex = "codex",
        CodeBuddy = "codebuddy",
        OpenCode = "opencode",
        Nanobot = "nanobot",
        Workbarn = "workbarn",
    }
}

wire_enum! {
    pub enum McpServerStatus {
        Connected = "connected",
        Disconnected = "disconnected",
        Error = "error",
        Testing = "testing",
    }
}
