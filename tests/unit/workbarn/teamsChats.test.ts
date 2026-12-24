import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  findMailboxes,
  MailInboxService,
  type MailConnection,
} from '@/process/services/workbarn/updates/MailInboxService';
import {
  chatTitle,
  parseTeamsChats,
  teamsText,
  teamsTranscript,
} from '@/process/services/workbarn/updates/chats/teamsChats';
import { parseWhatsAppChats, whatsappTranscript } from '@/process/services/workbarn/updates/chats/whatsappChats';

const ME = 'me@company.example';
const work = (preset: string): MailConnection => ({
  name: 'outlook-work',
  command: 'node.exe',
  args: [
    'guard.mjs',
    '--',
    'node.exe',
    'D:\\rt\\ms-365-mcp-server\\dist\\index.js',
    '--org-mode',
    '--preset',
    preset,
    '--expected-username',
    ME,
  ],
  env: {},
});
const member = (userId: string, displayName: string, email: string) => ({ userId, displayName, email });
const message = (id: string, from: string, name: string, at: string, content: string, type = 'message') => ({
  id,
  messageType: type,
  createdDateTime: at,
  deletedDateTime: null,
  from: { user: { id: from, displayName: name }, application: null, device: null },
  body: { contentType: 'html', content },
});
const CHATS = JSON.stringify({
  value: [
    {
      id: '19:abc@unq.gbl.spaces',
      topic: null,
      chatType: 'oneOnOne',
      webUrl: 'https://teams.microsoft.com/l/chat/19%3Aabc',
      viewpoint: { lastMessageReadDateTime: '2026-10-29T10:00:00Z' },
      members: [member('u-me', 'Alex Chen', ME), member('u-sam', 'Sam Lee', 'sam@company.example')],
      lastMessagePreview: message(
        'm2',
        'u-sam',
        'Sam Lee',
        '2026-10-29T10:27:00Z',
        '<p>We have a beta&nbsp;version</p>'
      ),
    },
    {
      id: '19:grp@thread.v2',
      topic: 'Example Team',
      chatType: 'group',
      webUrl: null,
      viewpoint: { lastMessageReadDateTime: '2026-10-29T11:00:00Z' },
      members: [member('u-me', 'Alex Chen', ME), member('u-j', 'Jordan Kim', 'j@company.example')],
      lastMessagePreview: message('m9', 'u-me', 'Alex Chen', '2026-10-29T10:50:00Z', 'Done'),
    },
    { id: '19:empty@thread.v2', topic: 'Empty', members: [], lastMessagePreview: null },
  ],
});

describe('Teams chats', () => {
  it('turns HTML message bodies into plain text', () => {
    expect(teamsText('<p>Hi&nbsp;<b>there</b></p><p>Line 2 &amp; more</p><attachment id="1"></attachment>')).toBe(
      'Hi there\nLine 2 & more'
    );
  });

  it('lists one row per chat with its newest message, unread only for others’ new messages', () => {
    const rows = parseTeamsChats(CHATS, 'outlook-work#teams', ME);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      key: 'outlook-work#teams:19:abc@unq.gbl.spaces',
      provider: 'teams',
      from: 'Sam Lee',
      subject: 'Sam Lee',
      preview: 'We have a beta version',
      unread: true,
      isAd: false,
      version: 'm2',
      link: 'https://teams.microsoft.com/l/chat/19%3Aabc',
    });
    // My own last message is never unread; a group chat shows its topic.
    expect(rows[1]).toMatchObject({ subject: 'Example Team', unread: false });
  });

  it('names a chat without a topic after the other members', () => {
    expect(
      chatTitle({ members: [member('u-me', 'Me', ME), member('a', 'A', 'a@x'), member('b', 'B', 'b@x')] }, 'u-me')
    ).toBe('A, B');
  });

  it('reads a chat as a transcript, oldest first, without system events', () => {
    const chat = JSON.stringify({
      topic: 'Example Team',
      members: [member('u-me', 'Alex Chen', ME), member('u-j', 'Jordan Kim', 'j@company.example')],
    });
    const messages = JSON.stringify({
      value: [
        message('m3', 'u-me', 'Alex Chen', '2026-10-29T10:50:00Z', '<p>Thanks, merged.</p>'),
        message('m2', 'u-j', 'Jordan Kim', '2026-10-29T10:40:00Z', '<p>PR #19 is <b>ready</b></p>'),
        message('m1', '', '', '2026-10-29T10:00:00Z', '<systemEventMessage/>', 'systemEventMessage'),
      ],
    });
    const detail = teamsTranscript('k', chat, messages, ME);
    expect(detail.subject).toBe('Example Team');
    expect(detail.to).toEqual(['Alex Chen <me@company.example>', 'Jordan Kim <j@company.example>']);
    expect(detail.body).toBe(
      'Jordan Kim (2026-10-29 10:40 UTC): PR #19 is ready\n\nMe (2026-10-29 10:50 UTC): Thanks, merged.'
    );
    expect(detail.html).toContain('<b>ready</b>');
    expect(detail.html?.indexOf('PR #19')).toBeLessThan(detail.html?.indexOf('Thanks, merged.') ?? 0);
    // A one-to-one chat: my message on the right, no names repeated over the bubbles.
    expect(detail.html).toContain('class="msg me start"');
    expect(detail.html).not.toContain('class="who"');
    expect(detail.from).toBe('Alex Chen');
  });
});

