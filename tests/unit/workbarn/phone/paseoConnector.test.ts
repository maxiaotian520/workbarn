import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startEntrance } from './fakeEntrance.mjs';

type Option = { id: string; currentValue: string; options: Array<{ value: string; name: string }> };
type Update = {
  sessionUpdate: string;
  messageId?: string;
  title?: string;
  content?: { text: string };
  configOptions?: Option[];
};
type Permission = { options: Array<{ optionId: string; name: string; kind: string }>; toolCall: { title: string } };

let folder: string;
let entrance: Awaited<ReturnType<typeof startEntrance>>;
let child: ChildProcessWithoutNullStreams;
let updates: Array<Update & { sessionId: string }>;
let permissions: Array<Permission & { id: string }>;
let pending: Map<number, { resolve: (value: never) => void; reject: (error: Error) => void }>;
let next: number;

const start = (): void => {
  child = spawn(process.execPath, [path.resolve('connectors/paseo/server.mjs')], {
    env: {
      ...process.env,
      WORKBARN_BRIDGE_SESSION: path.join(folder, 'session.json'),
      WORKBARN_BRIDGE_STATE: path.join(folder, 'state'),
      WORKBARN_BRIDGE_GROUPS: path.join(folder, 'groups'),
      WORKBARN_BRIDGE_BUSY_MS: '20',
      WORKBARN_BRIDGE_IDLE_MS: '30',
      WORKBARN_BRIDGE_MAIL_MS: '30',
      WORKBARN_BRIDGE_START_MS: '3000',
    },
  });
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.method === 'session/update')
      updates.push({ sessionId: message.params.sessionId, ...message.params.update });
    else if (message.method) permissions.push({ id: message.id, ...message.params });
    else if (message.error) pending.get(message.id)?.reject(new Error(message.error.message));
    else pending.get(message.id)?.resolve(message.result as never);
  });
};
const send = (message: object): void => void child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const call = <T = Record<string, never>>(method: string, params: object = {}): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const id = next++;
    pending.set(id, { resolve: resolve as (value: never) => void, reject });
    send({ id, method, params });
  });
const text = (kind: string): string =>
  updates
    .filter((row) => row.sessionUpdate === kind)
    .map((row) => row.content?.text)
    .join('|');
const prompt = (sessionId: string, value: string) =>
  call<{ stopReason: string }>('session/prompt', { sessionId, prompt: [{ type: 'text', text: value }] });
const choose = (optionId: string): void =>
  send({ id: permissions.at(-1)!.id, result: { outcome: { outcome: 'selected', optionId } } });

beforeEach(async () => {
  folder = mkdtempSync(path.join(tmpdir(), 'paseo-connector-'));
  entrance = await startEntrance(path.join(folder, 'session.json'), folder);
  updates = [];
  permissions = [];
  pending = new Map();
  next = 1;
  start();
});
afterEach(async () => {
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.stdin.end();
  await gone;
  await entrance.close();
  rmSync(folder, { recursive: true, force: true });
});

