import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InboxInsightsState, InboxReminder } from '@/common/platformTypes';
import { teamsChatFacts, whatsappChatFacts } from '@/process/services/workbarn/updates/inbox/chatFacts';
import {
  findMailboxes,
  MailInboxService,
  type MailConnection,
} from '@/process/services/workbarn/updates/MailInboxService';
import { harness, type FakeChat } from './fixtures';

const HOUR = 3_600_000;
let h: ReturnType<typeof harness>;
afterEach(() => h?.close());

const ALICE = 'Alice <alice@partner.example>';
/** A mailbox that is already known, so what arrives next counts as new mail. */
async function started(): Promise<void> {
  h = harness({ now: '2026-11-20T12:00:00Z', startDelayMs: 10 * 24 * HOUR });
  await h.inbox.check();
}
/** New mail arrives, is listed and compressed. */
async function arrive(id: string, subject: string, date: string, awaiting = true): Promise<void> {
  h.mails.push({ id, from: ALICE, subject, date });
  h.answers[subject] = { awaiting_reply: awaiting, reply_reason: awaiting ? 'Could you confirm by Friday?' : '' };
  await h.inbox.check();
  await h.settle();
}

describe('reply reminders for mail', () => {
  it('queues new main mail by itself, starts the reminder at once and shows it on the row and its topic', async () => {
    await started();
    const pushed: InboxInsightsState[] = [];
    h.insights.onChange((state) => pushed.push(state));
    h.mails.push(
      {
        id: 'ship',
        from: 'Shop <orders@shop.example>',
        subject: 'Your order has shipped',
        date: '2026-11-20T11:00:00Z',
      },
      {
        id: 'promo',
        from: 'Zillow <news@zillow.example>',
        subject: 'Zillow Newsletter',
        date: '2026-11-20T11:00:00Z',
        bulk: true,
      }
    );
    await arrive('ask', 'Contract terms', '2026-11-20T11:30:00Z');
    // Only the main mail went to the model; the user never opened it.
    expect(h.compress).toHaveBeenCalledTimes(1);

    const state = h.insights.state();
    expect(state.reminders).toHaveLength(1);
    expect(state.reminders[0]).toMatchObject({
      key: 'gmail-me:ask',
      provider: 'gmail',
      accountId: 'gmail-me',
      from: ALICE,
      subject: 'Contract terms',
      reason: 'Could you confirm by Friday?',
      since: '2026-11-20T11:30:00.000Z',
      lastRemindedAt: null,
      nextRemindAt: '2026-11-20T16:00:00.000Z',
    });
    expect(pushed.at(-1)?.reminders).toHaveLength(1);
    const row = h.inbox.read().messages.find((item) => item.key === 'gmail-me:ask');
    expect(row).toMatchObject({ awaitingReply: true, topicId: state.reminders[0].topicId, category: 'main' });
    expect(state.topics).toEqual([
      expect.objectContaining({
        id: row?.topicId,
        title: 'Contract terms',
        mailCount: 1,
        messageKeys: ['gmail-me:ask'],
      }),
    ]);
    expect(fs.existsSync(path.join(h.platform, 'inbox-reminders.json'))).toBe(true);
  });

  it('starts none when no reply is expected, the mail is older than 14 days, or the user answered already', async () => {
    await started();
    await arrive('fyi', 'For your information', '2026-11-20T11:00:00Z', false);
    h.mails.push({ id: 'old', from: ALICE, subject: 'Old request', date: '2026-11-01T10:00:00Z' });
    h.answers['Old request'] = { awaiting_reply: true, reply_reason: 'Please answer.' };
    h.mail.enqueue('gmail-me:old', 'low');
    await h.settle();
    h.sent.push({ to: 'alice@partner.example', subject: 'RE: Answered', date: '2026-11-20T11:20:00Z' });
    await arrive('done', 'Answered', '2026-11-20T11:10:00Z');
    expect(h.compress).toHaveBeenCalledTimes(3);
    expect(h.insights.state().reminders).toEqual([]);
  });

  it('announces an open reminder every four hours, and never after the user replied', async () => {
    await started();
    await arrive('ask', 'Contract terms', '2026-11-20T11:30:00Z');
    const due: InboxReminder[][] = [];
    h.insights.onDue((items) => due.push(items));
    h.advance(4 * HOUR - 60_000);
    await h.insights.tick();
    expect(due).toHaveLength(0);
    h.advance(60_000);
    await h.insights.tick();
    expect(due).toHaveLength(1);
    expect(due[0][0]).toMatchObject({ key: 'gmail-me:ask', lastRemindedAt: '2026-11-20T16:00:00.000Z' });
    h.advance(HOUR);
    await h.insights.tick();
    expect(due).toHaveLength(1);
    h.advance(3 * HOUR);
    await h.insights.tick();
    expect(due).toHaveLength(2);
    // The user answers from another mail program; the next announcement never happens.
    h.sent.push({ to: 'alice@partner.example', subject: 'Re: Contract terms', date: '2026-11-20T21:00:00Z' });
    h.advance(4 * HOUR);
    await h.insights.tick();
    expect(due).toHaveLength(2);
    expect(h.insights.state().reminders).toEqual([]);
  });

  it('ends the reminder when the owner’s reply shows up in the mailbox, asking every 5 minutes', async () => {
    await started();
    await arrive('ask', 'Contract terms', '2026-11-20T11:30:00Z');
    const asked = (): number =>
      h.callTool.mock.calls.filter(([, , args]) => String(args.query).startsWith('from:me')).length;
    const before = asked();
    h.sent.push({ to: 'alice@partner.example', subject: 'Re: Contract terms', date: '2026-11-20T12:01:00Z' });
    h.advance(4 * 60_000);
    await h.insights.tick();
    expect(asked()).toBe(before);
    expect(h.insights.state().reminders).toHaveLength(1);
    h.advance(60_000);
    await h.insights.tick();
    expect(asked()).toBe(before + 1);
    expect(h.insights.state().reminders).toEqual([]);
    expect(h.inbox.read().messages.find((row) => row.key === 'gmail-me:ask')?.awaitingReply).toBeUndefined();
  });

  it('asks again at once when someone looks, at most once a minute per mail, and tells listeners', async () => {
    await started();
    await arrive('ask', 'Contract terms', '2026-11-20T11:30:00Z');
    const asked = (): number =>
      h.callTool.mock.calls.filter(([, , args]) => String(args.query).startsWith('from:me')).length;
    const pushed: InboxInsightsState[] = [];
    h.insights.onChange((state) => pushed.push(state));
    const before = asked();
    // Looked at right after the reminder started: it was just asked about, so nobody is asked again.
    await h.insights.recheck();
    expect(asked()).toBe(before);
    // Still open a minute later: asked, nothing changes, nothing is pushed.
    h.advance(60_000);
    await h.insights.recheck();
    expect(asked()).toBe(before + 1);
    expect(pushed).toHaveLength(0);
    // The user answers in another mail program and looks again a minute later: the reminder ends and is pushed.
    h.sent.push({ to: 'alice@partner.example', subject: 'Re: Contract terms', date: '2026-11-20T12:01:30Z' });
    h.advance(60_000);
    await h.insights.recheck();
    expect(asked()).toBe(before + 2);
    expect(h.insights.state().reminders).toEqual([]);
    expect(pushed.at(-1)?.reminders).toEqual([]);
  });

  it('ends the reminder when the mail is archived or deleted, here or in the mail program', async () => {
    await started();
    await arrive('here', 'Archive me here', '2026-11-20T11:30:00Z');
    await arrive('there', 'Archive me there', '2026-11-20T11:40:00Z');
    expect(h.insights.state().reminders).toHaveLength(2);
    h.mails.find((mail) => mail.id === 'there')!.archived = true;
    await h.inbox.check();
    expect(h.insights.state().reminders.map((item) => item.key)).toEqual(['gmail-me:here']);
    h.insights.left(['gmail-me:here']);
    expect(h.insights.state().reminders).toEqual([]);
  });

  it('ends the reminders of the exchange when the user replies from the Messages page', async () => {
    await started();
    await arrive('first', 'Offer', '2026-11-20T11:30:00Z');
    await arrive('second', 'RE: Offer', '2026-11-20T11:40:00Z');
    await arrive('other', 'Something else', '2026-11-20T11:50:00Z');
    h.insights.replied('gmail-me:second');
    expect(h.insights.state().reminders.map((item) => item.key)).toEqual(['gmail-me:other']);
  });

  it('“no need to reply” removes the reminder for good, also when the mail is filed again', async () => {
    await started();
    await arrive('ask', 'Contract terms', '2026-11-20T11:30:00Z');
    const pushed: InboxInsightsState[] = [];
    h.insights.onChange((state) => pushed.push(state));
    const [reminder] = h.insights.state().reminders;
    expect(h.insights.dismiss(reminder.id).reminders).toEqual([]);
    expect(pushed.at(-1)?.reminders).toEqual([]);
    // The mail changes (an edited body) and is compressed again: still no reminder.
    h.mails.find((mail) => mail.id === 'ask')!.body = 'A different body now.';
    h.mail.enqueue('gmail-me:ask');
    await h.settle();
    expect(h.compress).toHaveBeenCalledTimes(2);
    expect(h.insights.state().reminders).toEqual([]);
    // A restart keeps both the open reminders and what was dismissed.
    expect(h.restart().insights.state().reminders).toEqual([]);
  });
});

