/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { ipcBridge } from '@/common';
import { TEMP_CHAT_KEY, TEMP_PART_KEY } from '@/common/chat/agentHandOff';

const store = (id: string, extra: Record<string, boolean>): Promise<unknown> =>
  ipcBridge.conversation.update.invoke({
    id,
    updates: { extra },
    merge_extra: true,
  } as Parameters<typeof ipcBridge.conversation.update.invoke>[0]);

/** Stores 「临时聊天」 on the root conversation; the next message then begins a new part (see `useAgentThread`). */
export const setTempChat = async (rootId: string, on: boolean): Promise<void> => {
  await store(rootId, { [TEMP_CHAT_KEY]: on });
};

/**
 * Stores 「临时聊天」 for a whole group chat. Members keep their sessions, so it takes effect in place: memory is left
 * out of their messages while it is on. The Leader's conversation is the one that is read.
 */
export async function setTeamTempChat(
  team: { assistants: Array<{ conversation_id: string }> },
  on: boolean
): Promise<void> {
  const ids = team.assistants.map((member) => member.conversation_id).filter(Boolean);
  await Promise.all(ids.map((id) => store(id, { [TEMP_CHAT_KEY]: on, [TEMP_PART_KEY]: on })));
}
