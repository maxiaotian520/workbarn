import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhoneConversations } from '@process/services/workbarn/phone/conversations';
import { LocalBridge } from '@process/services/workbarn/phone/localBridge';
import { startBackend } from './phoneBackend';

let folder: string;
let backend: Awaited<ReturnType<typeof startBackend>>;
let bridge: LocalBridge;
const onCreated = vi.fn();
const transcribe = vi.fn(async (_audio: Buffer, _mimeType: string) => '你好 Codex');
const chatContext = vi.fn(() => ({ mcp: ['Desk '], permission: 'auto' as const, context: 'APP RULES', missing: [] }));
const apps = { list: () => [{ id: 'app_1', name: 'Lab', workspace: folder }], chatContext };
const switchFile = () => path.join(folder, 'bridge.json');
const sessionFile = () => path.join(folder, 'session.json');
const session = () => JSON.parse(readFileSync(sessionFile(), 'utf8')) as { url: string; secret: string };
const call = (route: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(session().url + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${session().secret}`, ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

beforeEach(async () => {
  folder = mkdtempSync(path.join(tmpdir(), 'local-bridge-'));
  const row = { id: 'c1', name: 'Chat', status: 'finished', modified_at: 5, extra: { workspace: folder } };
  const agent = (id: string, acp: string) => ({ id, source: 'generated', agent: { acp_backend: acp }, agent_id: acp });
  backend = await startBackend({
    '/api/conversations': { items: [row], id: 'made' },
    '/api/conversations/c1': row,
    '/api/conversations/made': { id: 'made', status: 'pending' },
    '/api/assistants': [agent('a-codex', 'codex'), agent('a-claude', 'claude')],
    '/api/agents/management': [{ id: 'claude', yolo_id: 'bypassPermissions' }],
    '/api/mcp/servers': [
      { id: 's1', name: 'desk', enabled: true, transport: { type: 'stdio' }, description: 'x' },
      { id: 's2', name: 'other', enabled: true, transport: { type: 'stdio' } },
    ],
  });
  onCreated.mockClear();
  transcribe.mockClear();
  bridge = new LocalBridge({
    transcribe,
    switchFile: switchFile(),
    sessionFile: sessionFile(),
    apps,
    conversations: new PhoneConversations({
      backendPort: () => backend.port,
      projectName: () => 'Project',
      prepare: async (_endpoint, body) => ({ ...(body as object), prepared: true }),
      task: () => null,
      stopFollowing: () => {},
      t: (key) => key,
      onCreated,
      apps,
    }),
  });
  writeFileSync(switchFile(), '{"enabled":true}');
});
afterEach(async () => {
  await bridge.stop();
  await backend.close();
  rmSync(folder, { recursive: true, force: true });
});

describe('LocalBridge', () => {
  it('is off without its switch, and leaves no address behind when it stops', async () => {
    rmSync(switchFile());
    await bridge.start();
    expect(existsSync(sessionFile())).toBe(false);
    writeFileSync(switchFile(), '{"enabled":true}');
    await bridge.start();
    const { url } = session();
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await bridge.stop();
    expect(existsSync(sessionFile())).toBe(false);
    await expect(fetch(url)).rejects.toThrow();
  });

  it('leaves the address of the Workbarn that follows it, and writes a lost one again', async () => {
    await bridge.start();
    const own = readFileSync(sessionFile(), 'utf8');
    rmSync(sessionFile());
    await bridge.start();
    expect(readFileSync(sessionFile(), 'utf8')).toBe(own);
    const next = '{"url":"http://127.0.0.1:1","secret":"next"}';
    writeFileSync(sessionFile(), next);
    await bridge.start();
    await bridge.stop();
    expect(readFileSync(sessionFile(), 'utf8')).toBe(next);
  });

  it('starts general chats and Messages assistant chats without a folder', async () => {
    await bridge.start();
    const extras = [];
    for (const group of [undefined, 'inbox', 'other']) {
      expect((await call('/conversations', { workspace: '', group, agent: 'claude', text: 'Hi' })).status).toBe(200);
      const created = backend.writes.findLast((row) => row.path === '/api/conversations')!;
      extras.push((created.body as { extra: object }).extra);
    }
    const plain = { workbarn_engine: 'claude' };
    expect(extras).toEqual([plain, { workbarn_inbox: 'all', ...plain }, plain]);
    const mixed = { workspace: folder, group: 'inbox', agent: 'claude', text: 'Hi' };
    expect((await call('/conversations', mixed)).status).toBe(400);
  });

  it('starts a conversation of an app as its own panel does: folder, rules, connections and permission', async () => {
    await bridge.start();
    expect(await (await call('/apps')).json()).toEqual([{ id: 'app_1', name: 'Lab' }]);
    const request = { workspace: '', app: 'app_1', agent: 'claude', text: 'Hi' };
    expect((await call('/conversations', request)).status).toBe(200);
    const [created, , sent] = backend.writes;
    expect(created.body).toMatchObject({
      assistant: { conversation_overrides: { mcp_ids: ['s1'], permission: 'bypassPermissions' } },
      extra: {
        workspace: path.normalize(folder),
        workbarn_app: 'app_1',
        selected_mcp_server_ids: ['s1'],
        selected_session_mcp_servers: [{ id: 's1', name: 'desk', transport: { type: 'stdio' } }],
      },
    });
    expect((sent.body as { content: string }).content).toContain('APP RULES');
    expect((await call('/conversations', { ...request, app: 'gone' })).status).toBe(404);
    expect((await call('/inbox/accounts')).status).toBe(404);
  });

  it('lists every conversation however many newer ones there are', async () => {
    const row = (id: string, extra: object) => ({ id, name: id, status: 'finished', modified_at: 5, extra });
    const newer = Array.from({ length: 200 }, (_, index) => row(`n${index}`, { workbarn_thread: 'n0' }));
    const old = [row('old-app', { workspace: folder, workbarn_app: 'app_1' }), row('old', { workspace: folder })];
    backend.answers['/api/conversations'] = { items: [...newer, ...old] };
    await bridge.start();
    const rows = (await (await call('/conversations')).json()) as Array<{ id: string; app: string }>;
    expect(rows.map(({ id, app }) => [id, app])).toEqual([
      ['n0', ''],
      ['old-app', 'app_1'],
      ['old', ''],
    ]);
  });

  it('turns a recording into text the way a speech service of OpenAI is asked', async () => {
    await bridge.start();
    const send = (form: FormData, authorization = `Bearer ${session().secret}`) =>
      fetch(`${session().url}/audio/transcriptions`, { method: 'POST', headers: { authorization }, body: form });
    const form = new FormData();
    form.set('model', 'workbarn');
    // Longer than any message may be.
    form.set('file', new Blob([new Uint8Array(300_000).fill(7)]), 'audio.wav');
    expect(await (await send(form)).json()).toEqual({ text: '你好 Codex' });
    expect(transcribe.mock.calls[0][0]).toHaveLength(300_000);
    expect(transcribe.mock.calls[0][1]).toBe('audio/wav');
    expect(await (await call('/audio/transcriptions')).json()).toEqual({ ready: true });
    expect((await send(new FormData())).status).toBe(400);
    expect((await send(new FormData(), 'Bearer guess')).status).toBe(401);
    transcribe.mockRejectedValueOnce(new Error('STT_LOCAL_NOT_INSTALLED'));
    expect((await send(form)).status).toBe(502);
    expect(transcribe).toHaveBeenCalledTimes(2);
  });

  it('refuses a wrong secret, web pages and other host names', async () => {
    await bridge.start();
    expect((await call('/conversations', undefined, { authorization: 'Bearer guess' })).status).toBe(401);
    expect((await call('/conversations', undefined, { authorization: '' })).status).toBe(401);
    expect((await call('/conversations', undefined, { origin: 'https://example.com' })).status).toBe(403);
    const { url, secret } = session();
    const status = await new Promise((resolve) =>
      http.get(
        url + '/conversations',
        { headers: { host: 'example.com', authorization: `Bearer ${secret}` } },
        (reply) => resolve(reply.resume().statusCode)
      )
    );
    expect(status).toBe(403);
    expect((await call('/api/settings')).status).toBe(404);
    expect((await call('/conversations/c1', {})).status).toBe(404);
    expect(backend.reads).toEqual([]);
    expect(backend.writes).toEqual([]);
  });

  it('lists conversations with their folder and passes a message on with the project memory', async () => {
    await bridge.start();
    expect(await (await call('/conversations')).json()).toMatchObject([
      { id: 'c1', title: 'Chat', workspace: folder, group: '' },
    ]);
    expect((await call('/conversations/c1/messages', { text: ' hi ' })).status).toBe(200);
    expect(backend.writes.at(-1)).toEqual({
      path: '/api/conversations/c1/messages',
      body: { content: 'hi', prepared: true },
    });
    expect((await call('/conversations/c1/messages', { text: ' ' })).status).toBe(400);
    expect((await call('/conversations/c1/approve', { value: 'x' })).status).toBe(400);
  });

  const image = (mimeType: string, size = 3) => ({ mimeType, data: Buffer.alloc(size, 'PIC').toString('base64') });

  it('hands pictures on as files of the message, also a large one and in a new conversation', async () => {
    const stored = 'C:\\Temp\\workbarn\\c1\\phone-1.png';
    backend.answers['/api/fs/upload'] = stored;
    await bridge.start();
    expect(JSON.parse(readFileSync(sessionFile(), 'utf8'))).toMatchObject({ images: true });
    const images = [image('image/png', 300_000)];
    expect((await call('/conversations/c1/messages', { text: 'What is it?', images })).status).toBe(200);
    const [upload, sent] = backend.writes.slice(-2);
    expect(upload.path).toBe('/api/fs/upload');
    expect(upload.body).toMatch(
      /name="file"; filename="phone-1\.png"[\s\S]*PICPIC[\s\S]*name="conversation_id"\s+c1\s/
    );
    const files = [{ kind: 'upload', path: stored }];
    expect(sent.body).toEqual({ content: 'What is it?', files, prepared: true });
    const request = { workspace: folder, agent: 'claude', text: 'Hi', images: [image('image/jpeg')] };
    expect((await call('/conversations', request)).status).toBe(200);
    expect(backend.writes.at(-2)?.body).toMatch(/filename="phone-1\.jpg"[\s\S]*\smade\s/);
    expect(backend.writes.at(-1)).toMatchObject({ path: '/api/conversations/made/messages', body: { files } });
  });

  it('refuses what is not a picture, and does not send the words alone when one cannot be kept', async () => {
    await bridge.start();
    for (const images of [[image('text/html')], [image('constructor')], [image('image/png', 0)], 'x'])
      expect((await call('/conversations/c1/messages', { text: 'Hi', images })).status).toBe(400);
    expect(backend.writes).toEqual([]);
    backend.answers['/api/fs/upload'] = { status: 500, data: null };
    const images = [image('image/png')];
    expect((await call('/conversations/c1/messages', { text: 'Hi', images })).status).toBe(502);
    expect(backend.writes.filter((row) => row.path.endsWith('/messages'))).toEqual([]);
  });

  it('starts a conversation that asks before acting, only in a folder that exists', async () => {
    await bridge.start();
    const reply = await call('/conversations', { workspace: folder, agent: 'claude', text: 'First line\nmore' });
    expect(await reply.json()).toEqual({ id: 'made' });
    const [created, , sent] = backend.writes;
    expect(created).toEqual({
      path: '/api/conversations',
      body: {
        name: 'First line',
        assistant: { id: 'a-claude' },
        extra: { workspace: path.normalize(folder), workbarn_engine: 'claude' },
        prepared: true,
      },
    });
    expect(sent).toMatchObject({ path: '/api/conversations/made/messages', body: { content: 'First line\nmore' } });
    expect(onCreated).toHaveBeenCalledTimes(1);
    const writes = backend.writes.length;
    for (const body of [
      { workspace: path.join(folder, 'none'), agent: 'claude', text: 'x' },
      { workspace: 'relative', agent: 'claude', text: 'x' },
      { workspace: folder, agent: 'other', text: 'x' },
      { workspace: folder, agent: 'claude', text: '' },
    ])
      expect((await call('/conversations', body)).status).toBe(400);
    expect(backend.writes).toHaveLength(writes);
  });
});
