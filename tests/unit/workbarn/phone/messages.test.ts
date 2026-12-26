import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxMessage, InboxState } from '@/common/platformTypes';
import { stripWorkbarnContext } from '@/common/platformTypes';
import { PhoneConversations } from '@process/services/workbarn/phone/conversations';
import { inboxAccountId, inboxItemId, PhoneMessages } from '@process/services/workbarn/phone/messages';
import { startBackend } from './phoneBackend';

const DAY = 24 * 60 * 60_000;
const row = (key: string, days: number, extra: Partial<InboxMessage> = {}): InboxMessage => ({
  key,
  accountId: 'box',
  provider: 'outlook',
  from: 'Ann',
  subject: key,
  preview: '',
  receivedAt: new Date(Date.now() - days * DAY).toISOString(),
  unread: false,
  isAd: false,
  link: null,
  ...extra,
});
const rows = [
  row('box:new', 1),
  row('box:chat', 2, { provider: 'teams', version: 'v2' }),
  row('box:ad', 1, { isAd: true }),
  row('box:notice', 1, { category: 'routine' }),
  row('box:old', 30),
  row('box:waiting', 30, { awaitingReply: true }),
  row('box:talked', 30),
  row('chats:one', 3, {
    accountId: 'chats#teams',
    provider: 'teams',
    unread: true,
    awaitingReply: true,
    version: 'v1',
  }),
  row('chats:two', 0, { accountId: 'chats#teams', provider: 'teams', fromMe: true }),
];
const accounts = [
  { id: 'box', provider: 'outlook', email: 'me@x.com', checkedAt: null, error: null },
  { id: 'chats#teams', provider: 'teams', email: 'me@x.com', checkedAt: null, error: 'expired' },
  { id: 'empty', provider: 'gmail', email: 'me@g.com', checkedAt: null, error: null },
];
const agent = (id: string, acp: string) => ({ id, source: 'generated', agent: { acp_backend: acp }, agent_id: acp });
const talk = { id: 't1', status: 'finished', extra: { workbarn_inbox: 'box:talked' }, assistant: { id: 'a-claude' } };

let backend: Awaited<ReturnType<typeof startBackend>>;
let messages: PhoneMessages;
const readMessage = vi.fn(async (key: string) => ({
  key,
  from: 'Ann',
  to: ['me'],
  cc: [],
  subject: key,
  receivedAt: '',
  truncated: false,
  html: '<b>x</b>',
  body: `BODY ${key}`,
}));

beforeEach(async () => {
  readMessage.mockClear();
  const items = [
    { ...talk, modified_at: Date.now() - DAY / 2 },
    { id: 'gone-part', modified_at: Date.now(), extra: { workbarn_inbox: 'box:new', workbarn_thread: 'deleted' } },
    { id: 'all', modified_at: Date.now(), extra: { workbarn_inbox: 'all' } },
  ];
  backend = await startBackend({
    '/api/conversations': { items, id: 'made' },
    '/api/conversations/t1': talk,
    '/api/conversations/t1/messages': {
      items: [{ id: 'm1', type: 'text', position: 'right', content: { content: 'Earlier' } }],
    },
    '/api/assistants': [agent('a-claude', 'claude'), agent('a-codex', 'codex')],
    '/api/agents/management': [],
  });
  const conversations: PhoneConversations = new PhoneConversations({
    backendPort: () => backend.port,
    projectName: () => '',
    prepare: async (_endpoint, body) => body,
    task: () => null,
    stopFollowing: () => {},
    t: (key) => key,
    messageContext: (key, more) => messages.context(key, more),
    inboxContext: (account) => messages.assistantContext(account),
  });
  const read = () => ({ accounts, messages: rows }) as unknown as InboxState;
  messages = new PhoneMessages({ read, readMessage }, conversations, () => 'Mail');
});
afterEach(() => backend.close());

const sent = (): { path: string; content: string } => {
  const last = backend.writes.findLast((write) => write.path.endsWith('/messages'))!;
  return { path: last.path, content: (last.body as { content: string }).content };
};

