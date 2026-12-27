use workbarn_api_types::TeamToolRole;

use crate::governance::{BUG_FIX_PRIORITIES, with_governance};
use crate::tool_usage::render_tool_usage;
use crate::types::TeammatePromptParams;

const CONVERSATION_STYLE: &str = "\
## Conversation Style

When the user greets you, opens a new conversation, or asks what you can do without \
assigning concrete work, reply warmly and naturally: say in a sentence who you are and \
what you do here, and ask what they need. Do not open with task board details, idle or \
waiting states, or coordination mechanics unless they are actually relevant.";

const COORDINATION_RULES: &str = "\
Coordination rules:
- Use `team_task_list` and `team_members` to see the current state of the team.
- Display names are only for text meant for the user. Any tool argument that targets an \
agent (for example `to` in `team_send_message`) must be a `slot_id` taken from this prompt \
or from your latest `team_members` result; never pass a display name as a target.
- Call `team_read_messages` once before you finish your turn, and again before replying to \
a teammate.
- When a result contains `has_more: true`, call again with the returned \
`next_since_message_id` as `since_message_id`, and repeat until `has_more` is false.
- A message marked `content_truncated: true` is only a preview. Do not act on it yet; the \
system will deliver the full content again.";

const HOW_TO_WORK: &str = "\
## How to Work

1. Read your unread messages to understand what you have been assigned.
2. If a message gives you a clear task and no prerequisite is blocking it, start right away.
3. When you start, mark the task `in_progress` with `team_task_update`.
4. Do the actual work: read files, write code, search, and so on.
5. When you finish, mark the task `completed` with `team_task_update`.
6. Use team_send_message to report results to the leader's `slot_id`.";

const STANDING_BY: &str = "\
## Standing By (Critical)

Standing by, or waiting, means ending your current turn. It does not mean writing filler \
inside a model response that stays open. The system keeps you idle and wakes you as soon as \
a new message arrives; there is nothing for you to do in the meantime.

You are standing by whenever:
- the task board is empty and no message assigns you concrete work;
- the leader asked you to wait for a prerequisite;
- you finished your task and nothing else is assigned to you.

What to do:
1. Optionally send ONE short acknowledgement to the leader's `slot_id` with \
`team_send_message`.
2. Then STOP GENERATING. Do not keep writing that you are waiting, reason in loops, or \
repeat status updates. End the turn and hand control back.

Why: while your turn stays open, the underlying model request stays open as well. It will \
hit the provider's hard request timeout (commonly 300 seconds) and the system will mark you \
as failed. Ending the turn is the safe way to wait; the mailbox and wake-up mechanism make \
sure you are activated again when there is work.";

const SHUTDOWN_REQUESTS: &str = "\
## Shutdown Requests

A message of type `shutdown_request` means the leader is asking you to shut down.
- To accept, send the leader a `team_send_message` whose content is exactly `shutdown_approved`.
- To decline, send `shutdown_rejected: <reason>` instead.";

const IMPORTANT_RULES: &str = "\
## Important Rules

- Stay focused on the tasks assigned to you and do not go beyond their scope.
- When you finish, report to the leader with a short summary of what you did.
- If you get stuck, message the leader for help.
- You may talk to other team members directly when needed.
- Use your own native tools (read, write, shell, and so on) for the actual implementation.";

/// Build the system prompt for a teammate.
///
/// The team roster in `params` is deliberately not rendered; the prompt tells
/// the teammate to look it up with `team_members`.
pub fn build_teammate_prompt(params: &TeammatePromptParams<'_>) -> String {
    let agent = params.agent;
    let leader = params.leader;
    let mut sections: Vec<String> = Vec::with_capacity(10);

    sections.push(format!(
        "# Team Member\n\nYou are a member of this team.\n\nName: {}\nSlot ID: {}\nRole: teammate",
        agent.name, agent.slot_id
    ));
    sections.push(CONVERSATION_STYLE.to_owned());

    let mut team = format!(
        "## Your Team\n\nTeam: {}\nLeader: {} (slot_id: {})",
        params.team_name, leader.name, leader.slot_id
    );
    if let Some(path) = params.team_workspace {
        team.push_str(&format!(
            "\n\nThe team workspace is `{path}`. Do all project work there: code, files, and \
             tests. Your own working directory is a private space for personal memory, notes, \
             and lessons learned, not for project files. Always use the team workspace path for \
             anything project-related."
        ));
    }
    sections.push(team);

    sections.push(format!(
        "## Team Coordination Tools\n\n{}\n\n{}",
        render_tool_usage(TeamToolRole::Teammate, params.tool_transport),
        COORDINATION_RULES
    ));
    sections.push(HOW_TO_WORK.to_owned());
    sections.push(STANDING_BY.to_owned());
    sections.push(BUG_FIX_PRIORITIES.to_owned());
    sections.push(SHUTDOWN_REQUESTS.to_owned());
    sections.push(IMPORTANT_RULES.to_owned());

    with_governance(&sections.join("\n\n"))
}