describe('Teams in the Messages service', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-teams-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('adds a Teams account only for a Microsoft connection started with the teams preset', () => {
    expect(findMailboxes([work('mail,calendar')]).map((box) => box.id)).toEqual(['outlook-work']);
    expect(findMailboxes([work('mail,calendar,teams')]).map((box) => [box.id, box.provider])).toEqual([
      ['outlook-work', 'outlook'],
      ['outlook-work#teams', 'teams'],
    ]);
  });

  const setup = (chats: () => string) => {
    const notify = vi.fn();
    const callTool = vi.fn(async (_connection: MailConnection, tool: string, args: Record<string, unknown>) => {
      if (tool === 'list-mail-folder-messages') return JSON.stringify({ value: [] });
      if (tool === 'list-chats') return chats();
      if (tool === 'get-chat')
        return JSON.stringify({ topic: 'Example Team', members: [member('u-me', 'Alex Chen', ME)] });
      if (tool === 'list-chat-messages')
        return JSON.stringify({ value: [message('m2', 'u-j', 'Jordan Kim', '2026-10-29T10:40:00Z', 'Hi')] });
      if (tool === 'send-chat-message') return JSON.stringify({ id: 'sent', args });
      throw new Error('unexpected ' + tool);
    });
    let now = new Date('2026-10-29T12:00:00Z');
    const service = new MailInboxService(dir, {
      connections: async () => [work('mail,calendar,teams')],
      callTool,
      notify,
      now: () => now,
    });
    return { service, callTool, notify, setNow: (value: string) => (now = new Date(value)) };
  };

  it('lists Teams chats next to the mailbox and announces a new message in a known chat', async () => {
    let chats = CHATS;
    const { service, callTool, notify, setNow } = setup(() => chats);
    let state = await service.check();
    expect(state.accounts.map((account) => [account.id, account.provider])).toEqual([
      ['outlook-work', 'outlook'],
      ['outlook-work#teams', 'teams'],
    ]);
    expect(state.messages.filter((row) => row.provider === 'teams')).toHaveLength(2);
    expect(callTool.mock.calls.find(([, tool]) => tool === 'list-chats')?.[2]).toMatchObject({
      expand: ['lastMessagePreview', 'members'],
    });
    expect(notify).not.toHaveBeenCalled();
    // Same chat, newer message: announced once.
    chats = CHATS.replace('"m2"', '"m3"').replace('2026-10-29T10:27:00Z', '2026-10-29T12:30:00Z');
    setNow('2026-10-29T12:35:00Z');
    state = await service.check();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1]).toMatchObject({ provider: 'teams', version: 'm3' });
    expect(state.messages.filter((row) => row.provider === 'teams')).toHaveLength(2);
  });

  it('announces only what someone else wrote and the user has not read yet', async () => {
    const chat = (id: string, author: string | null, readAt = '2026-10-29T10:00:00Z') => ({
      id: '19:one@unq.gbl.spaces',
      chatType: 'oneOnOne',
      members: [member('u-me', 'Alex Chen', ME), member('u-j', 'Jordan Kim', 'j@company.example')],
      viewpoint: { lastMessageReadDateTime: readAt },
      lastMessagePreview: {
        id,
        createdDateTime: '2026-10-29T12:30:00Z',
        body: { content: 'Hi' },
        from: author ? { user: { id: author, displayName: author === 'u-me' ? 'Alex Chen' : 'Jordan Kim' } } : null,
      },
    });
    let current = chat('p0', 'u-j');
    const { service, notify, setNow } = setup(() => JSON.stringify({ value: [current] }));
    await service.check();
    setNow('2026-10-29T12:00:00Z');
    service.markSeen();
    // The user's own message, a system event, and a message already read in Teams.
    for (const next of [chat('p1', 'u-me'), chat('p2', null), chat('p3', 'u-j', '2026-10-29T12:30:00Z')]) {
      current = next;
      const state = await service.check();
      expect(notify).not.toHaveBeenCalled();
      expect(state.newCount).toBe(next.lastMessagePreview.id === 'p3' ? 1 : 0);
    }
    current = chat('p4', 'u-j');
    await service.check();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]).toEqual([1, expect.objectContaining({ version: 'p4', from: 'Jordan Kim' })]);
  });

  it('reads a chat and sends a reply to it as plain text', async () => {
    const { service, callTool } = setup(() => CHATS);
    const key = 'outlook-work#teams:19:grp@thread.v2';
    const detail = await service.readMessage(key, { html: true });
    expect(detail.body).toContain('Jordan Kim');
    expect(callTool.mock.calls.find(([, tool]) => tool === 'list-chat-messages')?.[2]).toMatchObject({
      chatId: '19:grp@thread.v2',
    });
    expect((await service.readMessage(key)).html).toBeUndefined();
    const { draftId } = await service.saveReplyDraft(key, 'Sounds good\nSee you <then>');
    expect(await service.sendDraft(key, draftId)).toMatchObject({ sent: true });
    expect(callTool.mock.calls.find(([, tool]) => tool === 'send-chat-message')?.[2]).toEqual({
      chatId: '19:grp@thread.v2',
      body: { contentType: 'html', content: 'Sounds good<br>See you &lt;then&gt;' },
    });
    // A reply is sent once; the same id cannot send again.
    expect((await service.sendDraft(key, draftId)).sent).toBe(false);
    expect(await service.mailboxIds()).toEqual(['outlook-work']);
  });
});