describe('Paseo connector', () => {
  it('creates nothing in Workbarn until the first message, then follows the turn to its end', async () => {
    expect(await call('initialize')).toMatchObject({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
    const { sessionId } = await call<{ sessionId: string }>('session/new', { cwd: folder, mcpServers: [] });
    await call('session/set_config_option', { sessionId, configId: 'model', value: 'a-gemini|neon' });
    await call('session/set_config_option', { sessionId, configId: 'mode', value: 'search' });
    expect(entrance.calls).toEqual([]);
    const turn = prompt(sessionId, 'Do it');
    await vi.waitFor(() => expect(permissions).toHaveLength(1));
    // Several ways to allow of one kind: Paseo's Auto Accept does not answer such a request.
    expect(permissions[0].options.map((row) => row.kind)).toEqual(['allow_once', 'allow_once', 'reject_once']);
    choose('proceed_once');
    expect(await turn).toEqual({ stopReason: 'end_turn' });
    expect(entrance.calls).toEqual([
      {
        route: '/conversations',
        body: { workspace: folder, agent: 'a-gemini', model: 'neon', effort: 'medium', search: true, text: 'Do it' },
      },
      { route: '/conversations/made-1/approve', body: { approval: 'call-1', value: 'proceed_once' } },
    ]);
    expect(text('agent_message_chunk')).toBe('Working|, done: proceed_once');
    expect(text('user_message_chunk')).toBe('');
    // Opened again later, also by a new process, it is still the same conversation.
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
    updates = [];
    start();
    await call('session/load', { sessionId, cwd: folder, mcpServers: [] });
    expect(text('user_message_chunk')).toBe('Do it');
    expect(text('agent_message_chunk')).toBe('Working, done: proceed_once');
  });

  it('starts a conversation of a group where the group belongs', async () => {
    mkdirSync(path.join(folder, 'groups'));
    const groups = {
      Mail: { group: 'inbox' },
      Fleet: { workspace: folder },
      Box: { account: 'account-1' },
      Lab: { app: 'app_1' },
    };
    writeFileSync(path.join(folder, 'groups', 'groups.json'), JSON.stringify(groups));
    for (const [name, place] of [
      ['Chats', { workspace: '' }],
      ['Mail', { workspace: '', group: 'inbox' }],
      ['Fleet', { workspace: folder }],
      ['Box', { workspace: '', account: 'account-1' }],
      ['Lab', { workspace: '', app: 'app_1' }],
    ] as const) {
      const cwd = path.join(folder, 'groups', name);
      const { sessionId } = await call<{ sessionId: string }>('session/new', { cwd, mcpServers: [] });
      const asked = permissions.length;
      const turn = prompt(sessionId, 'Hi');
      await vi.waitFor(() => expect(permissions).toHaveLength(asked + 1));
      expect(entrance.calls.findLast((row) => row.route === '/conversations')?.body).toEqual({
        ...place,
        agent: 'auto',
        model: '',
        effort: '',
        search: false,
        text: 'Hi',
      });
      choose('proceed_once');
      await turn;
    }
  });

  it('lists the conversations of a folder and shows what is said at the computer', async () => {
    const row = entrance.chat('c1', 'Existing');
    entrance.say(row, 'user', 'Hello');
    entrance.say(row, 'assistant', 'Hi');
    const list = await call<{ sessions: Array<{ sessionId: string; title: string }> }>('session/list', { cwd: folder });
    expect(list.sessions).toMatchObject([{ sessionId: 'c1', title: 'Existing' }]);
    expect(await call('session/list', { cwd: path.join(folder, 'other') })).toEqual({ sessions: [] });
    await call('session/load', { sessionId: 'c1', cwd: folder, mcpServers: [] });
    expect([text('user_message_chunk'), text('agent_message_chunk')]).toEqual(['Hello', 'Hi']);
    entrance.say(row, 'user', 'From the computer');
    entrance.say(row, 'assistant', 'Seen <!--task:do');
    await vi.waitFor(() => expect(text('agent_message_chunk')).toBe('Hi|Seen '));
    expect(text('user_message_chunk')).toBe('Hello|From the computer');
  });

  it('gives what was said while Paseo had the conversation closed as new messages, once', async () => {
    const row = entrance.chat('c1', 'Existing');
    entrance.say(row, 'user', 'Hello');
    entrance.say(row, 'assistant', 'Hi');
    const reopen = async (): Promise<void> => {
      child.stdin.end();
      await new Promise((resolve) => child.once('exit', resolve));
      updates = [];
      start();
      await call('session/load', { sessionId: 'c1', cwd: folder, mcpServers: [] });
    };
    await call('session/load', { sessionId: 'c1', cwd: folder, mcpServers: [] });
    entrance.say(row, 'assistant', 'Still open');
    await vi.waitFor(() => expect(text('agent_message_chunk')).toBe('Hi|Still open'));
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
    // A program that does not have the conversation open.
    start();
    entrance.say(row, 'user', 'While closed');
    entrance.say(row, 'assistant', 'Done');
    await reopen();
    // The history is what Paseo knows already; it ignores that part.
    expect([text('user_message_chunk'), text('agent_message_chunk')]).toEqual(['Hello', 'Hi|Still open']);
    await vi.waitFor(() => expect(text('agent_message_chunk')).toBe('Hi|Still open|Done'));
    expect(text('user_message_chunk')).toBe('Hello|While closed');
    await reopen();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(text('agent_message_chunk')).toBe('Hi|Still open|Done');
    expect(text('user_message_chunk')).toBe('Hello|While closed');
    // Said at the computer while a message from the phone is being answered.
    const turn = prompt('c1', 'Go');
    await vi.waitFor(() => expect(permissions).toHaveLength(1));
    entrance.say(row, 'user', 'And this');
    await vi.waitFor(() => expect(text('agent_message_chunk')).toContain('> 你在电脑上发的：And this'));
    choose('proceed_once');
    expect(await turn).toEqual({ stopReason: 'end_turn' });
    expect(text('user_message_chunk')).toBe('Hello|While closed');
  });

  const open = (sessionId: string) => call('session/load', { sessionId, cwd: folder, mcpServers: [] });
  const again = async (sessionId: string): Promise<void> => {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
    updates = [];
    start();
    await open(sessionId);
  };
  const mail = { from: 'Ann <ann@x.com>', subject: 'Offer', to: ['me@x.com'], cc: [], truncated: false };
  const received = { receivedAt: '2026-12-25T10:00:00Z', conversation: '' };

  it('shows a mail, and starts the conversation about it with the first message', async () => {
    entrance.inbox.set('mail-1', { id: 'mail-1', kind: 'email', ...mail, ...received, body: 'Hi\n![x](http://t/p)' });
    await open('mail-1');
    const shown = text('agent_message_chunk');
    expect(shown).toContain('**Offer**');
    expect(shown).toContain('Ann \\<ann@x.com>');
    // A picture in it is not loaded: that would tell the sender it was opened.
    expect(shown).toContain('Hi  \n!\\[x]');
    expect(entrance.calls).toEqual([]);
    const turn = prompt('mail-1', 'Summarise');
    await vi.waitFor(() => expect(permissions).toHaveLength(1));
    choose('proceed_once');
    expect(await turn).toEqual({ stopReason: 'end_turn' });
    expect(entrance.calls[0]).toMatchObject({
      route: '/conversations',
      body: { message: 'mail-1', text: 'Summarise' },
    });
    expect(entrance.calls[0].body).not.toHaveProperty('workspace');
    await again('mail-1');
    expect(text('agent_message_chunk')).toBe(`${shown}|Working, done: proceed_once`);
    expect(text('user_message_chunk')).toBe('Summarise');
    // Deleted at the computer: the mail is still shown, and can be talked about anew.
    entrance.chats.clear();
    entrance.inbox.get('mail-1').conversation = '';
    await again('mail-1');
    expect(text('agent_message_chunk')).toBe(shown);
  });

  it('adds only the new messages of a chat, and what was said about it at the computer', async () => {
    const item = { id: 'mail-2', kind: 'teams', ...mail, ...received, body: 'Ann (2026-12-25 10:00 UTC): One' };
    entrance.inbox.set('mail-2', item);
    await open('mail-2');
    const first = text('agent_message_chunk');
    expect(first).toMatch(/^\*\*Teams：Offer\*\*\n\n\*\*Ann\*\* \d\d-\d\d \d\d:\d\d {2}\nOne$/);
    item.body += '\n\nMe (2026-12-25 10:05 UTC): Two';
    await vi.waitFor(() => expect(text('agent_message_chunk')).toMatch(/One\|\*\*我\*\* .* {2}\nTwo$/));
    const both = text('agent_message_chunk');
    const row = entrance.chat('c9', 'About it');
    entrance.say(row, 'user', 'Reply yes');
    entrance.say(row, 'assistant', 'Draft');
    item.conversation = 'c9';
    await vi.waitFor(() => expect(text('agent_message_chunk')).toBe(`${both}|Draft`));
    expect(text('user_message_chunk')).toBe('Reply yes');
    await again('mail-2');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(text('agent_message_chunk')).toBe(`${both}|Draft`);
  });

  it('shows the messages of an account, then only newer ones from others, and talks about all of them', async () => {
    const id = 'account-1';
    const message = { from: 'Ann <ann@x.com>', subject: 'Offer', preview: 'Hi\n![x](http://t/p)', version: '' };
    const one = { ...message, id: 'mail-1', receivedAt: received.receivedAt, unread: true, awaitingReply: true };
    const counts = { listed: 1, unread: 1, awaitingReply: 1, failed: false, updatedAt: 1, conversation: '' };
    const item = { id, provider: 'outlook', email: 'me@x.com', ...counts, messages: [{ ...one, fromMe: false }] };
    entrance.inbox.set(id, item);
    await open(id);
    const first = text('agent_message_chunk');
    expect(first).toContain('**Outlook me@x.com**\n\n未读 1 条，等你回复 1 条');
    expect(first).toMatch(/- 🔵 \*\*Ann\*\* \d\d-\d\d \d\d:\d\d · 等你回复 {2}\n {2}Offer：Hi !\\\[x\]/);
    const later = (minute: number, from: string, fromMe: boolean) => ({
      ...one,
      id: from,
      from,
      fromMe,
      unread: false,
      awaitingReply: false,
      receivedAt: `2026-12-25T10:0${minute}:00Z`,
    });
    item.messages = [later(2, 'Me', true), later(1, 'Bob', false), ...item.messages];
    await vi.waitFor(() => expect(text('agent_message_chunk')).toMatch(/\|\*\*新消息 1 条\*\*\n\n- \*\*Bob\*\*/));
    expect(text('agent_message_chunk')).not.toContain('**Me**');
    const turn = prompt(id, 'What matters?');
    await vi.waitFor(() => expect(permissions).toHaveLength(1));
    choose('proceed_once');
    await turn;
    expect(entrance.calls[0]).toMatchObject({ route: '/conversations', body: { message: id, text: 'What matters?' } });
  });

  const values = (options: Option[]) => Object.fromEntries(options.map((row) => [row.id, row.currentValue]));
  const load = async (): Promise<Option[]> =>
    (await call<{ configOptions: Option[] }>('session/load', { sessionId: 'c1', cwd: folder, mcpServers: [] }))
      .configOptions;
  const set = async (configId: string, value: string): Promise<Option[]> =>
    (await call<{ configOptions: Option[] }>('session/set_config_option', { sessionId: 'c1', configId, value }))
      .configOptions;
  const answered = async (value: string): Promise<unknown> => {
    const asked = permissions.length;
    const turn = prompt('c1', value);
    await vi.waitFor(() => expect(permissions).toHaveLength(asked + 1));
    choose('proceed_once');
    await turn;
    return entrance.calls.findLast((row) => row.route.endsWith('/messages'))?.body;
  };

  it('offers Auto, every agent and Power Search, and passes on only what was changed', async () => {
    entrance.chat('c1', 'Existing');
    const options = await load();
    expect(options[0].options.map((row) => row.name)).toEqual(['Auto（自动选 AI）', 'Claude · Opus', 'Gemini · Neon']);
    expect(values(options)).toEqual({ model: 'a-claude|opus', thought_level: 'high', mode: 'normal' });
    expect(await answered('Plain')).toEqual({ text: 'Plain' });
    expect(values(await set('mode', 'search')).mode).toBe('search');
    expect(await answered('Look it up')).toEqual({ text: 'Look it up', search: true });
    expect(values(await set('model', 'a-gemini|neon'))).toMatchObject({ thought_level: 'medium' });
    await set('thought_level', 'low');
    await expect(set('model', 'nobody|x')).rejects.toThrow('没有接受');
    expect(await answered('You do it')).toEqual({ text: 'You do it', agent: 'a-gemini', model: 'neon', effort: 'low' });
    // Auto has no effort of its own, and says whom it chose.
    expect(values(await set('model', 'auto'))).toEqual({ model: 'auto', mode: 'search' });
    entrance.setups.set('c1', { ...entrance.plain, reason: 'code' });
    await answered('Anyone');
    expect(updates.filter((row) => row.title?.startsWith('Auto')).map((row) => row.title)).toEqual([
      'Auto 选了 Claude · Opus：code',
    ]);
  });

  it('keeps an agent chosen at the computer when Paseo restores its own', async () => {
    entrance.chat('c1', 'Existing');
    await load();
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
    updates = [];
    start();
    entrance.setups.set('c1', { ...entrance.plain, agent: 'a-gemini', model: 'neon', effort: 'low' });
    expect(values(await load()).model).toBe('a-gemini|neon');
    expect(values(await set('model', 'a-claude|opus')).model).toBe('a-gemini|neon');
    await vi.waitFor(() => {
      const told = updates.findLast((row) => row.sessionUpdate === 'config_option_update');
      expect(told && values(told.configOptions!).model).toBe('a-gemini|neon');
    });
    expect(await answered('Go')).toEqual({ text: 'Go' });
  });

  it('names the members of a group chat where each begins to speak, and offers only them', async () => {
    const row = entrance.chat('c1', 'Existing');
    row.messages = [
      { id: 'm1', role: 'user', text: 'Hi', createdAt: 1 },
      { id: 'm2', role: 'assistant', text: 'One', from: 'Codex', createdAt: 2 },
      { id: 'm3', role: 'assistant', text: 'Two', from: 'Codex', createdAt: 3 },
      { id: 'm4', role: 'assistant', text: 'Three', from: 'Claude', createdAt: 4 },
    ];
    const members = [
      { id: 'slot-1', name: 'Codex', backend: 'codex', models: [] },
      { id: 'slot-2', name: 'Claude', backend: 'claude', models: [] },
    ];
    entrance.setups.set('c1', { ...entrance.plain, agent: 'slot-1', model: '', effort: '', agents: members });
    const configOptions = await load();
    expect(text('agent_message_chunk')).toBe('**Codex：**\n\nOne|Two|**Claude：**\n\nThree');
    expect(configOptions[0].options.map((option) => option.value)).toEqual(['slot-1|', 'slot-2|']);
    await set('model', 'slot-2|');
    expect(await answered('Go')).toEqual({ text: 'Go', agent: 'slot-2', model: '', effort: '' });
  });

  it('gives a wide table as a list once it is complete', async () => {
    const row = entrance.chat('c1', 'Existing');
    await load();
    row.state = 'running';
    entrance.say(row, 'assistant', 'Two:\n\n| PC | State | Version |\n|---|---|---|\n| A | on | 1 |', 'reply');
    await vi.waitFor(() => expect(text('agent_message_chunk')).toBe('Two:'));
    row.state = 'idle';
    entrance.say(
      row,
      'assistant',
      'Two:\n\n| PC | State | Version |\n|---|---|---|\n| A | on | 1 |\n| B | off | - |\n\nEnd',
      'reply'
    );
    await vi.waitFor(() =>
      expect(text('agent_message_chunk').replaceAll('|', '')).toBe(
        'Two:\n\n- **A**\n  - State：on\n  - Version：1\n- **B**\n  - State：off\n\nEnd'
      )
    );
  });

  it('passes pictures on, also without words, and names the ones sent at the computer', async () => {
    const row = entrance.chat('c1', 'Existing');
    row.messages = [{ id: 'm0', role: 'user', text: 'See', files: ['a.png'], createdAt: 1 }];
    await load();
    expect(text('user_message_chunk')).toBe('See\n📎 a.png');
    const image = { type: 'image', data: 'UElD', mimeType: 'image/png' };
    const images = [{ data: 'UElD', mimeType: 'image/png' }];
    const ask = async (blocks: object[]): Promise<unknown> => {
      const asked = permissions.length;
      const turn = call('session/prompt', { sessionId: 'c1', prompt: blocks });
      await vi.waitFor(() => expect(permissions).toHaveLength(asked + 1));
      // As Workbarn gives the message back.
      row.messages = row.messages.map((message) =>
        message.role === 'user' ? { ...message, files: ['phone-1.png'] } : message
      );
      choose('proceed_once');
      await turn;
      return entrance.calls.findLast((one) => one.route.endsWith('/messages'))?.body;
    };
    expect(await ask([{ type: 'text', text: 'What is it?' }, image])).toEqual({ text: 'What is it?', images });
    expect(await ask([image])).toEqual({ text: '请看图片。', images });
  });

  it('sends nothing when Workbarn is too old for pictures', async () => {
    entrance.chat('c1', 'Existing');
    await load();
    const file = path.join(folder, 'session.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), images: undefined }));
    const blocks = [
      { type: 'text', text: 'Hi' },
      { type: 'image', data: 'UElD', mimeType: 'image/png' },
    ];
    await expect(call('session/prompt', { sessionId: 'c1', prompt: blocks })).rejects.toThrow('还收不到图片');
    expect(entrance.calls).toEqual([]);
    expect(await answered('Hi')).toEqual({ text: 'Hi' });
  });

  it('says what still runs after the reply, and stops all of it on the word', async () => {
    const row = entrance.chat('chat-1', 'Chat');
    row.background = 2;
    await call('session/load', { sessionId: 'chat-1', cwd: folder, mcpServers: [] });
    await vi.waitFor(() => expect(updates.at(-1)?.sessionUpdate).toBe('available_commands_update'));
    const turn = prompt('chat-1', 'Do it');
    await vi.waitFor(() => expect(permissions).toHaveLength(1));
    choose('proceed_once');
    await turn;
    expect(text('agent_message_chunk')).toContain('后台还有 2 个任务在跑');
    updates = [];
    for (const word of ['停止', '/stop']) expect(await prompt('chat-1', word)).toEqual({ stopReason: 'end_turn' });
    expect(entrance.calls.slice(-2).map((row) => row.route)).toEqual(Array(2).fill('/conversations/chat-1/stop'));
    expect(text('agent_message_chunk')).toMatch(/^已全部停止/);
    // Only the bare word: a message that has it in it goes to the agent.
    const other = prompt('chat-1', '停止使用旧接口');
    await vi.waitFor(() => expect(entrance.calls.at(-1)?.route).toBe('/conversations/chat-1/messages'));
    await vi.waitFor(() => expect(permissions).toHaveLength(2));
    choose('proceed_once');
    await other;
  });

  it('stops the agent and says so when Workbarn is closed or busy', async () => {
    entrance.chat('c1', 'Existing');
    await call('session/load', { sessionId: 'c1', cwd: folder, mcpServers: [] });
    const turn = prompt('c1', 'Go');
    await vi.waitFor(() => expect(permissions).toHaveLength(1));
    await expect(prompt('c1', 'Again')).rejects.toThrow('正在处理');
    send({ method: 'session/cancel', params: { sessionId: 'c1' } });
    expect(await turn).toEqual({ stopReason: 'cancelled' });
    expect(entrance.calls.at(-1)?.route).toBe('/conversations/c1/stop');
    // The next request carries the same id as the one that was stopped and must still reach the phone.
    const second = prompt('c1', 'Once more');
    await vi.waitFor(() => expect(permissions).toHaveLength(2));
    choose('cancel');
    expect(await second).toEqual({ stopReason: 'end_turn' });
    rmSync(path.join(folder, 'session.json'));
    await expect(prompt('c1', 'Hello?')).rejects.toThrow('Workbarn 没有打开');
  });
});
