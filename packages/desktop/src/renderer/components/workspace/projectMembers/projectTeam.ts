import { ipcBridge } from '@/common';
import { directInput } from '@/common/chat/agentHandOff';
import type { TeamAssistantInput } from '@/common/adapter/teamMapper';
import type { ProjectMember } from '@/common/platformTypes';
import type { TTeam } from '@/common/types/team/teamTypes';
import type { ChatFileRef } from '@/common/types/chatFile';
import type { TeamMemberDraft } from '@renderer/pages/team/components/memberPicker/TeamMemberDraftList';
import { setTeamTempChat } from '@renderer/pages/conversation/utils/tempChat';
import { setTeamStrongSearch } from '@renderer/pages/conversation/utils/strongSearch';
import { resolveDefaultTeamAgentModel } from '@renderer/pages/team/components/teamCreateModelResolver';

/** Picked assistants in the order shown, the leader marked; the first one leads when none is chosen. */
export function toProjectMembers(drafts: TeamMemberDraft[], leaderSelectionId?: string): ProjectMember[] {
  const leader = drafts.some((draft) => draft.selectionId === leaderSelectionId)
    ? leaderSelectionId
    : drafts[0]?.selectionId;
  return drafts.map((draft) => ({
    assistantId: draft.assistant.id,
    name: draft.assistant.name,
    ...(draft.assistant.backend ? { backend: draft.assistant.backend } : {}),
    leader: draft.selectionId === leader,
  }));
}

/** The assistant new single-agent conversations in a project start with: the leader, else the first member. */
export function defaultProjectAssistantId(members: ProjectMember[] | undefined): string | undefined {
  return (members?.find((member) => member.leader) ?? members?.[0])?.assistantId;
}

const normalize = (value: string): string => value.replaceAll('\\', '/').replace(/\/$/, '').toLowerCase();

/** Teams belong to the project whose folder they work in. */
export function teamsForWorkspace(teams: TTeam[], workspace: string): TTeam[] {
  const key = normalize(workspace);
  return teams.filter((team) => team.workspace && normalize(team.workspace) === key);
}

/** Create the project's team in its folder: the leader coordinates, the other members are teammates. */
export async function createProjectTeam(input: {
  userId: string;
  name: string;
  workspace: string;
  members: ProjectMember[];
}): Promise<TTeam> {
  const agents: TeamAssistantInput[] = await Promise.all(
    input.members.map(async (member) => ({
      role: member.leader ? 'leader' : 'teammate',
      assistant_name: member.name,
      assistant_id: member.assistantId,
      model: await resolveDefaultTeamAgentModel({
        assistant_id: member.assistantId,
        assistant_backend: member.backend,
      }),
    }))
  );
  const team = await ipcBridge.team.create.invoke({
    user_id: input.userId,
    name: input.name,
    workspace: input.workspace,
    workspace_mode: 'shared',
    agents,
  });
  // The platform bridge returns a sentinel object instead of throwing on provider errors.
  const failure = team as unknown as { __bridgeError?: boolean; message?: string };
  if (failure.__bridgeError) throw new Error(failure.message || 'Team creation failed.');
  return team;
}

/**
 * Create a team for a conversation's members and hand it the first message straight away. A team
 * that is still starting queues the message, so the Leader picks it up as soon as it is ready.
 * Group chat is off in a new team, so the Leader answers it itself.
 */
export async function startTeamConversation(input: {
  userId: string;
  name: string;
  workspace: string;
  members: ProjectMember[];
  message: string;
  files?: ChatFileRef[];
  /** 「强力搜索」 was on when the message was sent: stored first, so the first message already carries its rules. */
  strongSearch?: boolean;
  /** 「临时聊天」 was on, likewise. */
  tempChat?: boolean;
}): Promise<TTeam> {
  const team = await createProjectTeam(input);
  if (input.strongSearch) await setTeamStrongSearch(team, true);
  if (input.tempChat) await setTeamTempChat(team, true);
  await ipcBridge.team.ensureSession.invoke({ team_id: team.id });
  await ipcBridge.team.sendMessage.invoke({
    team_id: team.id,
    input: directInput(input.message),
    files: input.files ?? [],
  });
  return team;
}
