use std::collections::HashSet;
use std::fmt::Debug;
use std::hash::Hash;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use workbarn_common::{
    AgentKillReason, AgentType, CapabilityOrigin, ConversationSource, ConversationStatus, FileChangeOperation,
    McpServerStatus, McpSource, McpTransportCapabilities, MessagePosition, MessageStatus, MessageType, ProtocolType,
    RemoteAgentAuthType, RemoteAgentProtocol, RemoteAgentStatus, ResolvedBackendCapabilities,
};

const AGENT_TYPES: [(AgentType, &str); 8] = [
    (AgentType::Acp, "acp"),
    (AgentType::OpenclawGateway, "openclaw-gateway"),
    (AgentType::Nanobot, "nanobot"),
    (AgentType::Remote, "remote"),
    (AgentType::LegacyAgent, "legacy_agent"),
    (AgentType::Antigravity, "antigravity"),
    (AgentType::Gemini, "gemini"),
    (AgentType::Codex, "codex"),
];

/// Checks both directions for every value, that no two values share a string,
/// and that an upper-cased form is rejected.
fn assert_wire<T>(pairs: &[(T, &str)])
where
    T: Serialize + DeserializeOwned + Debug + Copy + Eq + Hash,
{
    let mut seen = HashSet::new();
    for (value, wire) in pairs {
        assert_eq!(serde_json::to_string(value).unwrap(), format!("\"{wire}\""));
        assert_eq!(serde_json::to_value(value).unwrap(), Value::String((*wire).to_owned()));

        let parsed: T = serde_json::from_value(Value::String((*wire).to_owned())).unwrap();
        assert_eq!(parsed, *value);
        assert!(seen.insert(parsed), "{wire} is used twice");

        let shouted = serde_json::from_value::<T>(Value::String(wire.to_uppercase()));
        assert!(shouted.is_err(), "{} must be rejected", wire.to_uppercase());
    }
    assert!(serde_json::from_value::<T>(Value::String(String::new())).is_err());
    assert!(serde_json::from_value::<T>(Value::String("no-such-value".to_owned())).is_err());
}

#[test]
fn agent_type_strings() {
    assert_wire(&AGENT_TYPES);
    for (value, wire) in AGENT_TYPES {
        assert_eq!(value.serde_name(), wire);
    }
}

#[test]
fn agent_type_rejects_unknown_strings() {
    for input in ["unknown", "", "ACP", "openclaw_gateway"] {
        let parsed = serde_json::from_value::<AgentType>(Value::String(input.to_owned()));
        assert!(parsed.is_err(), "{input:?} must be rejected");
    }
}

#[test]
fn legacy_agent_accepts_the_spelling_without_underscore_when_reading() {
    let parsed: AgentType = serde_json::from_str("\"legacyagent\"").unwrap();
    assert_eq!(parsed, AgentType::LegacyAgent);
    assert_eq!(serde_json::to_string(&parsed).unwrap(), "\"legacy_agent\"");
    assert_eq!(parsed.serde_name(), "legacy_agent");
}

#[test]
fn conversation_and_message_enum_strings() {
    assert_wire(&[
        (ConversationStatus::Pending, "pending"),
        (ConversationStatus::Running, "running"),
        (ConversationStatus::Finished, "finished"),
    ]);
    assert_wire(&[
        (ConversationSource::Workbarn, "workbarn"),
        (ConversationSource::Telegram, "telegram"),
        (ConversationSource::Lark, "lark"),
        (ConversationSource::Dingtalk, "dingtalk"),
        (ConversationSource::Weixin, "weixin"),
    ]);
    assert_wire(&[
        (MessageType::Text, "text"),
        (MessageType::Tips, "tips"),
        (MessageType::ToolCall, "tool_call"),
        (MessageType::ToolGroup, "tool_group"),
        (MessageType::AgentStatus, "agent_status"),
        (MessageType::Permission, "permission"),
        (MessageType::AcpToolCall, "acp_tool_call"),
        (MessageType::Plan, "plan"),
        (MessageType::Thinking, "thinking"),
        (MessageType::AvailableCommands, "available_commands"),
        (MessageType::SkillSuggest, "skill_suggest"),
        (MessageType::CronTrigger, "cron_trigger"),
    ]);
    assert_wire(&[
        (MessagePosition::Right, "right"),
        (MessagePosition::Left, "left"),
        (MessagePosition::Center, "center"),
        (MessagePosition::Pop, "pop"),
    ]);
    assert_wire(&[
        (MessageStatus::Finish, "finish"),
        (MessageStatus::Pending, "pending"),
        (MessageStatus::Error, "error"),
        (MessageStatus::Work, "work"),
    ]);
}

