//! Role prompts for team mode.
//!
//! Every team agent receives a role prompt on its first wake-up: the shared
//! team governance rules followed by a lead or teammate body that embeds the
//! team tool usage guide for the agent's role and tool transport. All
//! functions here are pure.

mod governance;
mod lead;
mod teammate;
mod tool_usage;
pub mod tools;
mod types;

pub use lead::build_lead_prompt;
pub use teammate::build_teammate_prompt;
pub use types::{
    AvailableAgentType, AvailableAssistant, LeadPromptParams, TeamPromptAgent, TeamPromptRole, TeammatePromptParams,
};
