/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { MessageCursorPage } from '@/common/adapter/ipcBridge';
import type { TMessage } from '@/common/chat/chatLib';

export type MessageContentMode = 'compact' | 'full';

/** `chat`: pages hold only the rows a merged chat timeline shows, so tool calls do not use them up. */
export type MessageView = 'chat';

export type LoadConversationMessagePageOptions = {
  limit?: number;
  before?: string;
  after?: string;
  anchorMessageId?: string;
  contentMode?: MessageContentMode;
  view?: MessageView;
};

export const DEFAULT_MESSAGE_PAGE_LIMIT = 50;
export const MAX_MESSAGE_PAGE_LIMIT = 200;

/**
 * The message list stops fetching older pages by itself once this many messages are loaded.
 * Beyond it older pages load only when the user scrolls up or asks for them, so no layout
 * mistake can make the list read a whole conversation.
 */
export const AUTO_FILL_MAX_LOADED_MESSAGES = DEFAULT_MESSAGE_PAGE_LIMIT * 10;

export type AutoFillMeasure = {
  scrollHeight: number;
  clientHeight: number;
  /** Messages already held by the list. */
  loadedCount: number;
};

/**
 * Whether the message list should fetch one more older page by itself because what it shows
 * does not fill the window (a page of folded agent steps can be a few lines high).
 *
 * A list that is not laid out (a background tab, a collapsed panel) measures 0px. That is not
 * a short list: nothing is known about its height, so it must wait until it is shown.
 */
export function shouldAutoFillOlderPage({ scrollHeight, clientHeight, loadedCount }: AutoFillMeasure): boolean {
  if (clientHeight <= 0) return false;
  if (loadedCount >= AUTO_FILL_MAX_LOADED_MESSAGES) return false;
  return scrollHeight <= clientHeight + 1;
}

export async function loadConversationMessagePage(
  conversationId: string,
  options: LoadConversationMessagePageOptions = {}
): Promise<MessageCursorPage<TMessage>> {
  return ipcBridge.database.getConversationMessages.invoke({
    conversation_id: conversationId,
    limit: options.limit ?? DEFAULT_MESSAGE_PAGE_LIMIT,
    ...(options.before ? { before: options.before } : {}),
    ...(options.after ? { after: options.after } : {}),
    ...(options.anchorMessageId ? { anchor_message_id: options.anchorMessageId } : {}),
    content_mode: options.contentMode ?? 'compact',
    ...(options.view ? { view: options.view } : {}),
  });
}

export function loadLatestConversationMessages(
  conversationId: string,
  options: Pick<LoadConversationMessagePageOptions, 'limit' | 'contentMode' | 'view'> = {}
): Promise<MessageCursorPage<TMessage>> {
  return loadConversationMessagePage(conversationId, options);
}

export function loadConversationAnchorWindow(
  conversationId: string,
  messageId: string,
  options: Pick<LoadConversationMessagePageOptions, 'limit' | 'contentMode'> = {}
): Promise<MessageCursorPage<TMessage>> {
  return loadConversationMessagePage(conversationId, {
    ...options,
    anchorMessageId: messageId,
  });
}

export async function loadAllConversationMessagesPaged(
  conversationId: string,
  options: Pick<LoadConversationMessagePageOptions, 'limit' | 'contentMode'> = {}
): Promise<TMessage[]> {
  const limit = options.limit ?? MAX_MESSAGE_PAGE_LIMIT;
  const contentMode = options.contentMode ?? 'full';
  const latest = await loadConversationMessagePage(conversationId, { limit, contentMode });
  const pages: TMessage[][] = [latest.items];
  let before = latest.oldest_cursor ?? undefined;
  let hasMoreBefore = latest.has_more_before;

  while (hasMoreBefore && before) {
    const page = await loadConversationMessagePage(conversationId, {
      limit,
      before,
      contentMode,
    });
    pages.unshift(page.items);
    before = page.oldest_cursor ?? undefined;
    hasMoreBefore = page.has_more_before;
  }

  return pages.flat();
}
