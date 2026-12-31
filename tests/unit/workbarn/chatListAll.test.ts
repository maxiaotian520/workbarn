/**
 * Regression: the Messages page showed only today's and yesterday's Teams/WhatsApp chats. Only the newest 20 chats
 * were read, and mail and chats shared one cap of 200 rows, so busy mailboxes pushed every older chat out. Now every
 * chat is read (Teams in pages, a full pass every CHAT_FULL_MS) and chats do not count against the mail cap.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_FULL_MS,
  CHAT_PAGE,
  MailInboxService,
  nextPageLink,
  WHATSAPP_CHATS,
  type MailConnection,
} from '@/process/services/workbarn/updates/MailInboxService';

const ME = 'me@company.example';
const work: MailConnection = {
  name: 'outlook-work',
  command: 'node.exe',
  args: [
    'guard.mjs',
    '--',
    'node.exe',
    'D:\\rt\\ms-365-mcp-server\\dist\\index.js',
    '--org-mode',
    '--preset',
    'mail,teams',
    '--expected-username',
    ME,
  ],
  env: {},
};
const whatsapp: MailConnection = {
  name: 'whatsapp-me',
  command: 'node.exe',
  args: ['D:\\rt\\whatsapp-mcp\\server.mjs', '--data', 'D:\\data\\wa', '--account', 'WhatsApp'],
  env: {},
};

const day = (n: number): string => new Date(Date.UTC(2026, 10, 17) - n * 86_400_000).toISOString();
const chat = (n: number) => ({
  id: `19:chat${n}@thread.v2`,
  topic: `Chat ${n}`,
  chatType: 'group',
  members: [{ userId: 'u-me', displayName: 'Alex Chen', email: ME }],
  lastMessagePreview: {
    id: `m${n}`,
    createdDateTime: day(n + 1),
    from: { user: { id: 'u-x', displayName: 'Someone' } },
    body: { contentType: 'html', content: `hello ${n}` },
  },
});
// 250 mails, all newer than every chat but the first (mail from the last few hours).
const MAIL = JSON.stringify({
  value: Array.from({ length: 250 }, (_, n) => ({
    id: `mail${n}`,
    subject: `Mail ${n}`,
    from: { emailAddress: { name: 'Sender', address: 'sender@example.com' } },
    receivedDateTime: new Date(Date.UTC(2026, 10, 17, 12) - n * 60_000).toISOString(),
    isRead: true,
    bodyPreview: '',
  })),
});

const teams = (rows: { provider: string }[]) => rows.filter((row) => row.provider === 'teams');

describe('all chats are listed', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-allchats-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reads the next-page link of a Graph list', () => {
    expect(nextPageLink(JSON.stringify({ '@odata.nextLink': 'https://graph/next', value: [] }))).toBe(
      'https://graph/next'
    );
    expect(nextPageLink(JSON.stringify({ value: [] }))).toBeUndefined();
    expect(nextPageLink('not json')).toBeUndefined();
  });

  it('keeps every Teams chat however much mail there is, reading all pages in a full pass', async () => {
    let chats = Array.from({ length: 80 }, (_, n) => chat(n));
    const callTool = vi.fn(async (_c: MailConnection, tool: string, args: Record<string, unknown>) => {
      if (tool === 'list-mail-folder-messages') return MAIL;
      if (tool !== 'list-chats') throw new Error('unexpected ' + tool);
      const first = !args.skiptoken;
      const page = first ? chats.slice(0, CHAT_PAGE) : chats.slice(CHAT_PAGE);
      return JSON.stringify({
        value: page,
        ...(first && chats.length > CHAT_PAGE ? { '@odata.nextLink': 'next' } : {}),
      });
    });
    let now = new Date('2026-11-17T12:00:00Z');
    const service = new MailInboxService(dir, {
      connections: async () => [work],
      callTool,
      notify: vi.fn(),
      now: () => now,
    });

    let state = await service.check();
    expect(teams(state.messages)).toHaveLength(80);
    // Mail has its own cap per mailbox.
    expect(state.messages.filter((row) => row.provider === 'outlook')).toHaveLength(150);
    const listCalls = () => callTool.mock.calls.filter(([, tool]) => tool === 'list-chats');
    expect(listCalls()).toHaveLength(2);
    expect(listCalls()[1][2]).toMatchObject({ skiptoken: 'next', top: CHAT_PAGE });

    // Between full passes only the newest page is read; the older chats stay.
    now = new Date(now.getTime() + 30_000);
    callTool.mockClear();
    state = await service.check();
    expect(listCalls()).toHaveLength(1);
    expect(teams(state.messages)).toHaveLength(80);

    // A full pass drops a chat that no longer exists.
    chats = chats.filter((_, n) => n !== 70);
    now = new Date(now.getTime() + CHAT_FULL_MS);
    state = await service.check();
    expect(teams(state.messages)).toHaveLength(79);
    expect(teams(state.messages).some((row) => row.subject === 'Chat 70')).toBe(false);
  });

  it('asks WhatsApp for up to WHATSAPP_CHATS chats and keeps old ones', async () => {
    const chats = JSON.stringify({
      status: 'open',
      phone: '+15550001',
      chats: Array.from({ length: 17 }, (_, n) => ({
        id: `1555000${n}@s.whatsapp.net`,
        name: `Friend ${n}`,
        isGroup: false,
        unread: 0,
        lastAt: day(n * 100),
        last: { id: `w${n}`, fromMe: false, sender: `Friend ${n}`, at: day(n * 100), text: 'hi' },
      })),
    });
    const callTool = vi.fn(async () => chats);
    const service = new MailInboxService(dir, {
      connections: async () => [whatsapp],
      callTool,
      notify: vi.fn(),
      now: () => new Date('2026-11-17T12:00:00Z'),
    });
    const state = await service.check();
    expect(callTool.mock.calls[0][2]).toEqual({ limit: WHATSAPP_CHATS });
    expect(state.messages.filter((row) => row.provider === 'whatsapp')).toHaveLength(17);
  });
});
