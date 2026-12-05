import { useEffect, useMemo, useRef } from 'react';
import { ipcBridge } from '@/common';
import type { TChatConversation } from '@/common/config/storage';
import type { TTeam } from '@/common/types/team/teamTypes';
import { teamsForWorkspace } from '@/renderer/components/workspace/projectMembers/projectTeam';
import { useTeamList } from '../hooks/useTeamList';
import { readTeamSource, rememberTeamSource, teamSourceConversationId } from './teamSource';

/** Key in a conversation's `extra` naming the team that holds its teammates (written by "add members"). */
export const CONVERSATION_TEAM_KEY = 'workbarn_team_id';

type ConversationLike = { id: string; name: string; created_at: number; extra?: unknown };

const linkedTeamId = (conversation: ConversationLike): string | undefined => {
  const value = (conversation.extra as Record<string, unknown> | undefined)?.[CONVERSATION_TEAM_KEY];
  return typeof value === 'string' && value ? value : undefined;
};

/**
 * The team that gives this conversation its teammates: the one stored on the conversation, otherwise the newest team
 * recorded as made from it. Undefined for an ordinary single-agent conversation.
 */
export function teamOfConversation(conversation: ConversationLike, teams: TTeam[]): TTeam | undefined {
  const stored = linkedTeamId(conversation);
  const linked = stored ? teams.find((row) => row.id === stored) : undefined;
  if (linked) return linked;
  return teams
    .filter((team) => readTeamSource(team.id)?.conversationId === conversation.id)
    .toSorted((a, b) => b.created_at - a.created_at)[0];
}

/**
 * Which conversation each team belongs to, over the whole conversation list: the stored link, the recorded source,
 * or (teams made before either was kept) the conversation the team was named after. The newest team wins.
 */
export function teamsByConversation(conversations: ConversationLike[], teams: TTeam[]): Map<string, TTeam> {
  const map = new Map<string, TTeam>();
  const claim = (conversationId: string, team: TTeam): void => {
    const current = map.get(conversationId);
    if (!current || team.created_at > current.created_at) map.set(conversationId, team);
  };
  for (const team of teams) {
    const source = teamSourceConversationId(
      team,
      conversations,
      (teamWorkspace, conversationWorkspace) =>
        teamsForWorkspace([{ ...team, workspace: teamWorkspace }], conversationWorkspace).length > 0
    );
    if (source) claim(source, team);
  }
  for (const conversation of conversations) {
    const linked = linkedTeamId(conversation);
    const team = linked ? teams.find((row) => row.id === linked) : undefined;
    if (team) map.set(conversation.id, team);
  }
  return map;
}

/** True when the conversation already stores this team as its link. */
export const isLinkedTo = (conversation: ConversationLike, teamId: string): boolean =>
  linkedTeamId(conversation) === teamId;

/**
 * Store the link on the conversation itself, so it survives other machines and cleared app storage. `parts` are the
 * conversation's parts whose unsent drafts the group chat takes over (see `TeamSource.parts`).
 */
export async function linkConversationTeam(
  conversation: ConversationLike,
  teamId: string,
  parts?: string[]
): Promise<void> {
  rememberTeamSource(teamId, {
    conversationId: conversation.id,
    name: conversation.name,
    ...(parts?.length ? { parts } : {}),
  });
  await ipcBridge.conversation.update.invoke({
    id: conversation.id,
    updates: { extra: { [CONVERSATION_TEAM_KEY]: teamId } } as never,
    merge_extra: true,
  });
}

/** The conversation's team, and a one-time write of the link for teams known only from the recorded source. */
export function useConversationTeam(conversation: TChatConversation | undefined): TTeam | undefined {
  const { teams } = useTeamList();
  const team = useMemo(
    () => (conversation && window.workbarnAPI ? teamOfConversation(conversation, teams) : undefined),
    [conversation, teams]
  );
  const written = useRef<string | null>(null);
  useEffect(() => {
    if (!conversation || !team || linkedTeamId(conversation) === team.id || written.current === team.id) return;
    written.current = team.id;
    void linkConversationTeam(conversation, team.id).catch(() => {
      written.current = null;
    });
  }, [conversation, team]);
  return team;
}
