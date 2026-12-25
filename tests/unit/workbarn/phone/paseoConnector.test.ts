import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startEntrance } from './fakeEntrance.mjs';

type Update = { sessionUpdate: string; messageId?: string; title?: string; content?: { text: string } };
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
    await call('session/set_model', { sessionId, modelId: 'codex' });
    expect(entrance.calls).toEqual([]);
    const turn = prompt(sessionId, 'Do it');
    await vi.waitFor(() => expect(permissions).toHaveLength(1));
    // Several ways to allow of one kind: Paseo's Auto Accept does not answer such a request.
    expect(permissions[0].options.map((row) => row.kind)).toEqual(['allow_once', 'allow_once', 'reject_once']);
    choose('proceed_once');
    expect(await turn).toEqual({ stopReason: 'end_turn' });
    expect(entrance.calls).toEqual([
      { route: '/conversations', body: { workspace: folder, agent: 'codex', text: 'Do it' } },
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
    const groups = { Mail: { group: 'inbox' }, Fleet: { workspace: folder } };
    writeFileSync(path.join(folder, 'groups', 'groups.json'), JSON.stringify(groups));
    for (const [name, place] of [
      ['Chats', { workspace: '' }],
      ['Mail', { workspace: '', group: 'inbox' }],
      ['Fleet', { workspace: folder }],
    ] as const) {
      const cwd = path.join(folder, 'groups', name);
      const { sessionId } = await call<{ sessionId: string }>('session/new', { cwd, mcpServers: [] });
      const asked = permissions.length;
      const turn = prompt(sessionId, 'Hi');
      await vi.waitFor(() => expect(permissions).toHaveLength(asked + 1));
      expect(entrance.calls.findLast((row) => row.route === '/conversations')?.body).toEqual({
        ...place,
        agent: 'claude',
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