#[test]
fn provider_and_remote_agent_enum_strings() {
    assert_wire(&[
        (ProtocolType::OpenAI, "openai"),
        (ProtocolType::Anthropic, "anthropic"),
        (ProtocolType::Gemini, "gemini"),
        (ProtocolType::Unknown, "unknown"),
    ]);
    assert_wire(&[
        (RemoteAgentProtocol::OpenClaw, "openclaw"),
        (RemoteAgentProtocol::ZeroClaw, "zeroclaw"),
        (RemoteAgentProtocol::Acp, "acp"),
    ]);
    assert_wire(&[
        (RemoteAgentAuthType::Bearer, "bearer"),
        (RemoteAgentAuthType::Password, "password"),
        (RemoteAgentAuthType::None, "none"),
    ]);
    assert_wire(&[
        (RemoteAgentStatus::Unknown, "unknown"),
        (RemoteAgentStatus::Connected, "connected"),
        (RemoteAgentStatus::Pending, "pending"),
        (RemoteAgentStatus::Error, "error"),
    ]);
}

#[test]
fn kill_reason_file_and_mcp_enum_strings() {
    assert_wire(&[
        (AgentKillReason::IdleTimeout, "idle_timeout"),
        (AgentKillReason::AgentErrorRecovery, "agent_error_recovery"),
        (AgentKillReason::TeamMcpRebuild, "team_mcp_rebuild"),
        (AgentKillReason::TeamContextReset, "team_context_reset"),
        (AgentKillReason::TeamDeleted, "team_deleted"),
        (AgentKillReason::ConversationDeleted, "conversation_deleted"),
        (AgentKillReason::UserCancelTimeout, "user_cancel_timeout"),
        (AgentKillReason::RuntimeRestart, "runtime_restart"),
        (AgentKillReason::RuntimeCapabilityChanged, "runtime_capability_changed"),
        (AgentKillReason::SessionRevoked, "session_revoked"),
        (AgentKillReason::Archived, "archived"),
    ]);
    assert_wire(&[
        (FileChangeOperation::Create, "create"),
        (FileChangeOperation::Modify, "modify"),
        (FileChangeOperation::Delete, "delete"),
    ]);
    assert_wire(&[
        (McpSource::Claude, "claude"),
        (McpSource::Gemini, "gemini"),
        (McpSource::Qwen, "qwen"),
        (McpSource::Codex, "codex"),
        (McpSource::CodeBuddy, "codebuddy"),
        (McpSource::OpenCode, "opencode"),
        (McpSource::Nanobot, "nanobot"),
        (McpSource::Workbarn, "workbarn"),
    ]);
    assert_wire(&[
        (McpServerStatus::Connected, "connected"),
        (McpServerStatus::Disconnected, "disconnected"),
        (McpServerStatus::Error, "error"),
        (McpServerStatus::Testing, "testing"),
    ]);
}

