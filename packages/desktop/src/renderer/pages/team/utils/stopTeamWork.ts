import { ipcBridge } from '@/common';
import { markBackgroundStopped } from '@/renderer/pages/conversation/platforms/acp/useBackgroundSteps';
import { cancelGroupRound } from '../groupChat/groupChatStore';
import { readTeamSource } from '../groupChat/teamSource';

type StoppedMember = { conversation_id: string };

/** Ends the parallel agents (Auto workers) a conversation started and, with `parts`, the agents that answered in it. */
const stopParallelAgents = async (rootId: string, parts: boolean): Promise<void> => {
  const ended = await window.workbarnAPI?.request('autoStopAll', { rootId, parts });
  if (Array.isArray(ended)) for (const id of ended) markBackgroundStopped(String(id));
};

/**
 * The stop button in a team: ends the group round, every given member's turn and queued work, and everything their
 * agents started (sub-agents, background commands, parallel agents). `slot_id` limits it to one teammate. Every part
 * is tried even when another fails; rejects when something could not be ended.
 */
export async function stopTeamWork(team_id: string, members: StoppedMember[], slot_id?: string): Promise<void> {
  // First, so the round does not ask the next member when this one's turn ends.
  if (!slot_id) cancelGroupRound(team_id);
  const conversations = members.map((member) => member.conversation_id).filter(Boolean);
  // A team made from a conversation keeps that conversation's parallel agents, and the agents that answered in it.
  const source = slot_id ? undefined : readTeamSource(team_id)?.conversationId;
  const ownIds = conversations.filter((id) => id !== source);
  const stopped = ipcBridge.team.stopWork.invoke({ team_id, slot_id }).then(() => {
    for (const conversationId of conversations) markBackgroundStopped(conversationId);
  });
  const results = await Promise.allSettled([
    stopped,
    ...ownIds.map((id) => stopParallelAgents(id, false)),
    ...(source ? [stopParallelAgents(source, true)] : []),
  ]);
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * The same for a member opened as a conversation of its own (e.g. from the background activity list): the leader's
 * stands for the team, a teammate's for itself. Resolves false when the conversation is no member of a team any more.
 */
export async function stopTeamWorkOf(conversation: { id: string; extra?: unknown }): Promise<boolean> {
  const team_id = (conversation.extra as { teamId?: unknown } | undefined)?.teamId;
  if (typeof team_id !== 'string' || !team_id) return false;
  const team = await ipcBridge.team.get.invoke({ id: team_id });
  const member = team?.assistants.find((assistant) => assistant.conversation_id === conversation.id);
  if (!team || !member) return false;
  if (member.role === 'leader') await stopTeamWork(team_id, team.assistants);
  else await stopTeamWork(team_id, [member], member.slot_id);
  return true;
}