describe('reply reminders for chats', () => {
  const chat = (
    id: string,
    name: string,
    fromMe: boolean,
    at: string,
    messageId = 'w1',
    isGroup = false
  ): FakeChat => ({
    id,
    name,
    isGroup,
    unread: fromMe ? 0 : 1,
    last: { id: messageId, fromMe, sender: fromMe ? 'Me' : name, text: 'hi', at },
  });

  it('reminds for a two-person chat whose newest message is the other person’s, not for groups or the user’s own', async () => {
    h = harness({ now: '2026-11-20T12:00:00Z', startDelayMs: 10 * 24 * HOUR });
    h.chats.push(
      chat('1@c.us', 'Dan', false, '2026-11-20T10:00:00Z'),
      chat('2@c.us', 'Eve', true, '2026-11-20T10:00:00Z'),
      chat('3@g.us', 'Family', false, '2026-11-20T10:00:00Z', 'w1', true),
      chat('4@c.us', 'Long ago', false, '2026-10-01T10:00:00Z')
    );
    await h.inbox.check();
    await h.insights.tick();
    expect(h.insights.state().reminders).toEqual([
      expect.objectContaining({
        key: 'whatsapp-me:1@c.us',
        provider: 'whatsapp',
        from: 'Dan',
        subject: 'Dan',
        reason: '',
        since: '2026-11-20T10:00:00.000Z',
        nextRemindAt: '2026-11-20T16:00:00.000Z',
      }),
    ]);
    expect(h.inbox.read().messages.find((row) => row.key === 'whatsapp-me:1@c.us')?.awaitingReply).toBe(true);

    // The user answers on the phone: the newest message is theirs now.
    h.chats[0] = chat('1@c.us', 'Dan', true, '2026-11-20T12:10:00Z', 'w2');
    await h.inbox.check();
    await h.insights.tick();
    expect(h.insights.state().reminders).toEqual([]);
  });

  it('ends a chat’s reminder once the user read the chat on the phone, and starts again with a new message', async () => {
    h = harness({ now: '2026-11-20T12:00:00Z', startDelayMs: 10 * 24 * HOUR });
    h.chats.push(chat('1@c.us', 'Dan', false, '2026-11-20T10:00:00Z'));
    await h.inbox.check();
    await h.insights.tick();
    expect(h.insights.state().reminders).toHaveLength(1);

    h.chats[0] = { ...h.chats[0], unread: 0 };
    await h.inbox.check();
    await h.insights.tick();
    expect(h.insights.state().reminders).toEqual([]);

    h.chats[0] = chat('1@c.us', 'Dan', false, '2026-11-20T12:30:00Z', 'w2');
    await h.inbox.check();
    await h.insights.tick();
    expect(h.insights.state().reminders.map((item) => item.from)).toEqual(['Dan']);
  });

  it('keeps a dismissed chat quiet until the other person writes again, and drops a chat that is gone', async () => {
    h = harness({ now: '2026-11-20T12:00:00Z', startDelayMs: 10 * 24 * HOUR });
    h.chats.push(
      chat('1@c.us', 'Dan', false, '2026-11-20T10:00:00Z'),
      chat('5@c.us', 'Fay', false, '2026-11-20T09:00:00Z')
    );
    await h.inbox.check();
    await h.insights.tick();
    const dan = h.insights.state().reminders.find((item) => item.from === 'Dan')!;
    h.insights.dismiss(dan.id);
    await h.inbox.check();
    await h.insights.tick();
    expect(h.insights.state().reminders.map((item) => item.from)).toEqual(['Fay']);
    // Answered from the Messages page: closed at once, and not reopened before the list shows the reply.
    h.insights.replied('whatsapp-me:5@c.us');
    await h.insights.tick();
    expect(h.insights.state().reminders).toEqual([]);

    h.chats[0] = chat('1@c.us', 'Dan', false, '2026-11-20T12:30:00Z', 'w9');
    h.chats.splice(1, 1);
    await h.inbox.check();
    await h.insights.tick();
    expect(h.insights.state().reminders.map((item) => [item.from, item.since])).toEqual([
      ['Dan', '2026-11-20T12:30:00.000Z'],
    ]);
  });

  it('reads who wrote last and whether a chat has two people only when the listing says so', () => {
    const teams = JSON.stringify({
      value: [
        {
          id: 'one',
          chatType: 'oneOnOne',
          members: [
            { userId: 'u-me', email: 'me@company.example' },
            { userId: 'u-bob', email: 'bob@company.example' },
          ],
          lastMessagePreview: { id: 'p1', from: { user: { id: 'u-bob' } } },
        },
        {
          id: 'group',
          chatType: 'group',
          members: [{ userId: 'u-me', email: 'me@company.example' }],
          lastMessagePreview: { id: 'p2', from: { user: { id: 'u-me' } } },
        },
        // A system message and a chat where the account is not among the members: nothing can be said.
        {
          id: 'system',
          chatType: 'oneOnOne',
          members: [{ userId: 'u-me', email: 'me@company.example' }],
          lastMessagePreview: { id: 'p3', from: { application: { id: 'bot' } } },
        },
        {
          id: 'unknown',
          chatType: 'oneOnOne',
          members: [{ userId: 'u-x', email: 'x@company.example' }],
          lastMessagePreview: { id: 'p4', from: { user: { id: 'u-x' } } },
        },
      ],
    });
    expect([...teamsChatFacts(teams, 'outlook-me#teams', 'Me@Company.example')]).toEqual([
      ['outlook-me#teams:one', { direct: true, fromMe: false, version: 'p1' }],
      ['outlook-me#teams:group', { direct: false, fromMe: true, version: 'p2' }],
    ]);
    const whatsapp = JSON.stringify({
      chats: [
        { id: '1@c.us', isGroup: false, last: { id: 'a', fromMe: false } },
        { id: '2@g.us', isGroup: true, last: { id: 'b', fromMe: false } },
        { id: 'status@broadcast', isGroup: false, last: { id: 'c', fromMe: false } },
        { id: '3@c.us', last: { id: 'd', fromMe: false } },
      ],
    });
    expect([...whatsappChatFacts(whatsapp, 'wa')]).toEqual([
      ['wa:1@c.us', { direct: true, fromMe: false, version: 'a' }],
      ['wa:2@g.us', { direct: false, fromMe: false, version: 'b' }],
    ]);
    expect(whatsappChatFacts('not json', 'wa').size).toBe(0);
  });
});

