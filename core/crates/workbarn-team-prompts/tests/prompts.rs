use std::collections::HashMap;

use workbarn_api_types::TeamToolTransport;
use workbarn_team_prompts::{
    AvailableAssistant, LeadPromptParams, TeamPromptAgent, TeamPromptRole, TeammatePromptParams, build_lead_prompt,
    build_teammate_prompt,
};

fn agent(slot_id: &str, name: &str, role: TeamPromptRole) -> TeamPromptAgent {
    TeamPromptAgent {
        slot_id: slot_id.to_owned(),
        name: name.to_owned(),
        role,
        backend: "acp".to_owned(),
        model: "claude".to_owned(),
        status: Some("idle".to_owned()),
    }
}

fn lead_prompt_with(
    lead: &TeamPromptAgent,
    teammates: &[TeamPromptAgent],
    assistants: &[AvailableAssistant],
    workspace: Option<&str>,
    transport: TeamToolTransport,
) -> String {
    let renamed = HashMap::new();
    build_lead_prompt(&LeadPromptParams {
        agent: lead,
        team_name: "Alpha",
        teammates,
        available_agent_types: &[],
        available_assistants: assistants,
        renamed_agents: &renamed,
        team_workspace: workspace,
        tool_transport: transport,
    })
}

fn lead_prompt(workspace: Option<&str>) -> String {
    let lead = agent("lead-1", "Lead", TeamPromptRole::Lead);
    lead_prompt_with(&lead, &[], &[], workspace, TeamToolTransport::Mcp)
}

fn teammate_prompt(team_name: &str, workspace: Option<&str>) -> String {
    teammate_prompt_with(team_name, workspace, TeamToolTransport::Mcp)
}

fn teammate_prompt_with(team_name: &str, workspace: Option<&str>, transport: TeamToolTransport) -> String {
    let worker = agent("w1", "Worker1", TeamPromptRole::Teammate);
    let lead = agent("lead-1", "Lead", TeamPromptRole::Lead);
    let others = vec![agent("w2", "Worker2", TeamPromptRole::Teammate)];
    let renamed = HashMap::new();
    build_teammate_prompt(&TeammatePromptParams {
        agent: &worker,
        team_name,
        leader: &lead,
        teammates: &others,
        renamed_agents: &renamed,
        team_workspace: workspace,
        tool_transport: transport,
    })
}

fn word_creator() -> AvailableAssistant {
    AvailableAssistant {
        assistant_id: "word-creator".to_owned(),
        name: "Word Creator".to_owned(),
        backend: "claude".to_owned(),
        description: "Drafts Word documents".to_owned(),
        skills: vec!["docx".to_owned()],
    }
}

const LEAD_REQUIRED: &[&str] = &[
    "## Team Governance",
    "Name: Lead",
    "Slot ID: lead-1",
    "Role: lead",
    "## Conversation Style",
    "## Workflow",
    "## Assistant Selection Guidelines",
    "## Teammate Idle State",
    "## Sequencing Dependent Work",
    "## Shutting Down Teammates",
    "## Important Rules",
    "reply warmly and naturally",
    "FIRST call `team_members`",
    "call `team_list_assistants`",
    "End your turn after the proposal",
    "Wait for explicit confirmation before using team_spawn_agent",
    "Break the work into tasks",
    "assigning a task to a teammate",
    "automatically notifies and wakes",
    "When teammates report back",
    "Do not pass a model to `team_spawn_agent`",
    "dependency",
    "Call `team_read_messages` once before you finish your turn",
    "`since_message_id`",
    "`content_truncated: true`",
    "team_members",
    "team_send_message",
    "team_spawn_agent",
    "team_task_create",
    "team_task_list",
    "team_rename_agent",
    "team_shutdown_agent",
    "team_list_assistants",
];

const LEAD_FORBIDDEN: &[&str] = &[
    "## Your Teammates",
    "(no teammates yet",
    "- Lead (",
    "- Alice (",
    "- Bob (",
    "- Worker1 (acp, status:",
    "## Available Assistants for Spawning",
    "- `word-creator` (Word Creator) — Drafts Word documents",
    "team_list_models",
    "assistant or backend",
    "Available Generic Backends",
    "${",
];

const TEAMMATE_REQUIRED: &[&str] = &[
    "## Team Governance",
    "Name: Worker1",
    "Slot ID: w1",
    "Role: teammate",
    "Team: Project Falcon",
    "Leader: Lead",
    "lead-1",
    "## Team Coordination Tools",
    "## How to Work",
    "You MUST use the `team_*` MCP tools for ALL team coordination.",
    "Use team_send_message to report results to the leader",
    "Call `team_read_messages` once before you finish your turn",
    "`next_since_message_id`",
    "shutdown_request",
    "shutdown_approved",
    "STOP GENERATING",
    "team_send_message",
    "team_task_update",
];

const TEAMMATE_FORBIDDEN: &[&str] = &[
    "Teammates:",
    "You execute tasks assigned by the Lead Agent. Focus on completing your assigned work thoroughly and reporting back.",
];

