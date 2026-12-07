export type TeamSource = {
  conversationId: string;
  name: string;
  /**
   * Every part of the conversation (root first, then the parts after an agent switch). An unsent draft typed in any
   * of them moves into the group chat's send box once the conversation gains members.
   */
  parts?: string[];
};

const sourceKey = (teamId: string): string => `workbarn.teamSource.${teamId}`;

/**
 * Remember which single-agent conversation a team continues, so its group chat can link back. Writing the link again
 * without `parts` keeps the parts already recorded for the same conversation.
 */
export function rememberTeamSource(teamId: string, source: TeamSource): void {
  try {
    const previous = source.parts ? undefined : readTeamSource(teamId);
    const parts = previous?.conversationId === source.conversationId ? previous.parts : undefined;
    localStorage.setItem(sourceKey(teamId), JSON.stringify(parts ? { ...source, parts } : source));
  } catch {
    /* Storage unavailable: the link is simply not shown. */
  }
}

type TeamLike = {
  id: string;
  name: string;
  workspace: string;
  created_at: number;
  assistants: Array<{ conversation_id: string }>;
};
type ConversationLike = { id: string; name: string; created_at: number; extra?: unknown };

/**
 * The conversation a team continues. Recorded by "add members"; for teams made before that was recorded, it is the
 * conversation the team was named after: same name, same folder, older than the team and not one of its members.
 */
export function teamSourceConversationId(
  team: TeamLike,
  conversations: ConversationLike[],
  sameFolder: (teamWorkspace: string, conversationWorkspace: string) => boolean
): string | undefined {
  const recorded = readTeamSource(team.id)?.conversationId;
  if (recorded) return recorded;
  const members = new Set(team.assistants.map((assistant) => assistant.conversation_id));
  const candidates = conversations.filter((conversation) => {
    const workspace = (conversation.extra as { workspace?: string } | undefined)?.workspace;
    return (
      conversation.name === team.name &&
      !members.has(conversation.id) &&
      conversation.created_at < team.created_at &&
      Boolean(workspace && team.workspace && sameFolder(team.workspace, workspace))
    );
  });
  return candidates.toSorted((a, b) => b.created_at - a.created_at)[0]?.id;
}

export function readTeamSource(teamId: string): TeamSource | undefined {
  try {
    const raw = localStorage.getItem(sourceKey(teamId));
    return raw ? (JSON.parse(raw) as TeamSource) : undefined;
  } catch {
    return undefined;
  }
}

/** Keys the backend writes on the conversation of a member removed from a team (it keeps the conversation). */
export const FORMER_TEAM_KEY = 'workbarn_former_team_id';
export const FORMER_SLOT_KEY = 'workbarn_former_slot_id';

/** A member removed from the team whose conversation is kept, so what it said stays in the group's record. */
export type FormerMember = { slotId: string; conversationId: string; createdAt: number };

const stringField = (extra: unknown, key: string): string => {
  const value = (extra as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value : '';
};

/**
 * The removed members of `teamId` among `conversations`, oldest first. A conversation that is a current member again
 * (`currentIds`) is left out. A removed member without a recorded slot gets one from its conversation id.
 */
export function formerMembersOf(
  conversations: ConversationLike[],
  teamId: string,
  currentIds: ReadonlySet<string>
): FormerMember[] {
  return conversations
    .filter((row) => stringField(row.extra, FORMER_TEAM_KEY) === teamId && !currentIds.has(row.id))
    .toSorted((a, b) => a.created_at - b.created_at)
    .map((row) => ({
      slotId: stringField(row.extra, FORMER_SLOT_KEY) || `former:${row.id}`,
      conversationId: row.id,
      createdAt: row.created_at,
    }));
}
