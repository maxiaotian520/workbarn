/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { createHash } from 'node:crypto';
import { inboxContext, mailChatName, mailContext, type MailKind } from '@/common/chat/mailPrompt';
import type { InboxAccount, InboxMessage, InboxMessageDetail, InboxState } from '@/common/platformTypes';
import type { PhoneConversations, PhoneImage } from './conversations';
import { PhoneError } from './rows';
import type { PhoneChoice } from './choice/turnChoice';

/** Rows of one account at most; the Messages page itself keeps about as many chats. */
const ACCOUNT_MAX = 100;
/** Messages an account's own conversation shows when it is opened. */
const OVERVIEW_MAX = 30;

export type PhoneInbox = {
  read: () => InboxState;
  readMessage: (key: string, options?: { html?: boolean }) => Promise<InboxMessageDetail>;
};

/** One mail, or one Teams or WhatsApp chat, and the conversation about it if there is one. */
export type PhoneInboxItem = {
  id: string;
  /** The account it came to, as `PhoneInboxAccount.id`. */
  account: string;
  kind: MailKind;
  from: string;
  subject: string;
  unread: boolean;
  awaitingReply: boolean;
  /** Changes when a chat has a newer message. */
  version: string;
  updatedAt: number;
  /** Empty: nothing was asked about it yet. */
  conversation: string;
};
export type PhoneInboxDetail = PhoneInboxItem &
  Pick<InboxMessageDetail, 'to' | 'cc' | 'receivedAt' | 'body' | 'truncated'>;

/** One mailbox, Teams or WhatsApp account, and the lasting conversation about all of it if there is one. */
export type PhoneInboxAccount = {
  id: string;
  provider: InboxAccount['provider'];
  email: string;
  /** Workbarn cannot read it at the moment, for example because its sign-in ran out. */
  failed: boolean;
  /** Counts of what is listed. */
  listed: number;
  unread: number;
  awaitingReply: number;
  updatedAt: number;
  conversation: string;
};
export type PhoneInboxHeadline = Pick<PhoneInboxItem, 'id' | 'from' | 'subject' | 'unread' | 'awaitingReply'> &
  Pick<InboxMessage, 'preview' | 'receivedAt'> & {
    /** Another one when a chat goes on. */
    version: string;
    fromMe: boolean;
  };
export type PhoneInboxOverview = PhoneInboxAccount & { messages: PhoneInboxHeadline[] };

const kindOf = ({ provider }: InboxMessage): MailKind =>
  provider === 'teams' || provider === 'whatsapp' ? provider : 'email';
/** The mailbox's own keys are long and hold characters a file name cannot have. */
const digest = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 24);
export const inboxItemId = (key: string): string => `mail-${digest(key)}`;
export const inboxAccountId = (id: string): string => `account-${digest(id)}`;
const isAccount = (id: string): boolean => id.startsWith('account-');

const PROVIDER: Record<InboxAccount['provider'], string> = {
  gmail: 'Gmail',
  outlook: 'Outlook',
  teams: 'Teams',
  whatsapp: 'WhatsApp',
};
const labelOf = ({ provider, email }: InboxAccount): string => `${PROVIDER[provider]} ${email}`;
const receivedAt = (row: InboxMessage): number => Date.parse(row.receivedAt) || 0;
/** What the Messages page shows first: neither advertising nor routine notices. */
const isListed = (row: InboxMessage): boolean => !row.isAd && row.category !== 'routine';

/** The rows of the Messages page for a program on this computer: each can be read and talked about. */
export class PhoneMessages {
  constructor(
    private readonly inbox: PhoneInbox,
    private readonly conversations: PhoneConversations,
    private readonly t: (key: string) => string
  ) {}

