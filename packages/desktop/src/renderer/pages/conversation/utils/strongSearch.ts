/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { ipcBridge } from '@/common';

/** Root `extra` key of 「强力搜索」; the main process attaches the strong search rules to every message while it is on. */
export const STRONG_SEARCH_KEY = 'workbarn_strong_search';

/** Whether 「强力搜索」 is on for a conversation (read from its root; for a team, from its Leader's conversation). */
export const isStrongSearch = (row: { extra?: unknown } | null | undefined): boolean =>
  ((row?.extra ?? {}) as Record<string, unknown>)[STRONG_SEARCH_KEY] === true;

/** Stores 「强力搜索」 on the root conversation, so it survives restarts and covers every later part. */
export async function setStrongSearch(rootId: string, on: boolean): Promise<void> {
  await ipcBridge.conversation.update.invoke({
    id: rootId,
    updates: { extra: { [STRONG_SEARCH_KEY]: on } },
    merge_extra: true,
  } as Parameters<typeof ipcBridge.conversation.update.invoke>[0]);
}

/**
 * Stores 「强力搜索」 for a whole team. The Leader's conversation is the one that is read; the other members keep the
 * same value, so the choice stays when one of them becomes the Leader.
 */
export async function setTeamStrongSearch(
  team: { assistants: Array<{ conversation_id: string }> },
  on: boolean
): Promise<void> {
  const ids = team.assistants.map((member) => member.conversation_id).filter(Boolean);
  await Promise.all(ids.map((id) => setStrongSearch(id, on)));
}