describe('WhatsApp chats', () => {
  const whatsapp: MailConnection = {
    name: 'whatsapp-me',
    command: 'node.exe',
    args: ['D:\\rt\\whatsapp-mcp\\server.mjs', '--data', 'D:\\data\\wa', '--account', 'WhatsApp'],
    env: {},
  };
  const chats = JSON.stringify({
    status: 'open',
    phone: '+15550001',
    chats: [
      {
        id: '15550002@s.whatsapp.net',
        name: 'Ann',
        isGroup: false,
        unread: 2,
        last: { id: 'm2', fromMe: false, sender: 'Ann', at: '2026-11-03T10:05:00.000Z', text: 'dinner\ntonight?' },
      },
      {
        id: '120363@g.us',
        name: 'Family',
        isGroup: true,
        unread: 0,
        last: { id: 'g9', fromMe: true, sender: 'Me', at: '2026-11-03T09:00:00.000Z', text: 'ok' },
      },
      { id: 'empty@s.whatsapp.net', name: 'Nobody', unread: 1, last: null },
    ],
  });
  const chat = JSON.stringify({
    id: '15550002@s.whatsapp.net',
    name: 'Ann',
    isGroup: false,
    messages: [
      { id: 'm1', fromMe: true, sender: 'Me', at: '2026-11-03T10:00:00.000Z', text: 'hi <b>' },
      { id: 'm2', fromMe: false, sender: 'Ann', at: '2026-11-03T10:05:00.000Z', text: 'dinner\ntonight?' },
    ],
  });

  it('finds the connector and lists one row per chat, unread only when the newest message is not mine', () => {
    expect(findMailboxes([whatsapp])).toMatchObject([{ id: 'whatsapp-me', provider: 'whatsapp', email: 'WhatsApp' }]);
    const { phone, rows } = parseWhatsAppChats(chats, 'whatsapp-me');
    expect(phone).toBe('+15550001');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      key: 'whatsapp-me:15550002@s.whatsapp.net',
      provider: 'whatsapp',
      from: 'Ann',
      subject: 'Ann',
      preview: 'dinner tonight?',
      unread: true,
      isAd: false,
      version: 'm2',
    });
    expect(rows[1]).toMatchObject({ from: 'Me', subject: 'Family', unread: false });
  });

  it('turns a chat into a transcript for the AI and escaped bubbles for the reader', () => {
    const detail = whatsappTranscript('whatsapp-me:15550002@s.whatsapp.net', chat);
    expect(detail.subject).toBe('Ann');
    expect(detail.to).toEqual(['Ann']);
    expect(detail.body).toBe('Me (2026-11-03 10:00 UTC): hi <b>\n\nAnn (2026-11-03 10:05 UTC): dinner\ntonight?');
    expect(detail.html).toContain('hi &lt;b&gt;');
    expect(detail.html).toContain('dinner<br>tonight?');
    expect(detail.html).toContain('background:#d9fdd3');
  });

  it('shows WhatsApp files as open links and tells the AI where they are', () => {
    const withFiles = JSON.stringify({
      id: '15550002@s.whatsapp.net',
      name: 'Ann',
      isGroup: false,
      messages: [
        {
          id: 'f/1',
          fromMe: false,
          sender: 'Ann',
          at: '2026-11-03T10:00:00.000Z',
          text: 'contract',
          file: {
            kind: 'document',
            name: 'a<b>.pdf',
            type: 'application/pdf',
            size: 2048,
            saved: 'D:\\x\\a.pdf',
            downloadable: true,
          },
        },
        {
          id: 'f2',
          fromMe: false,
          sender: 'Ann',
          at: '2026-11-03T10:01:00.000Z',
          text: '',
          file: { kind: 'video', name: '', size: 0, saved: '', downloadable: true },
        },
      ],
    });
    const detail = whatsappTranscript('whatsapp-me:15550002@s.whatsapp.net', withFiles);
    expect(detail.body).toContain('contract [file saved at D:\\x\\a.pdf]');
    expect(detail.body).toContain(
      '[file not saved yet: whatsapp_download chat_id 15550002@s.whatsapp.net message_id f2]'
    );
    expect(detail.html).toContain('href="workbarn-whatsapp-file:f%2F1"');
    expect(detail.html).toContain('a&lt;b&gt;.pdf');
    expect(detail.html).not.toContain('a<b>.pdf');
    expect(detail.html).toContain('href="workbarn-whatsapp-file:f2"');
  });

  describe('in the Messages service', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-wa-'));
    });
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const setup = (
      callTool = vi.fn(async (_c: MailConnection, tool: string) => (tool === 'whatsapp_read_chat' ? chat : chats))
    ) => {
      const login = vi.fn(async () => undefined);
      const service = new MailInboxService(dir, {
        connections: async () => [whatsapp],
        callTool,
        notify: vi.fn(),
        now: () => new Date('2026-11-03T12:00:00Z'),
        login,
      });
      return { service, callTool, login };
    };

    it('shows the linked number as the account and keeps chat marks locally', async () => {
      const { service, callTool } = setup();
      const state = await service.check();
      expect(state.accounts).toMatchObject([
        { id: 'whatsapp-me', provider: 'whatsapp', email: '+15550001', error: null },
      ]);
      expect(state.messages.map((row) => row.isAd)).toEqual([false, false]);
      const key = 'whatsapp-me:15550002@s.whatsapp.net';
      const read = await service.applyAction(key, 'read');
      expect(read.messages.find((row) => row.key === key)?.unread).toBe(false);
      await expect(service.applyAction(key, 'delete')).rejects.toThrow('WhatsApp chats cannot');
      expect(callTool.mock.calls.map(([, tool]) => tool)).toEqual(['whatsapp_list_chats']);
    });

    it('reads the chat and sends a reply only through the confirmed send tool', async () => {
      const { service, callTool } = setup();
      const key = 'whatsapp-me:15550002@s.whatsapp.net';
      expect((await service.readMessage(key)).body).toContain('dinner');
      const { draftId } = await service.saveReplyDraft(key, 'Yes, 7pm');
      expect(callTool.mock.calls.map(([, tool]) => tool)).toEqual(['whatsapp_read_chat']);
      expect(await service.sendDraft(key, draftId)).toMatchObject({ sent: true });
      expect(callTool.mock.calls.at(-1)?.slice(1)).toEqual([
        'whatsapp_send',
        { chat_id: '15550002@s.whatsapp.net', text: 'Yes, 7pm' },
      ]);
    });

    it('downloads a chat file through the connector and returns its local path', async () => {
      const saved = path.join(dir, 'a.pdf');
      const callTool = vi.fn(async (_c: MailConnection, tool: string) =>
        tool === 'whatsapp_download' ? JSON.stringify({ path: saved, kind: 'document' }) : chats
      );
      const { service } = setup(callTool);
      const key = 'whatsapp-me:15550002@s.whatsapp.net';
      expect(await service.whatsappFile(key, 'f1')).toBe(saved);
      expect(callTool.mock.calls.at(-1)?.slice(1)).toEqual([
        'whatsapp_download',
        { chat_id: '15550002@s.whatsapp.net', message_id: 'f1' },
      ]);
      callTool.mockImplementation(async () => 'Message not found');
      await expect(service.whatsappFile(key, 'f1')).rejects.toThrow('Message not found');
      callTool.mockImplementation(async () => JSON.stringify({ path: 'relative.pdf' }));
      await expect(service.whatsappFile(key, 'f1')).rejects.toThrow('could not be saved');
    });

    it('links WhatsApp from the sign-in button', async () => {
      const { service, login } = setup();
      await service.reconnect('whatsapp-me');
      expect(login).toHaveBeenCalledWith(whatsapp);
    });

    it('keeps the number shown while WhatsApp is briefly unreachable', async () => {
      const fail = vi.fn(async (): Promise<string> => {
        throw new Error('WhatsApp is still connecting; try again shortly.');
      });
      await setup().service.check();
      const state = await setup(fail).service.check();
      expect(state.accounts[0]).toMatchObject({ email: '+15550001', error: expect.stringContaining('connecting') });
    });
  });
});
