import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxMessage } from '@/common/platformTypes';
import {
  actionConnection,
  findMailboxes,
  MailInboxService,
  parseOutlookMessages,
  type ConnectionAdmin,
  type MailConnection,
} from '@/process/services/workbarn/updates/MailInboxService';
import {
  buildMailConnection,
  outlookAuthEnv,
  type NewConnection,
} from '@/process/services/workbarn/updates/inbox/mailAccounts';

const gmail: MailConnection = {
  name: 'gmail-me',
  command: 'node.exe',
  args: ['D:\\rt\\gmail-mcp\\server.mjs', '--account', 'me@gmail.com'],
  env: {},
};
const outlook: MailConnection = {
  name: 'outlook-work',
  command: 'node.exe',
  args: [
    'D:\\rt\\mail-guard\\guard.mjs',
    '--label',
    'Work',
    '--',
    'real-node.exe',
    'D:\\rt\\ms-365-mcp-server\\dist\\index.js',
    '--preset',
    'mail,calendar,teams',
    '--expected-username',
    'me@company.example',
  ],
  env: { A: '1' },
};
const row = (
  key: string,
  accountId: string,
  provider: InboxMessage['provider'],
  extra: Partial<InboxMessage> = {}
) => ({
  key,
  accountId,
  provider,
  from: 'Alice <a@x.example>',
  subject: 'Hello',
  preview: '',
  receivedAt: '2026-10-30T10:00:00.000Z',
  unread: true,
  isAd: false,
  link: null,
  ...extra,
});

