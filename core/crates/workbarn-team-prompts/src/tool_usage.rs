use workbarn_api_types::{TeamToolDescriptor, TeamToolRole, TeamToolTransport, team_tool_descriptors_for_role};

const MCP_INTRO: &str = "\
You MUST use the `team_*` MCP tools for ALL team coordination.
Your platform may also offer built-in tools with similar names (for messaging, tasks, or \
sub-agents). Do not use them for team work; always use the `team_*` MCP versions.
Every argument that refers to an agent takes that agent's `slot_id`.
If a single call fails because of invalid arguments, a schema mismatch, or a role or \
permission restriction, run `\"$WORKBARN_HELPER_BIN\" team capabilities` or \
`\"$WORKBARN_HELPER_BIN\" team help` to review the team tool contract, correct the \
arguments, and retry the MCP call.
If the `team_*` MCP tools are unavailable, missing, or disconnected, or a call still fails \
after correction, fall back to the command line (`\"$WORKBARN_HELPER_BIN\" team ...`) and \
keep coordinating.
For exact argument schemas, run `\"$WORKBARN_HELPER_BIN\" team capabilities`.";

const CLI_INTRO: &str = "\
You MUST use the team command line for ALL team coordination: `\"$WORKBARN_HELPER_BIN\" team ...`.
Run `\"$WORKBARN_HELPER_BIN\" team capabilities` whenever you need command names, the stdin \
JSON shape, required fields, enum values, permissions, examples, or what an error means. Run \
`\"$WORKBARN_HELPER_BIN\" team help` for a short human-readable guide.
Never guess a `team_id`, `slot_id`, role, permission, or internal token.
You are working through the command line; do not claim that you used an MCP tool.
Arguments that refer to an agent take its `slot_id`, taken from this prompt or from the \
output of `team context` or `team members`.
If a command reports an error such as `schema_validation_failed`, `unknown_tool`, or \
`permission_denied`, check `team capabilities` or `team help`, correct the input, and retry \
at most once.
For exact argument schemas, run `\"$WORKBARN_HELPER_BIN\" team capabilities`.";

const TEAMMATE_RESTRICTION: &str = "Tools reserved for the lead are not listed here and are not available to you.";

/// Render the team tool usage guide for a role and transport.
pub(crate) fn render_tool_usage(role: TeamToolRole, transport: TeamToolTransport) -> String {
    let descriptors = team_tool_descriptors_for_role(role);
    let mut out = String::with_capacity(4096);
    match transport {
        TeamToolTransport::Mcp => {
            out.push_str(MCP_INTRO);
            out.push_str("\n\n| When to use | MCP tool | Input summary |\n| --- | --- | --- |\n");
            for descriptor in &descriptors {
                out.push_str(&mcp_row(descriptor));
            }
        }
        TeamToolTransport::CliAssumed => {
            out.push_str(CLI_INTRO);
            out.push_str("\n\n| When to use | Command | Tool | Input summary |\n| --- | --- | --- | --- |\n");
            for descriptor in &descriptors {
                out.push_str(&cli_row(descriptor));
            }
        }
    }
    if role == TeamToolRole::Teammate {
        out.push('\n');
        out.push_str(TEAMMATE_RESTRICTION);
    } else {
        // Drop the trailing newline of the last table row.
        out.truncate(out.trim_end().len());
    }
    out
}

fn mcp_row(descriptor: &TeamToolDescriptor) -> String {
    format!(
        "| {} | `{}` | {} |\n",
        descriptor.when, descriptor.name, descriptor.input_summary
    )
}

fn cli_row(descriptor: &TeamToolDescriptor) -> String {
    format!(
        "| {} | `team {}` | `{}` | {} |\n",
        descriptor.when,
        descriptor.cli_command.join(" "),
        descriptor.name,
        descriptor.input_summary
    )
}
