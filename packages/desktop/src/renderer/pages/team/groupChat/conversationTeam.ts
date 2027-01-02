import { useEffect, useMemo, useRef } from 'react';
import { ipcBridge } from '@/common';
import { directInput } from '@/common/chat/agentHandOff';
import type { TChatConversation } from '@/common/config/storage';
import type { ProjectMember } from '@/common/platformTypes';
import type { ChatFileRef } from '@/common/types/chatFile';
import type { TTeam } from '@/common/types/team/teamTypes';
import { createProjectTeam, teamsForWorkspace } from '@/renderer/components/workspace/projectMembers/projectTeam';
import { isTempChat } from '@/common/chat/agentHandOff';
import { setTeamTempChat } from '@/renderer/pages/conversation/utils/tempChat';
import { isStrongSearch, setTeamStrongSearch } from '@/renderer/pages/conversation/utils/strongSearch';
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
  // 「强力搜索」 and 「临时聊天」 stay on when a conversation gains members; losing them must not undo the link.
  const strong = isStrongSearch(conversation);
  const temp = isTempChat(conversation);
  if (strong || temp) {
    try {
      const team = await ipcBridge.team.get.invoke({ id: teamId });
      if (team && strong) await setTeamStrongSearch(team, true);
      if (team && temp) await setTeamTempChat(team, true);
    } catch (error) {
      console.warn("[conversationTeam] the conversation's switches were not carried over", error);
    }
  }
}

/**
 * A conversation that starts as a group chat (members picked before its first message, e.g. in an app's 「项目对话」):
 * the team is created in the conversation's folder and linked to it, so the conversation shows as its group chat, and
 * the first message goes to the team's Leader as on the new-chat page. `context` is hidden text every member gets the
 * first time it is addressed (the Leader with this first message), e.g. the page's working rules.
 */
export async function startConversationTeam(input: {
  conversation: ConversationLike;
  userId: string;
  workspace: string;
  members: ProjectMember[];
  message: string;
  files?: ChatFileRef[];
  context?: string;
}): Promise<TTeam> {
  const team = await createProjectTeam({
    userId: input.userId,
    name: input.conversation.name,
    workspace: input.workspace,
    members: input.members,
  });
  await ipcBridge.team.ensureSession.invoke({ team_id: team.id });
  // Loaded here: the modules that read a conversation's team (sidebar, chat) do not need the hand-off helpers.
  const { directMemberInput, saveTeamHandoff } = await import('./teamHandoff');
  if (input.context) saveTeamHandoff(team.id, input.context);
  await linkConversationTeam(input.conversation, team.id, [input.conversation.id]);
  const leader = team.assistants.find((member) => member.role === 'leader') ?? team.assistants[0];
  // Group chat is off in a new team, so the Leader answers it itself.
  const message = leader ? directMemberInput(team.id, leader.slot_id, input.message) : directInput(input.message);
  await ipcBridge.team.sendMessage.invoke({ team_id: team.id, input: message, files: input.files ?? [] });
  return team;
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