describe('message actions', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-actions-'));
    fs.writeFileSync(
      path.join(dir, 'inbox.json'),
      JSON.stringify({
        seenAt: null,
        accounts: [],
        known: {},
        adRules: {},
        marks: {},
        messages: [
          row('gmail-me:g1', 'gmail-me', 'gmail'),
          row('outlook-work:o1', 'outlook-work', 'outlook'),
          row('outlook-work#teams:19:c@thread', 'outlook-work#teams', 'teams', { version: 'm1' }),
        ],
      })
    );
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const setup = () => {
    const callTool = vi.fn(async () => 'ok');
    const service = new MailInboxService(dir, {
      connections: async () => [gmail, outlook],
      callTool,
      notify: vi.fn(),
      now: () => new Date('2026-10-30T12:00:00Z'),
    });
    const find = (state: { messages: InboxMessage[] }, key: string) => state.messages.find((item) => item.key === key);
    return { service, callTool, find };
  };

  it('changes Gmail through the flagged connection, which agents do not have', async () => {
    const { service, callTool, find } = setup();
    let state = await service.applyAction('gmail-me:g1', 'read');
    expect(find(state, 'gmail-me:g1')?.unread).toBe(false);
    state = await service.applyAction('gmail-me:g1', 'star');
    expect(find(state, 'gmail-me:g1')?.starred).toBe(true);
    const calls = callTool.mock.calls as unknown as Array<[MailConnection, string, Record<string, unknown>]>;
    expect(calls[0][0].args).toContain('--mailbox-actions');
    expect(calls.map(([, tool, args]) => [tool, args])).toEqual([
      ['gmail_modify', { message_id: 'g1', remove_labels: ['UNREAD'] }],
      ['gmail_modify', { message_id: 'g1', add_labels: ['STARRED'] }],
    ]);
    expect(gmail.args).not.toContain('--mailbox-actions');
  });

  it('moves mail to Trash on delete and removes it from the list; archive leaves the inbox', async () => {
    const { service, callTool, find } = setup();
    const state = await service.applyAction('gmail-me:g1', 'delete');
    expect(find(state, 'gmail-me:g1')).toBeUndefined();
    expect(callTool.mock.calls.at(-1)?.slice(1)).toEqual(['gmail_trash', { message_id: 'g1' }]);
    await service.applyAction('outlook-work:o1', 'archive');
    expect(callTool.mock.calls.at(-1)?.slice(1)).toEqual([
      'move-mail-message',
      { messageId: 'o1', body: { DestinationId: 'archive' } },
    ]);
    expect(service.read().messages.map((item) => item.provider)).toEqual(['teams']);
  });

  it('changes Outlook read state and flag behind the guard; its star stays local', async () => {
    const { service, callTool, find } = setup();
    await service.applyAction('outlook-work:o1', 'read');
    await service.applyAction('outlook-work:o1', 'flag');
    const state = await service.applyAction('outlook-work:o1', 'star');
    const calls = callTool.mock.calls as unknown as Array<[MailConnection, string, Record<string, unknown>]>;
    expect(calls.map(([, tool, args]) => [tool, args])).toEqual([
      ['update-mail-message', { messageId: 'o1', body: { isRead: true } }],
      ['update-mail-message', { messageId: 'o1', body: { flag: { flagStatus: 'flagged' } } }],
    ]);
    expect(calls[0][0].command).toBe('real-node.exe');
    expect(calls[0][0].args[0]).toContain('ms-365-mcp-server');
    expect(calls[0][0].args.join(' ')).not.toContain('guard');
    expect(find(state, 'outlook-work:o1')).toMatchObject({ unread: false, flagged: true, starred: true });
  });

  it('keeps Teams marks locally, and a new message in the chat is unread again', async () => {
    const { service, callTool, find } = setup();
    const key = 'outlook-work#teams:19:c@thread';
    await service.applyAction(key, 'star');
    const state = await service.applyAction(key, 'read');
    expect(find(state, key)).toMatchObject({ unread: false, starred: true });
    expect(callTool).not.toHaveBeenCalled();
    await expect(service.applyAction(key, 'delete')).rejects.toThrow('Teams chats cannot');
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'inbox.json'), 'utf8'));
    stored.messages.find((item: InboxMessage) => item.key === key).version = 'm2';
    stored.messages.find((item: InboxMessage) => item.key === key).unread = true;
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify(stored));
    expect(find(service.read(), key)).toMatchObject({ unread: true, starred: true });
  });

  it('tells its listener after a change was saved (the desk assistant follows), not after a refusal', async () => {
    const { service, callTool } = setup();
    const saved = vi.fn();
    service.onSaved = saved;
    await service.applyAction('gmail-me:g1', 'read');
    expect(saved).toHaveBeenCalledTimes(1);
    callTool.mockRejectedValueOnce(new Error('Gmail API 403'));
    await expect(service.applyAction('gmail-me:g1', 'delete')).rejects.toThrow('403');
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it('leaves the list unchanged when the mailbox refuses', async () => {
    const { service, callTool, find } = setup();
    callTool.mockRejectedValueOnce(new Error('Gmail API 403'));
    await expect(service.applyAction('gmail-me:g1', 'delete')).rejects.toThrow('403');
    expect(find(service.read(), 'gmail-me:g1')).toBeTruthy();
  });

  it('drops a message that was already deleted or moved in Outlook instead of failing', async () => {
    const { service, callTool, find } = setup();
    callTool.mockRejectedValueOnce(
      new Error(
        'Microsoft Graph API error: 404 Not Found - {"error":{"code":"ErrorItemNotFound","message":"The specified object was not found in the store."}}'
      )
    );
    const state = await service.applyAction('outlook-work:o1', 'read');
    expect(find(state, 'outlook-work:o1')).toBeUndefined();
    expect(find(service.read(), 'gmail-me:g1')).toBeTruthy();
  });

  it('removes mail that left the inbox in Outlook at the next check, but keeps older mail outside the page', async () => {
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'inbox.json'), 'utf8'));
    stored.known = { 'outlook-work': ['outlook-work:o1'] };
    stored.messages = [
      row('outlook-work:deleted', 'outlook-work', 'outlook', { receivedAt: '2026-10-30T11:00:00.000Z' }),
      row('outlook-work:kept', 'outlook-work', 'outlook', { receivedAt: '2026-10-30T10:30:00.000Z' }),
      row('outlook-work:old', 'outlook-work', 'outlook', { receivedAt: '2026-10-01T10:00:00.000Z' }),
    ];
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify(stored));
    // A full page (20 rows) from 10:00 to 11:30 that no longer has the 11:00 message.
    const page = Array.from({ length: 20 }, (_, index) => ({
      id: index === 0 ? 'kept' : 'fresh' + index,
      subject: 'Mail ' + index,
      from: { emailAddress: { name: 'Bob', address: 'bob@company.example' } },
      receivedDateTime:
        index === 0
          ? '2026-10-30T10:30:00Z'
          : new Date(Date.parse('2026-10-30T11:30:00Z') - index * 60_000).toISOString(),
      isRead: true,
      bodyPreview: '',
    }));
    page[19] = { ...page[19], receivedDateTime: '2026-10-30T10:00:00Z' };
    const callTool = vi.fn(async (_c: MailConnection, tool: string) =>
      tool === 'list-mail-folder-messages' ? JSON.stringify({ value: page }) : 'ok'
    );
    const service = new MailInboxService(dir, {
      connections: async () => [outlook],
      callTool,
      notify: vi.fn(),
      now: () => new Date('2026-10-30T12:00:00Z'),
    });
    const state = await service.check();
    const keys = state.messages.map((item) => item.key);
    expect(keys).not.toContain('outlook-work:deleted');
    expect(keys).toContain('outlook-work:kept');
    expect(keys).toContain('outlook-work:old');
  });

  it('signs a Gmail mailbox in again and checks it', async () => {
    const login = vi.fn(async () => undefined);
    const callTool = vi.fn(async (_c: MailConnection, tool: string) =>
      tool === 'gmail_search'
        ? 'id: g9\ndate: Mon, 2 Nov 2026 10:00:00 +0000\nfrom: A <a@x.example>\nsubject: Hi\nsnippet: hey'
        : JSON.stringify({ value: [] })
    );
    const service = new MailInboxService(dir, {
      connections: async () => [gmail, outlook],
      callTool,
      notify: vi.fn(),
      now: () => new Date('2026-11-02T12:00:00Z'),
      login,
    });
    const state = await service.reconnect('gmail-me');
    expect(login).toHaveBeenCalledWith(gmail);
    expect(state.accounts.find((account) => account.id === 'gmail-me')?.error).toBeNull();
    await expect(service.reconnect('gone')).rejects.toThrow('no longer connected');
  });

  /** A backend stand-in: connections in memory, changed through the admin calls. */
  const adminFor = (list: MailConnection[]) => {
    const admin: ConnectionAdmin = {
      build: (kind, email, existing) =>
        buildMailConnection(kind, email, {
          root: 'D:\\wb',
          node: 'node.exe',
          taken: existing.map((item) => item.name),
        }),
      create: vi.fn(async (item: NewConnection) => {
        list.push(item.connection);
        return item.connection;
      }),
      remove: vi.fn(async (connection: MailConnection) => {
        list.splice(list.indexOf(connection), 1);
      }),
      setEnv: vi.fn(async (connection: MailConnection, env: Record<string, string>) => {
        const updated = { ...connection, env };
        list.splice(list.indexOf(connection), 1, updated);
        return updated;
      }),
      outlookEnv: (email) => outlookAuthEnv('D:\\wb', email),
    };
    return admin;
  };

  it('signs Outlook (and its Teams account) in again in a sign-in folder of its own', async () => {
    const list = [outlook];
    const admin = adminFor(list);
    const login = vi.fn(async () => undefined);
    const service = new MailInboxService(dir, {
      connections: async () => [...list],
      callTool: vi.fn(async () => JSON.stringify({ value: [] })),
      notify: vi.fn(),
      now: () => new Date('2026-11-02T12:00:00Z'),
      login,
      admin,
    });
    await service.reconnect('outlook-work#teams');
    const signedIn = (login.mock.calls as unknown as Array<[MailConnection]>)[0][0];
    expect(signedIn.name).toBe('outlook-work');
    // The old environment stays; the sign-in moves to the mailbox's own folder.
    expect(signedIn.env.A).toBe('1');
    expect(signedIn.env.MS365_MCP_TOKEN_CACHE_PATH).toContain(path.join('mcp-auth', 'ms365', 'me@company.example'));
    expect(signedIn.env.MS365_MCP_USE_KEYTAR).toBe('0');
    // Once moved, a later sign-in does not change the connection again.
    await service.reconnect('outlook-work');
    expect(admin.setEnv).toHaveBeenCalledTimes(1);
  });

  it('adds a mailbox, signs it in and lists it; a failed sign-in removes it again', async () => {
    const list: MailConnection[] = [gmail];
    const admin = adminFor(list);
    let fail = true;
    const login = vi.fn(async () => {
      if (fail) throw new Error('Authenticated Microsoft account does not match');
    });
    const service = new MailInboxService(dir, {
      connections: async () => [...list],
      callTool: vi.fn(async () => JSON.stringify({ value: [] })),
      notify: vi.fn(),
      now: () => new Date('2026-11-02T12:00:00Z'),
      login,
      admin,
    });
    await expect(service.addAccount('outlook-work', ' IT@Example.com ')).rejects.toThrow('does not match');
    expect(admin.remove).toHaveBeenCalledTimes(1);
    expect(list).toEqual([gmail]);

    fail = false;
    const state = await service.addAccount('outlook-work', 'IT@Example.com');
    const added = list.find((item) => item.name === 'outlook-it-example-com');
    expect(added?.args).toContain('--org-mode');
    expect(added?.args.at(-1)).toBe('it@example.com');
    expect(state.accounts.map((account) => account.email)).toContain('it@example.com');

    await expect(service.addAccount('outlook-work', 'it@example.com')).rejects.toThrow('already added');
    await expect(service.addAccount('gmail', 'not-an-address')).rejects.toThrow('not an email address');
  });

  it('sends the user’s own reply without the Windows dialog, and an agent’s hand-over through it', async () => {
    const { service, callTool } = setup();
    const calls = callTool.mock.calls as unknown as Array<[MailConnection, string, Record<string, unknown>]>;
    // Outlook: the user's click calls Microsoft's connector directly; a hand-over goes through mail-guard.
    await service.sendDraft('outlook-work:o1', 'd1', { byUser: true });
    expect(calls.at(-1)?.[1]).toBe('send-draft-message');
    expect(calls.at(-1)?.[0].command).toBe('real-node.exe');
    await service.sendDraft('outlook-work:o1', 'd2');
    expect(calls.at(-1)?.[0].args.join(' ')).toContain('guard.mjs');
    // Gmail: the connector skips its own dialog only with --sent-by-user.
    await service.sendDraft('gmail-me:g1', 'd3', { byUser: true });
    expect(calls.at(-1)?.slice(1)).toEqual(['gmail_send_draft', { draft_id: 'd3' }]);
    expect(calls.at(-1)?.[0].args).toContain('--sent-by-user');
    await service.sendDraft('gmail-me:g1', 'd4');
    expect(calls.at(-1)?.[0].args).not.toContain('--sent-by-user');
    // Teams: a chat reply the user sent goes straight to Microsoft too.
    const key = 'outlook-work#teams:19:c@thread';
    const { draftId } = await service.saveReplyDraft(key, 'On my way');
    await service.sendDraft(key, draftId, { byUser: true });
    expect(calls.at(-1)?.[1]).toBe('send-chat-message');
    expect(calls.at(-1)?.[0].command).toBe('real-node.exe');
    // The agents' own connection settings are never changed.
    expect(gmail.args).not.toContain('--sent-by-user');
    expect(outlook.args.join(' ')).toContain('guard.mjs');
  });

  it('calls the Microsoft connector directly only when it sits behind the guard', () => {
    const boxes = findMailboxes([outlook, gmail]);
    const direct = actionConnection(boxes[0]);
    expect(direct.command).toBe('real-node.exe');
    expect(direct.env).toEqual({ A: '1' });
    const plain = {
      ...outlook,
      args: ['D:\\rt\\ms-365-mcp-server\\dist\\index.js', '--expected-username', 'x@y.example'],
    };
    expect(actionConnection(findMailboxes([plain])[0]).command).toBe('node.exe');
  });

  it('reads Outlook flags from the message list', () => {
    const output = JSON.stringify({
      value: [
        {
          id: 'o1',
          subject: 'Hi',
          receivedDateTime: '2026-10-30T10:00:00Z',
          isRead: true,
          flag: { flagStatus: 'flagged' },
          from: { emailAddress: { name: 'A', address: 'a@x.example' } },
        },
      ],
    });
    expect(parseOutlookMessages(output, findMailboxes([outlook])[0])[0].flagged).toBe(true);
  });
});