#[test]
fn enums_are_rejected_inside_structs_when_the_string_is_unknown() {
    #[derive(Debug, serde::Deserialize)]
    struct Row {
        #[allow(dead_code)]
        status: ConversationStatus,
    }
    assert!(serde_json::from_str::<Row>(r#"{"status":"running","extra":1}"#).is_ok());
    assert!(serde_json::from_str::<Row>(r#"{"status":"Running"}"#).is_err());
}

// The capability types must stay usable in constant expressions.
const DIRECT: ResolvedBackendCapabilities = ResolvedBackendCapabilities {
    mcp: McpTransportCapabilities {
        stdio: true,
        sse: false,
        streamable_http: true,
    },
    cli_fallback: true,
    origin: CapabilityOrigin::DirectDescriptor,
};
const DIRECT_LABEL: &str = DIRECT.origin.as_str();

#[test]
fn capability_origin_labels_and_defaults() {
    assert_eq!(CapabilityOrigin::DirectDescriptor.as_str(), "direct_descriptor");
    assert_eq!(CapabilityOrigin::InternalDescriptor.as_str(), "internal_descriptor");
    assert_eq!(CapabilityOrigin::AcpHandshake.as_str(), "acp_handshake");
    assert_eq!(CapabilityOrigin::Unknown.as_str(), "unknown");
    assert_eq!(DIRECT_LABEL, "direct_descriptor");

    assert_eq!(CapabilityOrigin::default(), CapabilityOrigin::Unknown);

    let resolved = ResolvedBackendCapabilities::default();
    assert!(!resolved.mcp.stdio && !resolved.mcp.sse && !resolved.mcp.streamable_http);
    assert!(!resolved.cli_fallback);
    assert_eq!(resolved.origin, CapabilityOrigin::Unknown);
    assert_eq!(resolved.mcp, McpTransportCapabilities::default());

    let partial = ResolvedBackendCapabilities {
        cli_fallback: true,
        ..Default::default()
    };
    let copy = partial;
    assert_eq!(copy, partial);
    assert_ne!(copy, DIRECT);
}

#[test]
fn only_acp_and_antigravity_start_new_conversations() {
    for (value, _) in AGENT_TYPES {
        let expected = matches!(value, AgentType::Acp | AgentType::Antigravity);
        assert_eq!(value.supports_new_conversation(), expected, "{value:?}");
        assert_eq!(value.is_deprecated_runtime(), !expected, "{value:?}");
    }
}

#[test]
fn full_auto_mode_depends_on_the_acp_backend_only() {
    let acp = AgentType::Acp;
    assert_eq!(acp.full_auto_mode_id(Some("claude")), "bypassPermissions");
    assert_eq!(acp.full_auto_mode_id(Some("codebuddy")), "bypassPermissions");
    assert_eq!(acp.full_auto_mode_id(Some("codex")), "agent-full-access");
    assert_eq!(acp.full_auto_mode_id(Some("hermes")), "default");
    assert_eq!(acp.full_auto_mode_id(Some("opencode")), "build");
    assert_eq!(acp.full_auto_mode_id(Some("cursor")), "agent");
    assert_eq!(acp.full_auto_mode_id(Some("gemini")), "yolo");
    assert_eq!(acp.full_auto_mode_id(Some("Claude")), "yolo");
    assert_eq!(acp.full_auto_mode_id(Some("")), "yolo");
    assert_eq!(acp.full_auto_mode_id(None), "yolo");

    assert_eq!(AgentType::Antigravity.full_auto_mode_id(None), "yolo");
    assert_eq!(AgentType::Antigravity.full_auto_mode_id(Some("antigravity")), "yolo");

    for value in [
        AgentType::Remote,
        AgentType::LegacyAgent,
        AgentType::Gemini,
        AgentType::Codex,
        AgentType::Nanobot,
        AgentType::OpenclawGateway,
        AgentType::Antigravity,
    ] {
        for backend in [None, Some("claude"), Some("codex"), Some("hermes"), Some("cursor")] {
            assert_eq!(value.full_auto_mode_id(backend), "yolo", "{value:?} with {backend:?}");
        }
    }
}

#[test]
fn only_antigravity_scans_a_native_skills_directory() {
    for (value, _) in AGENT_TYPES {
        let expected: Option<&[&str]> = match value {
            AgentType::Antigravity => Some(&[".agents/skills"]),
            _ => None,
        };
        assert_eq!(value.native_skills_dirs(), expected, "{value:?}");
    }
}