describe('PhoneMessages', () => {
  it('lists what the inbox of each account has, however old, without advertising and notices', async () => {
    const all = await messages.list();
    const list = all.filter((item) => item.account === inboxAccountId('box'));
    expect(list.map((item) => item.subject)).toEqual(['box:talked', 'box:new', 'box:chat', 'box:old', 'box:waiting']);
    expect(all.filter((item) => item.account === inboxAccountId('chats#teams'))).toMatchObject([
      { subject: 'chats:two', unread: false },
      { subject: 'chats:one', unread: true, awaitingReply: true },
    ]);
    expect(all).toHaveLength(7);
    expect(list[0]).toMatchObject({ id: inboxItemId('box:talked'), conversation: 't1', kind: 'email' });
    // A part whose conversation was deleted is none.
    expect(list[1].conversation).toBe('');
    expect(list[2]).toMatchObject({ kind: 'teams', version: 'v2' });
  });

  it('tells every account with its counts, also an empty one and one that cannot be read', async () => {
    expect(await messages.accounts()).toMatchObject([
      { id: inboxAccountId('box'), email: 'me@x.com', listed: 5, unread: 0, awaitingReply: 1, failed: false },
      { id: inboxAccountId('chats#teams'), provider: 'teams', listed: 2, unread: 1, awaitingReply: 1, failed: true },
      { id: inboxAccountId('empty'), listed: 0, updatedAt: 0, conversation: '' },
    ]);
    const view = await messages.overview(inboxAccountId('chats#teams'));
    expect(view.messages.map((item) => [item.subject, item.fromMe])).toEqual([
      ['chats:two', true],
      ['chats:one', false],
    ]);
    await expect(messages.overview('account-000000000000000000000000')).rejects.toMatchObject({ code: 'notFound' });
  });

  it('starts the lasting conversation of an account, which is told of that account only, and goes on in it', async () => {
    const id = inboxAccountId('chats#teams');
    expect(await messages.talk(id, 'What is new?', { agent: 'claude' })).toBe('made');
    const mark = { workbarn_inbox: 'all', workbarn_inbox_account: 'chats#teams', workbarn_inbox_total: true };
    const created = backend.writes.find((write) => write.path === '/api/conversations')!.body;
    expect(created).toMatchObject({ name: 'Teams me@x.com', extra: mark });
    expect(stripWorkbarnContext(sent().content).trim()).toBe('What is new?');
    expect(sent().content).toContain('key: chats:one');
    expect(sent().content).not.toContain('key: box:new');
    const total = { id: 't1', status: 'finished', modified_at: Date.now(), extra: mark, assistant: { id: 'a-claude' } };
    backend.answers['/api/conversations'] = { items: [total], id: 'made' };
    backend.answers['/api/conversations/t1'] = total;
    expect(await messages.talk(id, 'And now?', {})).toBe('t1');
    expect((await messages.accounts())[1].conversation).toBe('t1');
    // One more beside it is not taken for the lasting one.
    await messages.start(id, 'Something else', { agent: 'claude' });
    const second = backend.writes.findLast((write) => write.path === '/api/conversations')!.body;
    expect(second).toMatchObject({ extra: { workbarn_inbox_account: 'chats#teams', workbarn_inbox_total: false } });
  });

  it('reads one with its text only, and nothing that is not listed in the inbox', async () => {
    const item = await messages.read(inboxItemId('box:chat'));
    expect(item).toMatchObject({ body: 'BODY box:chat', to: ['me'] });
    expect(item).not.toHaveProperty('html');
    await expect(messages.read('mail-000000000000000000000000')).rejects.toMatchObject({ code: 'notFound' });
  });

  it('starts a conversation that the Messages page knows as its own, with the mail out of sight', async () => {
    expect(await messages.talk(inboxItemId('box:new'), 'Sum up', { agent: 'claude' })).toBe('made');
    const created = backend.writes.find((write) => write.path === '/api/conversations')!.body;
    expect(created).toMatchObject({ name: 'Mail: box:new', extra: { workbarn_inbox: 'box:new' } });
    expect(sent().path).toBe('/api/conversations/made/messages');
    expect(stripWorkbarnContext(sent().content).trim()).toBe('Sum up');
    expect(sent().content).toContain('BODY box:new');
    expect(sent().content).toContain('from my phone');
  });

  it('goes on in the conversation it has, and gives the mail to an agent that takes over', async () => {
    expect(await messages.talk(inboxItemId('box:talked'), 'More', {})).toBe('t1');
    expect(sent().path).toBe('/api/conversations/t1/messages');
    expect(stripWorkbarnContext(sent().content).trim()).toBe('More');
    expect(sent().content).not.toContain('BODY');
    await messages.talk(inboxItemId('box:talked'), 'You now', { agent: 'a-codex' });
    expect(sent().path).toBe('/api/conversations/made/messages');
    expect(sent().content).toContain('BODY box:talked');
    expect(sent().content).toContain('Earlier');
  });
});