#[test]
fn lead_prompt_starts_with_governance_and_has_required_text() {
    let prompt = lead_prompt(None);
    assert!(prompt.starts_with("## Team Governance"));
    for needle in LEAD_REQUIRED {
        assert!(prompt.contains(needle), "lead prompt missing {needle:?}");
    }
    assert!(prompt.to_lowercase().contains("first team turn"));
    for needle in LEAD_FORBIDDEN {
        assert!(!prompt.contains(needle), "lead prompt must not contain {needle:?}");
    }
}

#[test]
fn lead_prompt_ignores_roster_and_assistant_catalog() {
    let lead = agent("lead-1", "Lead", TeamPromptRole::Lead);
    let bare = lead_prompt_with(&lead, &[], &[], None, TeamToolTransport::Mcp);

    let teammates = vec![
        agent("a-1", "Alice", TeamPromptRole::Teammate),
        agent("b-1", "Bob", TeamPromptRole::Teammate),
    ];
    let assistants = vec![word_creator()];
    let full = lead_prompt_with(&lead, &teammates, &assistants, None, TeamToolTransport::Mcp);

    assert_eq!(bare.as_bytes(), full.as_bytes());
    for needle in LEAD_FORBIDDEN {
        assert!(!full.contains(needle), "lead prompt must not contain {needle:?}");
    }
}

#[test]
fn teammate_prompt_has_required_text() {
    let prompt = teammate_prompt("Project Falcon", None);
    assert!(prompt.starts_with("## Team Governance"));
    for needle in TEAMMATE_REQUIRED {
        assert!(prompt.contains(needle), "teammate prompt missing {needle:?}");
    }
    assert!(prompt.contains("Leader: Lead (slot_id: lead-1)"));
    for needle in TEAMMATE_FORBIDDEN {
        assert!(!prompt.contains(needle), "teammate prompt must not contain {needle:?}");
    }
    // The roster is never rendered.
    assert!(!prompt.contains("Worker2"));
}

#[test]
fn workspace_section_follows_team_workspace() {
    let lead_with = lead_prompt(Some("/work/team"));
    let mate_with = teammate_prompt("Alpha", Some("/work/team"));
    assert!(lead_with.contains("`/work/team`"));
    assert!(mate_with.contains("`/work/team`"));

    let lead_without = lead_prompt(None);
    let mate_without = teammate_prompt("Alpha", None);
    for prompt in [&lead_without, &mate_without] {
        assert!(!prompt.contains("/work/team"));
        assert!(!prompt.to_lowercase().contains("workspace"));
    }
}

#[test]
fn prompts_have_no_template_placeholders() {
    let lead = agent("lead-1", "Lead", TeamPromptRole::Lead);
    for transport in [TeamToolTransport::Mcp, TeamToolTransport::CliAssumed] {
        for workspace in [None, Some("/work/team")] {
            let lead_text = lead_prompt_with(&lead, &[], &[], workspace, transport);
            let mate_text = teammate_prompt_with("Alpha", workspace, transport);
            for prompt in [lead_text, mate_text] {
                assert!(!prompt.contains("{{"));
                assert!(!prompt.contains("}}"));
                assert!(!prompt.contains("${"));
            }
        }
    }
}

#[test]
fn prompts_are_deterministic() {
    assert_eq!(lead_prompt(Some("/w")), lead_prompt(Some("/w")));
    assert_eq!(teammate_prompt("Alpha", None), teammate_prompt("Alpha", None));
}

#[test]
fn values_are_inserted_verbatim() {
    let lead = agent("", "Ann <\"&\">", TeamPromptRole::Lead);
    let prompt = lead_prompt_with(&lead, &[], &[], Some("C:\\work dir\\$x"), TeamToolTransport::Mcp);
    assert!(prompt.contains("Name: Ann <\"&\">\n"));
    assert!(prompt.contains("Slot ID: \n"));
    assert!(prompt.contains("`C:\\work dir\\$x`"));

    let mate = teammate_prompt("", None);
    assert!(mate.contains("Team: \n"));
}

#[test]
fn shutdown_protocol_strings_match_program_parsing() {
    let prompt = teammate_prompt("Alpha", None);
    assert!(prompt.contains("`shutdown_approved`"));
    assert!(prompt.contains("`shutdown_rejected: <reason>`"));

    let lead = lead_prompt(None);
    assert!(lead.contains("`idle_notification`"));
    assert!(lead.contains("[SYSTEM NOTE"));
}

#[test]
fn available_assistant_serializes_with_field_names() {
    let value = serde_json::to_value(word_creator()).expect("serialize");
    let object = value.as_object().expect("object");
    let mut keys: Vec<_> = object.keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["assistant_id", "backend", "description", "name", "skills"]);
    assert_eq!(value["assistant_id"], "word-creator");
    assert_eq!(value["skills"], serde_json::json!(["docx"]));
}
