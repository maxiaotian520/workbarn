/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { createHash } from 'node:crypto';
import { inboxContext, mailChatName, mailContext, type MailKind } from '@/common/chat/mailPrompt';
import type { InboxMessage, InboxMessageDetail, InboxState } from '@/common/platformTypes';
import { PhoneError, type PhoneConversations } from './conversations';
import type { PhoneChoice } from './turnChoice';

/** Mail and chats of the last days are listed, and older ones that wait for an answer or were just talked about. */
const RECENT_MS = 7 * 24 * 60 * 60_000;
const LIST_MAX = 80;

export type PhoneInbox = {
  read: () => InboxState;
  readMessage: (key: string, options?: { html?: boolean }) => Promise<InboxMessageDetail>;
};

/** One mail, or one Teams or WhatsApp chat, and the conversation about it if there is one. */
export type PhoneInboxItem = {
  id: string;
  kind: MailKind;
  from: string;
  subject: string;
  /** Changes when a chat has a newer message. */
  version: string;
  updatedAt: number;
  /** Empty: nothing was asked about it yet. */
  conversation: string;
};
export type PhoneInboxDetail = PhoneInboxItem &
  Pick<InboxMessageDetail, 'to' | 'cc' | 'receivedAt' | 'body' | 'truncated'>;

const kindOf = ({ provider }: InboxMessage): MailKind =>
  provider === 'teams' || provider === 'whatsapp' ? provider : 'email';
/** The mailbox's own keys are long and hold characters a file name cannot have. */
export const inboxItemId = (key: string): string =>
  `mail-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;

/** The rows of the Messages page for a program on this computer: each can be read and talked about. */
export class PhoneMessages {
  constructor(
    private readonly inbox: PhoneInbox,
    private readonly conversations: PhoneConversations,
    private readonly t: (key: string) => string
  ) {}

  /** Newest first, without advertising and routine notices. */
  async list(): Promise<PhoneInboxItem[]> {
    const talks = await this.conversations.aboutMessages();
    const since = Date.now() - RECENT_MS;
    return this.inbox
      .read()
      .messages.filter((row) => !row.isAd && row.category !== 'routine')
      .map((row) => ({ row, item: this.item(row, talks) }))
      .filter(({ row, item }) => item.updatedAt >= since || row.awaitingReply)
      .map(({ item }) => item)
      .toSorted((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, LIST_MAX);
  }

  async read(id: string): Promise<PhoneInboxDetail> {
    const row = this.find(id);
    const [talks, detail] = await Promise.all([
      this.conversations.aboutMessages(),
      // The formatted read is the one that is kept, so looking again at an unchanged chat costs nothing.
      this.inbox.readMessage(row.key, { html: true }),
    ]);
    const { to, cc, receivedAt, body, truncated } = detail;
    return { ...this.item(row, talks), to, cc, receivedAt, body, truncated };
  }

  /** Talks about the message in the conversation it already has, or starts that conversation. */
  async talk(id: string, text: string, choice: PhoneChoice): Promise<string> {
    const { key } = this.find(id);
    const talk = (await this.conversations.aboutMessages()).get(key);
    if (talk) {
      await this.conversations.send(talk.id, text, choice);
      return talk.id;
    }
    const detail = await this.inbox.readMessage(key, { html: true });
    const name = mailChatName(this.t('update.inbox.chatName'), detail);
    return this.conversations.create({ workspace: '', text, choice, about: { key, name } });
  }

  /** What an agent that begins to work on the message is told, as on the Messages page. */
  async context(key: string, more: string): Promise<string> {
    const { accounts, messages } = this.inbox.read();
    const row = messages.find((message) => message.key === key);
    const detail = await this.inbox.readMessage(key, { html: true });
    const access = [inboxContext(accounts, messages), more].filter(Boolean).join('\n\n');
    return mailContext(detail, row ? kindOf(row) : 'email', access);
  }

  private item(row: InboxMessage, talks: Map<string, { id: string; at: number }>): PhoneInboxItem {
    const talk = talks.get(row.key);
    return {
      id: inboxItemId(row.key),
      kind: kindOf(row),
      from: row.from,
      subject: row.subject,
      version: row.version ?? '',
      updatedAt: Math.max(Date.parse(row.receivedAt) || 0, talk?.at ?? 0),
      conversation: talk?.id ?? '',
    };
  }

  private find(id: string): InboxMessage {
    const row = this.inbox.read().messages.find((message) => inboxItemId(message.key) === id);
    if (!row) throw new PhoneError('notFound');
    return row;
  }
}