  /** The rows of every account's inbox as the Messages page has them, newest first. */
  async list(): Promise<PhoneInboxItem[]> {
    const talks = await this.conversations.aboutMessages();
    const { accounts, messages } = this.inbox.read();
    return accounts
      .flatMap((account) =>
        messages
          .filter((row) => row.accountId === account.id && isListed(row))
          .map((row) => this.item(row, talks))
          .toSorted((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, ACCOUNT_MAX)
      )
      .toSorted((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Every account, also one without a message, in the order of the Messages page. */
  async accounts(): Promise<PhoneInboxAccount[]> {
    const talks = await this.conversations.aboutAccounts();
    return this.inbox.read().accounts.map((account) => this.account(account, talks));
  }

  /** An account with its newest messages. */
  async overview(id: string): Promise<PhoneInboxOverview> {
    const account = this.findAccount(id);
    const talks = await this.conversations.aboutAccounts();
    const messages = this.rowsOf(account.id)
      .slice(0, OVERVIEW_MAX)
      .map((row) => ({
        id: inboxItemId(row.key),
        version: row.version ?? '',
        from: row.from,
        subject: row.subject,
        preview: row.preview,
        receivedAt: row.receivedAt,
        unread: row.unread,
        awaitingReply: row.awaitingReply === true,
        fromMe: row.fromMe === true,
      }));
    return { ...this.account(account, talks), messages };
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

  /** Talks about the message, or the whole account, in the conversation it already has, or starts that conversation. */
  async talk(id: string, text: string, choice: PhoneChoice, images: PhoneImage[] = []): Promise<string> {
    if (isAccount(id)) return this.talkAbout(this.findAccount(id), text, choice, images);
    const { key } = this.find(id);
    const talk = (await this.conversations.aboutMessages()).get(key);
    if (talk) {
      await this.conversations.send(talk.id, text, choice, images);
      return talk.id;
    }
    const detail = await this.inbox.readMessage(key, { html: true });
    const name = mailChatName(this.t('update.inbox.chatName'), detail);
    return this.conversations.create({ workspace: '', text, images, choice, about: key, name });
  }

  private async talkAbout(
    account: InboxAccount,
    text: string,
    choice: PhoneChoice,
    images: PhoneImage[]
  ): Promise<string> {
    const talk = (await this.conversations.aboutAccounts()).get(account.id);
    if (talk) {
      await this.conversations.send(talk.id, text, choice, images);
      return talk.id;
    }
    const about = { id: account.id, total: true };
    const name = labelOf(account);
    return this.conversations.create({ workspace: '', group: 'inbox', text, images, choice, account: about, name });
  }

  /** One more conversation about an account, beside its lasting one. */
  start(id: string, text: string, choice: PhoneChoice, images: PhoneImage[] = []): Promise<string> {
    const account = { id: this.findAccount(id).id, total: false };
    return this.conversations.create({ workspace: '', group: 'inbox', text, images, choice, account });
  }

  /** What the agent of a Messages assistant conversation is told, as on the Messages page; an account comes first. */
  assistantContext(accountId: string): string {
    const { accounts, messages } = this.inbox.read();
    const account = accounts.find((row) => row.id === accountId);
    if (!account) return inboxContext(accounts, messages);
    const note = `This conversation is about one of these accounts: ${labelOf(account)} (connection ${account.id.replace(/#teams$/, '')}). "My messages" means the ones of this account; look into the others only when I ask for them. The overview holds this account's messages only.`;
    return `${inboxContext(accounts, this.rowsOf(account.id, messages))}\n\n${note}`;
  }

  /** What an agent that begins to work on the message is told, as on the Messages page. */
  async context(key: string, more: string): Promise<string> {
    const { accounts, messages } = this.inbox.read();
    const row = messages.find((message) => message.key === key);
    const detail = await this.inbox.readMessage(key, { html: true });
    const access = [inboxContext(accounts, messages), more].filter(Boolean).join('\n\n');
    return mailContext(detail, row ? kindOf(row) : 'email', access);
  }

  private rowsOf(accountId: string, messages = this.inbox.read().messages): InboxMessage[] {
    return messages
      .filter((row) => row.accountId === accountId && isListed(row))
      .toSorted((a, b) => receivedAt(b) - receivedAt(a));
  }

  private account(account: InboxAccount, talks: Map<string, { id: string; at: number }>): PhoneInboxAccount {
    const rows = this.rowsOf(account.id);
    const talk = talks.get(account.id);
    return {
      id: inboxAccountId(account.id),
      provider: account.provider,
      email: account.email,
      failed: Boolean(account.error),
      listed: rows.length,
      unread: rows.filter((row) => row.unread).length,
      awaitingReply: rows.filter((row) => row.awaitingReply).length,
      updatedAt: Math.max(rows[0] ? receivedAt(rows[0]) : 0, talk?.at ?? 0),
      conversation: talk?.id ?? '',
    };
  }

  private item(row: InboxMessage, talks: Map<string, { id: string; at: number }>): PhoneInboxItem {
    const talk = talks.get(row.key);
    return {
      id: inboxItemId(row.key),
      account: inboxAccountId(row.accountId),
      kind: kindOf(row),
      from: row.from,
      subject: row.subject,
      unread: row.unread,
      awaitingReply: row.awaitingReply === true,
      version: row.version ?? '',
      updatedAt: Math.max(receivedAt(row), talk?.at ?? 0),
      conversation: talk?.id ?? '',
    };
  }

  private findAccount(id: string): InboxAccount {
    const account = this.inbox.read().accounts.find((row) => inboxAccountId(row.id) === id);
    if (!account) throw new PhoneError('notFound');
    return account;
  }

  private find(id: string): InboxMessage {
    const row = this.inbox.read().messages.find((message) => inboxItemId(message.key) === id);
    if (!row) throw new PhoneError('notFound');
    return row;
  }
}