describe('reply state from the mail service', () => {
  const outlook: MailConnection = {
    name: 'outlook-me',
    command: 'node.exe',
    args: ['D:\\rt\\ms-365-mcp-server\\dist\\index.js', '--expected-username', 'me@company.example'],
    env: {},
  };

  it('Outlook: a newer message from the owner in the same conversation is a reply; a missing mail is gone', async () => {
    const dir = fs.mkdtempSync(path.join(process.cwd(), 'reports', 'inbox-reply-'));
    let conversation: Array<{ from: string; sentDateTime: string; isDraft?: boolean }> = [];
    let gone = false;
    let sent: Array<{ to: string; subject: string; sentDateTime: string }> = [];
    const callTool = vi.fn(async (_connection: MailConnection, tool: string, args: Record<string, unknown>) => {
      if (tool === 'get-mail-message') {
        if (gone) throw new Error('ErrorItemNotFound: The specified object was not found in the store.');
        expect(args).toEqual({ messageId: 'm1', select: 'conversationId' });
        return JSON.stringify({ conversationId: "conv'1" });
      }
      if (tool === 'list-mail-folder-messages') {
        expect(args.mailFolderId).toBe('sentitems');
        return JSON.stringify({
          value: sent.map((item) => ({
            subject: item.subject,
            sentDateTime: item.sentDateTime,
            toRecipients: [{ emailAddress: { address: item.to } }],
          })),
        });
      }
      expect(tool).toBe('list-mail-messages');
      expect(args.filter).toBe("conversationId eq 'conv''1'");
      return JSON.stringify({
        value: conversation.map((item, index) => ({
          id: `c${index}`,
          from: { emailAddress: { address: item.from } },
          sentDateTime: item.sentDateTime,
          isDraft: item.isDraft ?? false,
        })),
      });
    });
    try {
      expect(findMailboxes([outlook])[0].email).toBe('me@company.example');
      const service = new MailInboxService(dir, {
        connections: async () => [outlook],
        callTool,
        notify: vi.fn(),
        now: () => new Date('2026-11-20T12:00:00Z'),
      });
      const mail = { key: 'outlook-me:m1', from: 'Bob <bob@y.com>', subject: 'Plan', since: '2026-11-20T10:00:00Z' };
      conversation = [
        { from: 'bob@y.com', sentDateTime: '2026-11-20T10:00:00Z' },
        // The owner's earlier mail and an unsent draft do not count.
        { from: 'me@company.example', sentDateTime: '2026-11-20T09:00:00Z' },
        { from: 'Me@Company.example', sentDateTime: '2026-11-20T11:00:00Z', isDraft: true },
      ];
      expect(await service.replyState(mail)).toBe('open');
      // A new mail to the same person answers it only when it is about the same matter.
      const guide = { ...mail, subject: 'Re: Guide for our year-end inventory update in Business Central' };
      sent = [
        {
          to: 'bob@y.com',
          subject: 'Recording of today’s Business Central call',
          sentDateTime: '2026-11-20T11:00:00Z',
        },
        { to: 'eve@y.com', subject: guide.subject, sentDateTime: '2026-11-20T11:00:00Z' },
        { to: 'bob@y.com', subject: guide.subject, sentDateTime: '2026-11-20T09:00:00Z' },
      ];
      expect(await service.replyState(guide)).toBe('open');
      sent.push({
        to: 'Bob@y.com',
        subject: 'Year-end inventory count in Business Central',
        sentDateTime: '2026-11-20T11:10:00Z',
      });
      expect(await service.replyState(guide)).toBe('replied');
      expect(await service.replyState(mail)).toBe('open');
      conversation.push({ from: 'Me@Company.example', sentDateTime: '2026-11-20T11:30:00Z' });
      expect(await service.replyState(mail)).toBe('replied');
      // The conversation id is asked once per mail.
      expect(callTool.mock.calls.filter(([, tool]) => tool === 'get-mail-message')).toHaveLength(1);
      gone = true;
      expect(await service.replyState({ ...mail, key: 'outlook-me:m2' })).toBe('gone');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
