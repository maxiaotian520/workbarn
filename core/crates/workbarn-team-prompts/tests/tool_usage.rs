use std::collections::HashMap;

use workbarn_api_types::{TeamToolDescriptor, TeamToolRole, TeamToolTransport, team_tool_descriptors_for_role};
use workbarn_team_prompts::{
    LeadPromptParams, TeamPromptAgent, TeamPromptRole, TeammatePromptParams, build_lead_prompt, build_teammate_prompt,
};

const LEAD_ONLY_TOOLS: &[&str] = &[
    "team_spawn_agent",
    "team_rename_agent",
    "team_shutdown_agent",
    "team_interrupt_agent",
    "team_clear_agent_context",
];

fn agent(slot_id: &str, name: &str, role: TeamPromptRole) -> TeamPromptAgent {
    TeamPromptAgent {
        slot_id: slot_id.to_owned(),
        name: name.to_owned(),
        role,
        backend: "acp".to_owned(),
        model: "claude".to_owned(),
        status: None,
    }
}

fn lead(transport: TeamToolTransport) -> String {
    let me = agent("lead-1", "Lead", TeamPromptRole::Lead);
    let renamed = HashMap::new();
    build_lead_prompt(&LeadPromptParams {
        agent: &me,
        team_name: "Alpha",
        teammates: &[],
        available_agent_types: &[],
        available_assistants: &[],
        renamed_agents: &renamed,
        team_workspace: None,
        tool_transport: transport,
    })
}

fn teammate(transport: TeamToolTransport) -> String {
    let me = agent("w1", "Worker1", TeamPromptRole::Teammate);
    let leader = agent("lead-1", "Lead", TeamPromptRole::Lead);
    let renamed = HashMap::new();
    build_teammate_prompt(&TeammatePromptParams {
        agent: &me,
        team_name: "Alpha",
        leader: &leader,
        teammates: &[],
        renamed_agents: &renamed,
        team_workspace: None,
        tool_transport: transport,
    })
}

/// Data rows of the single Markdown table in a prompt (header and separator excluded).
fn table_rows(prompt: &str) -> Vec<&str> {
    let rows: Vec<&str> = prompt.lines().filter(|line| line.starts_with("| ")).collect();
    assert!(rows.len() >= 2, "prompt has no table");
    rows[1..]
        .iter()
        .copied()
        .filter(|line| !line.starts_with("| ---"))
        .collect()
}

fn mcp_row(descriptor: &TeamToolDescriptor) -> String {
    format!(
        "| {} | `{}` | {} |",
        descriptor.when, descriptor.name, descriptor.input_summary
    )
}

fn cli_row(descriptor: &TeamToolDescriptor) -> String {
    format!(
        "| {} | `team {}` | `{}` | {} |",
        descriptor.when,
        descriptor.cli_command.join(" "),
        descriptor.name,
        descriptor.input_summary
    )
}

fn assert_table_matches_registry(prompt: &str, role: TeamToolRole, render: fn(&TeamToolDescriptor) -> String) {
    let expected: Vec<String> = team_tool_descriptors_for_role(role).iter().map(render).collect();
    let actual = table_rows(prompt);
    assert_eq!(actual, expected, "table rows must mirror the registry for {role:?}");
}

#[test]
fn lead_mcp_lists_every_tool() {
    let prompt = lead(TeamToolTransport::Mcp);
    let all = team_tool_descriptors_for_role(TeamToolRole::Lead);
    assert_eq!(all.len(), 13);
    let rows = table_rows(&prompt);
    for descriptor in &all {
        let cell = format!("`{}`", descriptor.name);
        assert!(
            rows.iter().any(|row| row.contains(&cell)),
            "missing {}",
            descriptor.name
        );
    }
    assert!(rows.iter().any(|row| row.contains("`team_spawn_agent`")));
    assert!(rows.iter().any(|row| row.contains("`team_interrupt_agent`")));
    assert!(prompt.contains("\"$WORKBARN_HELPER_BIN\" team capabilities"));
    assert_table_matches_registry(&prompt, TeamToolRole::Lead, mcp_row);
}

#[test]
fn teammate_mcp_hides_lead_only_tools() {
    let prompt = teammate(TeamToolTransport::Mcp);
    let rows = table_rows(&prompt);
    assert!(rows.iter().any(|row| row.contains("`team_send_message`")));
    assert!(rows.iter().any(|row| row.contains("`team_read_messages`")));
    for tool in LEAD_ONLY_TOOLS {
        let cell = format!("`{tool}`");
        assert!(!rows.iter().any(|row| row.contains(&cell)), "{tool} must not be listed");
    }
    assert!(prompt.contains("Tools reserved for the lead are not listed here and are not available to you."));
    assert_table_matches_registry(&prompt, TeamToolRole::Teammate, mcp_row);
}

#[test]
fn lead_cli_uses_helper_commands() {
    let prompt = lead(TeamToolTransport::CliAssumed);
    assert!(prompt.contains("\"$WORKBARN_HELPER_BIN\" team"));
    assert!(prompt.contains("`team spawn-agent`"));
    assert!(prompt.contains("`team task create`"));
    assert!(!prompt.contains("MCP tools for ALL team coordination"));
    assert_table_matches_registry(&prompt, TeamToolRole::Lead, cli_row);
}

#[test]
fn teammate_cli_hides_lead_only_commands() {
    let prompt = teammate(TeamToolTransport::CliAssumed);
    assert!(prompt.contains("`team send-message`"));
    assert!(!prompt.contains("team spawn-agent"));
    assert!(!prompt.contains("MCP tools for ALL team coordination"));
    assert_table_matches_registry(&prompt, TeamToolRole::Teammate, cli_row);
}

#[test]
fn mcp_usage_opens_with_canonical_sentence() {
    for prompt in [lead(TeamToolTransport::Mcp), teammate(TeamToolTransport::Mcp)] {
        assert!(
            prompt.contains(
                "## Team Coordination Tools\n\nYou MUST use the `team_*` MCP tools for ALL team coordination."
            )
        );
    }
}
