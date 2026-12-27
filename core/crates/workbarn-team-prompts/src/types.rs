use std::collections::HashMap;

use serde::Serialize;
use workbarn_api_types::TeamToolTransport;

/// Role of an agent inside a team.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamPromptRole {
    Lead,
    Teammate,
}

/// A team member as seen by the prompt builders.
#[derive(Debug, Clone)]
pub struct TeamPromptAgent {
    pub slot_id: String,
    pub name: String,
    pub role: TeamPromptRole,
    pub backend: String,
    pub model: String,
    pub status: Option<String>,
}

/// A generic agent backend that could be spawned.
#[derive(Debug, Clone)]
pub struct AvailableAgentType {
    pub agent_type: String,
    pub display_name: String,
}

/// An assistant the lead may spawn as a teammate.
///
/// Serialized as-is in the `team_list_assistants` tool result, so field names
/// are part of the contract with the model.
#[derive(Debug, Clone, Serialize)]
pub struct AvailableAssistant {
    pub assistant_id: String,
    pub name: String,
    pub backend: String,
    pub description: String,
    pub skills: Vec<String>,
}

/// Inputs for [`crate::build_lead_prompt`].
///
/// The roster, rename map, agent types and assistant catalog are accepted for
/// interface stability but intentionally not rendered: the lead must query
/// them live through the team tools.
pub struct LeadPromptParams<'a> {
    pub agent: &'a TeamPromptAgent,
    pub team_name: &'a str,
    pub teammates: &'a [TeamPromptAgent],
    pub available_agent_types: &'a [AvailableAgentType],
    pub available_assistants: &'a [AvailableAssistant],
    pub renamed_agents: &'a HashMap<String, String>,
    pub team_workspace: Option<&'a str>,
    pub tool_transport: TeamToolTransport,
}

/// Inputs for [`crate::build_teammate_prompt`].
///
/// The roster and rename map are accepted for interface stability but not
/// rendered: teammates query them live through `team_members`.
pub struct TeammatePromptParams<'a> {
    pub agent: &'a TeamPromptAgent,
    pub team_name: &'a str,
    pub leader: &'a TeamPromptAgent,
    pub teammates: &'a [TeamPromptAgent],
    pub renamed_agents: &'a HashMap<String, String>,
    pub team_workspace: Option<&'a str>,
    pub tool_transport: TeamToolTransport,
}
