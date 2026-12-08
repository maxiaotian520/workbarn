/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import EventEmitter from 'eventemitter3';
import type { DependencyList } from 'react';
import { useEffect } from 'react';
import type { FileOrFolderItem } from '@/renderer/utils/file/fileTypes';
import type { PreviewContentType } from '@/common/types/office/preview';
import type { ChatFileRef } from '@/common/types/chatFile';

export type ReplyQuote = {
  messageId: string;
  content: string;
  position: 'left' | 'right' | 'center' | 'pop';
};

interface EventTypes {
  // The 2nd arg is the target conversation id: only the send box whose
  // conversation matches consumes the event (team renders one send box per
  // member column, so a bare type prefix alone would leak to same-type peers).
  // `undefined` = no target = any same-type box accepts (back-compat).
  'acp.selected.file': [Array<string | FileOrFolderItem>, string | undefined];
  'acp.selected.file.append': [Array<string | FileOrFolderItem>, string | undefined];
  'acp.selected.file.clear': void;
  'acp.workspace.refresh': void;
  'codex.selected.file': [Array<string | FileOrFolderItem>, string | undefined];
  'codex.selected.file.append': [Array<string | FileOrFolderItem>, string | undefined];
  'codex.selected.file.clear': void;
  'codex.workspace.refresh': void;
  'chat.history.refresh': void;
  // 会话删除事件 / Conversation deletion event
  'conversation.deleted': [string]; // conversation_id
  // 预览面板事件 / Preview panel events
  'preview.open': [
    { content: string; contentType: PreviewContentType; metadata?: { title?: string; file_name?: string } },
  ];
  // 填充输入框事件 / Fill sendbox input event
  'sendbox.fill': [string]; // prompt text to fill
  /** Re-run an edited user message in that conversation (the send box stops a running turn first). */
  'acp.edit.resend': [{ conversation_id: string; input: string; files: ChatFileRef[] }];
  /** Stop the running reply of a conversation (if any); `done` is called once it stopped or nothing was running. */
  'acp.turn.stop': [{ conversation_id: string; done: () => void }];
  /**
   * Send this text now as the user's message in that conversation, through the send box's own send path (an ask
   * card's answer), so it is handled exactly like a typed message. The draft being typed stays in the box.
   *
   * `origin` is an element of the chat the request comes from: only the send box of that same chat surface takes
   * it (a conversation can be on screen twice). The send box that takes it calls `claim()` first and goes on only
   * when that returns true, then `done(sent)` once the message was accepted or refused.
   */
  'sendbox.send': [
    {
      conversation_id: string;
      input: string;
      origin?: HTMLElement | null;
      claim: () => boolean;
      done: (sent: boolean) => void;
    },
  ];
  /** Put the cursor in the send box of that conversation (in the chat surface holding `origin`, when given). */
  'sendbox.focus': [{ conversation_id: string; origin?: HTMLElement | null }];
  'sendbox.reply': [ReplyQuote]; // reply/quote a message
  'sendbox.reply.clear': void; // clear reply quote
  /**
   * Mention a conversation in the send box, target already resolved.
   *
   * Emitted by the conversation chip / delivery badge on an earlier message, so a
   * target that was hard to find once does not have to be found again — the chip
   * carries the id, which also side-steps the ambiguity of twenty conversations
   * sharing a name.
   *
   * Carries the id, NOT just the name: the send box inserts the token AND
   * attaches the reference, because a token with nothing behind it is exactly the
   * silent failure this feature keeps producing.
   *
   * The 2nd arg is the target conversation id, same as the file lanes above: only
   * the send box of that conversation may react.
   */
  'sendbox.mention.session': [{ id: string; name: string }, string | undefined];
}

export const emitter = new EventEmitter<EventTypes>();

export const addEventListener = <T extends EventEmitter.EventNames<EventTypes>>(
  event: T,
  fn: EventEmitter.EventListener<EventTypes, T>
) => {
  emitter.on(event, fn);
  return () => {
    emitter.off(event, fn);
  };
};

export const useAddEventListener = <T extends EventEmitter.EventNames<EventTypes>>(
  event: T,
  fn: EventEmitter.EventListener<EventTypes, T>,
  deps?: DependencyList
) => {
  useEffect(() => {
    return addEventListener(event, fn);
  }, deps || []);
};
