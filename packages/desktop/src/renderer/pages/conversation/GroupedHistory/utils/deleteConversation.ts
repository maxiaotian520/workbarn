import { ipcBridge } from '@/common';
import { threadPartIds } from '@/renderer/components/agentThread/agentThread';
import { emitter } from '@/renderer/utils/emitter';
import { linkedTeamIdOf } from './linkedTeam';

/**
 * Permanently delete a conversation as the user sees it: its root and every later part (an agent switch or an
 * in-place re-run continues a conversation in further backend conversations, all shown as one row). Later parts go
 * first, together, and are best effort (one may already be gone); the root must succeed, otherwise this throws and the row stays.
 * Its teammates (「添加成员」) go with it: their team is only ever shown as this row, so it would be left behind as a
 * row of its own. Returns the ids that were deleted.
 */
export async function deleteConversationThread(conversation: { id: string; extra?: unknown }): Promise<string[]> {
  const [root, ...later] = threadPartIds(conversation);
  const deleted: string[] = [];
  const results = await Promise.allSettled(later.map((id) => ipcBridge.conversation.remove.invoke({ id })));
  results.forEach((result, index) => {
    const id = later[index];
    if (result.status === 'fulfilled' && result.value) {
      deleted.push(id);
      emitter.emit('conversation.deleted', id);
    } else {
      console.warn('[deleteConversationThread] later part not deleted', id, result);
    }
  });
  const removed = await ipcBridge.conversation.remove.invoke({ id: root });
  if (!removed) throw new Error('The conversation could not be deleted.');
  deleted.push(root);
  emitter.emit('conversation.deleted', root);
  const teamId = linkedTeamIdOf(conversation);
  if (teamId) {
    await ipcBridge.team.remove.invoke({ id: teamId }).catch((error: unknown) => {
      console.warn('[deleteConversationThread] linked team not deleted', teamId, error);
    });
  }
  emitter.emit('chat.history.refresh');
  return deleted;
}
