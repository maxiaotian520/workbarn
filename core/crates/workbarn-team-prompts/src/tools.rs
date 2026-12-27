//! Thin view over the shared team tool registry.

use workbarn_api_types::{TeamToolName, team_tool_descriptors};

/// Name and description of one team tool.
#[derive(Debug, Clone)]
pub struct TeamToolSpec {
    pub name: &'static str,
    pub description: String,
}

/// List every team tool from the shared registry, in registry order.
///
/// # Panics
///
/// Panics if the registry contains a name that [`TeamToolName::parse`] does
/// not recognize, which would be a programming error in the registry.
pub fn team_tool_specs() -> Vec<TeamToolSpec> {
    team_tool_descriptors()
        .into_iter()
        .map(|descriptor| {
            let name = TeamToolName::parse(&descriptor.name)
                .unwrap_or_else(|| panic!("unknown team tool in registry: {}", descriptor.name))
                .as_str();
            TeamToolSpec {
                name,
                description: descriptor.description,
            }
        })
        .collect()
}
