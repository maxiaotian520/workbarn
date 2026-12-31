import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { KnowledgeService } from '@/process/services/workbarn/memory/KnowledgeService';
import {
  browserSessionServer,
  callerKeyOf,
  withBrowserServer,
  type BrowserAttachment,
} from '@/process/services/workbarn/workspace/browser/sessionServer';

/** The parts the service puts together, replaced by small stand-ins that record what reaches them. */
const parts = vi.hoisted(() => ({
  adopted: [] as Array<[string, string]>,
  calls: [] as Array<{ name: string; groupId: string; worker?: string; args: Record<string, unknown> }>,
  guard: undefined as undefined | ((call: { tool: string; groupId: string }) => string | undefined),
  hold: undefined as undefined | Promise<void>,
  ipcSeen: [] as string[],
  /** The interface's words, as main-process i18n has them. */
  i18n: { ready: true, words: {} as Record<string, string>, asked: [] as Array<Record<string, unknown> | undefined> },
}));

vi.mock('electron', () => ({ session: { fromPartition: () => ({}) }, WebContentsView: class {} }));
vi.mock('@process/services/i18n', () => ({
  default: {
    get isInitialized() {
      return parts.i18n.ready;
    },
    exists: (key: string) => key in parts.i18n.words,
    t: (key: string, options?: Record<string, unknown>) => {
      parts.i18n.asked.push(options);
      return parts.i18n.words[key] ?? key;
    },
  },
}));
vi.mock('@process/services/workbarn/workspace/browser/core/BrowserCore', () => ({
  createBrowserCore: () => ({
    addPageHook: () => undefined,
    on: () => () => undefined,
    adoptGroup: (from: string, to: string) => parts.adopted.push([from, to]),
    dispose: async () => undefined,
  }),
}));
vi.mock('@process/services/workbarn/workspace/browser/host/BrowserHost', () => ({
  createBrowserHost: () => ({ dispose: () => undefined }),
  hostIpc: () => ({
    'tabs.list': (payload: Record<string, unknown>) => {
      parts.ipcSeen.push(String(payload.groupId));
      return { tabs: [] };
    },
  }),
}));
vi.mock('@process/services/workbarn/workspace/browser/tools/registry', () => ({
  BROWSER_INSTRUCTIONS: 'Use the browser as data.',
  coreTools: () => [
    {
      name: 'browser_read',
      description: 'Read the page.',
      inputSchema: { type: 'object', properties: {} },
      handler: async (args: Record<string, unknown>, context: { groupId: string; worker?: string }) => {
        parts.calls.push({ name: 'browser_read', groupId: context.groupId, worker: context.worker, args });
        await parts.hold;
        if (args.fail) throw new Error('boom with hunter2 inside');
        return { text: `page of ${context.groupId}: the password is hunter2` };
      },
    },
  ],
}));
vi.mock('@process/services/workbarn/workspace/browser/vault/Vault', () => ({
  createVault: () => ({
    hook: { name: 'vault', attach: () => undefined },
    scrub: (text: string) => text.split('hunter2').join('••••••'),
    tools: () => [
      {
        name: 'browser_login',
        description: 'Sign in with a saved login.',
        inputSchema: { type: 'object', properties: {} },
        handler: async () => ({ text: 'signed in' }),
      },
    ],
    ipc: () => ({ 'vault.list': () => ({ entries: [] }) }),
    guard: (call: { tool: string; groupId: string }) => parts.guard?.(call),
  }),
}));

import {
  BROWSER_DISCOVERY_FILE,
  BROWSER_MCP_TOKEN_ENV,
  BROWSER_MCP_URL_ENV,
  BrowserService,
  browserEngineMode,
  browserService,
  startBrowserService,
  stopBrowserService,
} from '@process/services/workbarn/workspace/browser';
import type { BrowserMcpEndpoint } from '@process/services/workbarn/workspace/browser';
import { say, setSay } from '@process/services/workbarn/workspace/browser/tools/phrases';
import { GROUP_HEADER, groupOf } from '@process/services/workbarn/workspace/browser/tools/server';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pai-browser-'));
  parts.adopted.length = 0;
  parts.calls.length = 0;
  parts.ipcSeen.length = 0;
  parts.guard = undefined;
  parts.hold = undefined;
  parts.i18n.ready = true;
  parts.i18n.words = {};
  parts.i18n.asked.length = 0;
});
afterEach(async () => {
  setSay();
  await stopBrowserService(root);
  fs.rmSync(root, { recursive: true, force: true });
});

const sender = {} as never;

describe('which engine serves the browser tools', () => {
  it('is the native one unless data/platform/browser.json says legacy', () => {
    expect(browserEngineMode(root)).toBe('native');
    fs.mkdirSync(path.join(root, 'data', 'platform'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'platform', 'browser.json'), '{"engine":"legacy"}');
    expect(browserEngineMode(root)).toBe('legacy');
    fs.writeFileSync(path.join(root, 'data', 'platform', 'browser.json'), 'not json');
    expect(browserEngineMode(root)).toBe('native');
  });

  it('is decided for an isolated test instance by its own state folder, not by the real file', () => {
    fs.mkdirSync(path.join(root, 'data', 'platform'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', 'platform', 'browser.json'), '{"engine":"legacy"}');
    const state = path.join(root, 'test-state');
    fs.mkdirSync(state);
    vi.stubEnv('WORKBARN_E2E_TEST', '1');
    vi.stubEnv('WORKBARN_TEST_STATE_ROOT', state);
    try {
      expect(browserEngineMode(root)).toBe('native');
      fs.writeFileSync(path.join(state, 'browser.json'), '{"engine":"legacy"}');
      expect(browserEngineMode(root)).toBe('legacy');
    } finally {
      vi.unstubAllEnvs();
    }
    expect(browserEngineMode(root)).toBe('legacy');
  });
});

describe('the language of the activity lines', () => {
  it('is English until the service puts its parts together, then the interface language', async () => {
    parts.i18n.words = {
      'preview.nativeBrowser.step.read': '读取页面',
      'preview.nativeBrowser.step.click': '点击 {{target}}',
      'preview.nativeBrowser.step.eval': '运行脚本：{{code}}',
    };
    expect(say('read')).toBe('read page');
    const service = new BrowserService(root);
    service.tools();
    expect(say('read')).toBe('读取页面');
    expect(say('click', { target: '"确认发货"' })).toBe('点击 "确认发货"');
    // Only the words come from i18n: a value is put in as it is, never read as a template.
    expect(say('eval', { code: '$t(common.ok) {{target}}' })).toBe('运行脚本：$t(common.ok) {{target}}');
    expect(parts.i18n.asked.every((options) => options?.skipInterpolation === true)).toBe(true);
    // A phrase the interface has no words for, and an i18n that is not ready, give the English line.
    expect(say('snapshot')).toBe('list page elements');
    parts.i18n.ready = false;
    expect(say('read')).toBe('read page');
    parts.i18n.ready = true;
    await service.stop();
    expect(say('read')).toBe('read page');
  });
});

describe('tool calls through the service', () => {
  it('scrubs secrets from answers and from error texts', async () => {
    const service = new BrowserService(root);
    expect(service.tools().map((tool) => tool.name)).toEqual(['browser_read', 'browser_login']);
    expect((await service.callTool('browser_read', {}, { groupId: 'conv-a' })).text).toBe(
      'page of conv-a: the password is ••••••'
    );
    const failed = await service.callTool('browser_read', { fail: true }, { groupId: 'conv-a' });
    expect(failed).toEqual({ text: 'boom with •••••• inside', isError: true });
    expect(await service.callTool('nope', {}, { groupId: 'conv-a' })).toMatchObject({ isError: true });
    await service.stop();
  });

  it('refuses a call the vault guards against, without running the tool', async () => {
    const service = new BrowserService(root);
    parts.guard = (call) => (call.tool === 'browser_read' ? 'A sign-in is in progress on this tab.' : undefined);
    expect(await service.callTool('browser_read', {}, { groupId: 'conv-a' })).toEqual({
      text: 'A sign-in is in progress on this tab.',
      isError: true,
    });
    expect(parts.calls).toEqual([]);
    expect(await service.callTool('browser_login', {}, { groupId: 'conv-a' })).toEqual({ text: 'signed in' });
    await service.stop();
  });

  it('gives a group chat one tab group and still tells its members apart', async () => {
    const service = new BrowserService(root);
    // Codex started without its conversation id; the interface recognised it as member-2 before the page was open.
    await service.callTool('browser_read', {}, { groupId: 'member-1' });
    service.linkCaller('new:key-2', 'member-2');
    const link = { root: 'chat', parts: ['member-1', 'member-2'], members: true };
    expect(await service.ipc('group.alias', link, sender)).toEqual({ group: 'chat' });
    // Opened again (another tab, a reload): nothing changes.
    expect(await service.ipc('group.alias', link, sender)).toEqual({ group: 'chat' });
    parts.calls.length = 0;

    for (const groupId of ['member-1', 'member-2', 'new:key-2', 'chat', 'elsewhere'])
      await service.callTool('browser_read', {}, { groupId });
    // A launcher recognised after the link is the member's as well.
    service.linkCaller('new:key-1', 'member-1');
    await service.callTool('browser_read', {}, { groupId: 'new:key-1' });

    expect(parts.calls.map((call) => [call.groupId, call.worker])).toEqual([
      ['chat', 'member-1'],
      ['chat', 'member-2'],
      ['chat', 'member-2'],
      ['chat', 'chat'],
      ['elsewhere', undefined],
      ['chat', 'member-1'],
    ]);
    await service.stop();
  });

  it('lets the later parts of a conversation work in the group of its first part', async () => {
    const service = new BrowserService(root);
    await service.callTool('browser_read', {}, { groupId: 'part-2' });
    expect(await service.ipc('group.alias', { root: 'root-1', parts: ['part-2', 'part-3'] }, sender)).toEqual({
      group: 'root-1',
    });
    // Tabs already opened under a part's own id move over; later calls of any part land in the root group.
    expect(parts.adopted).toEqual([
      ['part-2', 'root-1'],
      ['part-3', 'root-1'],
    ]);
    await service.callTool('browser_read', {}, { groupId: 'part-3' });
    expect(parts.calls.map((call) => call.groupId)).toEqual(['part-2', 'root-1']);
    expect(service.resolveGroup('part-2')).toBe('root-1');
    expect(await service.ipc('group.resolve', { groupId: 'part-3' }, sender)).toEqual({ group: 'root-1' });
    await service.stop();
  });

  it('recognises an anonymous launcher by the one call that is running when a conversation reports a browser call', async () => {
    const service = new BrowserService(root);
    // Nothing running: nothing to recognise.
    expect(await service.ipc('group.claim', { conversationId: 'conv-a' }, sender)).toEqual({ claimed: false });
    let release: () => void = () => undefined;
    parts.hold = new Promise<void>((resolve) => (release = resolve));
    const running = service.callTool('browser_read', {}, { groupId: 'anon:abc' });
    await Promise.resolve();
    expect(await service.ipc('group.claim', { conversationId: 'conv-a' }, sender)).toEqual({ claimed: true });
    expect(parts.adopted).toEqual([['anon:abc', 'conv-a']]);
    release();
    await running;
    parts.hold = undefined;
    await service.callTool('browser_read', {}, { groupId: 'anon:abc' });
    expect(parts.calls.at(-1)?.groupId).toBe('conv-a');
    // Already known: a second claim finds no unknown caller.
    expect(await service.ipc('group.claim', { conversationId: 'conv-b' }, sender)).toEqual({ claimed: false });
    await service.stop();
  });

  it('takes the key of a conversation that is being created for that conversation, with its tabs', async () => {
    const service = new BrowserService(root);
    await service.callTool('browser_read', {}, { groupId: 'new:k1' });
    expect(parts.calls.at(-1)?.groupId).toBe('new:k1');
    service.linkCaller('new:k1', 'conv-a');
    expect(parts.adopted).toContainEqual(['new:k1', 'conv-a']);
    await service.callTool('browser_read', {}, { groupId: 'new:k1' });
    expect(parts.calls.at(-1)?.groupId).toBe('conv-a');
    // Only such keys are linked this way.
    service.linkCaller('conv-x', 'conv-a');
    service.linkCaller('anon:1', 'conv-a');
    expect(service.resolveGroup('conv-x')).toBe('conv-x');
    expect(service.resolveGroup('anon:1')).toBe('anon:1');
    await service.stop();
  });

  it('does not guess when two anonymous launchers are busy at once', async () => {
    const service = new BrowserService(root);
    let release: () => void = () => undefined;
    parts.hold = new Promise<void>((resolve) => (release = resolve));
    const one = service.callTool('browser_read', {}, { groupId: 'anon:one' });
    const two = service.callTool('browser_read', {}, { groupId: 'anon:two' });
    await Promise.resolve();
    expect(await service.ipc('group.claim', { conversationId: 'conv-a' }, sender)).toEqual({ claimed: false });
    release();
    await Promise.all([one, two]);
    expect(parts.adopted).toEqual([]);
    await service.stop();
  });

  it('answers the chrome: config itself, the rest through the host and the vault', async () => {
    const service = new BrowserService(root);
    expect(await service.ipc('config', {}, sender)).toEqual({ engine: 'native' });
    expect(await service.ipc('tabs.list', { groupId: 'conv-a' }, sender)).toEqual({ tabs: [] });
    expect(await service.ipc('vault.list', {}, sender)).toEqual({ entries: [] });
    await expect(service.ipc('nope', {}, sender)).rejects.toThrow(/Unknown browser request/);
    await service.stop();
  });
});

describe('the endpoint agents connect to', () => {
  const connect = async (endpoint: BrowserMcpEndpoint, headers: Record<string, string>): Promise<Client> => {
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint.url), {
        requestInit: { headers: { authorization: `Bearer ${endpoint.token}`, ...headers } },
      })
    );
    return client;
  };

  it('publishes itself, lists the tools and runs calls in the group the launcher names', async () => {
    const service = await startBrowserService(root);
    expect(browserService()).toBe(service);
    const endpoint = await service.startEndpoint();
    expect(process.env[BROWSER_MCP_URL_ENV]).toBe(endpoint.url);
    expect(process.env[BROWSER_MCP_TOKEN_ENV]).toBe(endpoint.token);
    const discovery = JSON.parse(fs.readFileSync(path.join(root, BROWSER_DISCOVERY_FILE), 'utf8')) as { url: string };
    expect(discovery.url).toBe(endpoint.url);

    const client = await connect(endpoint, { [GROUP_HEADER]: 'conv-a' });
    expect(client.getInstructions()).toContain('browser');
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['browser_read', 'browser_login']);
    const answer = await client.callTool({ name: 'browser_read', arguments: {} });
    expect(answer.content).toEqual([{ type: 'text', text: 'page of conv-a: the password is ••••••' }]);
    await client.close();

    // No conversation named (a CLI that does not pass it on): an anonymous group of its own.
    const anonymous = await connect(endpoint, {});
    await anonymous.callTool({ name: 'browser_read', arguments: {} });
    expect(parts.calls.at(-1)?.groupId).toMatch(/^anon:/);
    await anonymous.close();
  });

  it('turns away callers without the token, with a wrong path, or coming from a web page', async () => {
    const service = await startBrowserService(root);
    const endpoint = await service.startEndpoint();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    const post = (url: string, headers: Record<string, string>): Promise<Response> =>
      fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    expect((await post(endpoint.url, {})).status).toBe(401);
    expect((await post(endpoint.url, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect(
      (await post(endpoint.url.replace(/\/[^/]+\/mcp$/, '/guess/mcp'), { authorization: `Bearer ${endpoint.token}` }))
        .status
    ).toBe(404);
    expect(
      (await post(endpoint.url, { authorization: `Bearer ${endpoint.token}`, origin: 'https://evil.example' })).status
    ).toBe(403);
  });

  it('removes its address when it stops', async () => {
    await startBrowserService(root);
    await stopBrowserService(root);
    expect(browserService()).toBeNull();
    expect(process.env[BROWSER_MCP_URL_ENV]).toBeUndefined();
    expect(fs.existsSync(path.join(root, BROWSER_DISCOVERY_FILE))).toBe(false);
  });

  it('names the group from the launcher header, or an anonymous one', () => {
    expect(groupOf('conv-1', 'x')).toBe('conv-1');
    expect(groupOf(['conv-2', 'other'], 'x')).toBe('conv-2');
    expect(groupOf(undefined, 'x')).toBe('anon:x');
    expect(groupOf('has spaces and <tags>', 'x')).toBe('anon:x');
  });
});

// ── The browser as a conversation's own MCP server ──────────────────────────────────────────────────────────────

const server = browserSessionServer({
  script: 'D:/release/out/main/builtin-mcp-browser.js',
  platformRoot: 'D:/nowhere',
  discovery: 'D:/data/platform/browser-endpoint.json',
});
const serverFor = (caller?: { group?: string; caller?: string }) =>
  browserSessionServer({
    script: 'D:/release/out/main/builtin-mcp-browser.js',
    platformRoot: 'D:/nowhere',
    discovery: 'D:/data/platform/browser-endpoint.json',
    caller,
  });
const attachment: BrowserAttachment = { server: serverFor, attach: true };
const memory = { id: 'workbarn-project-memory', name: 'workbarn_project_memory', transport: { type: 'stdio' } };

describe('the in-app browser as a session server', () => {
  it('launches this release with the endpoint file in its own env', () => {
    expect(server).toEqual({
      id: 'workbarn-browser-row',
      name: 'workbarn-browser',
      transport: {
        type: 'stdio',
        // No Workbarn node at this root: the plain command.
        command: 'node',
        args: ['D:/release/out/main/builtin-mcp-browser.js'],
        env: { WORKBARN_BROWSER_DISCOVERY: 'D:/data/platform/browser-endpoint.json' },
      },
    });
    // The legacy engine has no endpoint file.
    expect(browserSessionServer({ script: 'x.js', platformRoot: 'D:/nowhere' }).transport.env).toEqual({});
  });

  it('is added once, replaces any other browser entry, and is left alone when current', () => {
    expect(withBrowserServer(undefined, attachment)).toEqual([server]);
    expect(withBrowserServer([memory], attachment)).toEqual([memory, server]);
    const row = {
      id: 'mcp_1',
      name: 'workbarn-browser',
      transport: { type: 'stdio', command: 'node', args: ['old.js'] },
    };
    expect(withBrowserServer([row, memory], attachment)).toEqual([memory, server]);
    expect(withBrowserServer([memory, server], attachment)).toBeNull();
    // Not attached (legacy engine): nothing is added, an existing entry is still refreshed.
    expect(withBrowserServer([memory], { server: serverFor, attach: false })).toBeNull();
    expect(withBrowserServer([row], { server: serverFor, attach: false })).toEqual([server]);
    expect(withBrowserServer([memory], undefined)).toBeNull();
    // Switched off: taken out.
    expect(withBrowserServer([memory, server], attachment, false)).toEqual([memory]);
    expect(withBrowserServer([memory], attachment, false)).toBeNull();
  });

  it('says whose it is: the conversation, or the key of one that is being created', () => {
    const named = withBrowserServer([memory], attachment, true, { group: 'conv-1' });
    expect(named?.[1]).toEqual(serverFor({ group: 'conv-1' }));
    expect((named![1].transport as { env: Record<string, string> }).env).toEqual({
      WORKBARN_BROWSER_DISCOVERY: 'D:/data/platform/browser-endpoint.json',
      WORKBARN_BROWSER_GROUP: 'conv-1',
    });
    // Its own entry is current; an entry copied from another conversation is not.
    expect(withBrowserServer(named, attachment, true, { group: 'conv-1' })).toBeNull();
    expect(withBrowserServer(named, attachment, true, { group: 'conv-2' })).toEqual([
      memory,
      serverFor({ group: 'conv-2' }),
    ]);
    const created = withBrowserServer(undefined, attachment, true, { caller: 'new:k1' });
    expect(callerKeyOf(created)).toBe('new:k1');
    expect(callerKeyOf(named)).toBeUndefined();
    expect(callerKeyOf([memory])).toBeUndefined();
  });
});

describe('new conversations get the in-app browser', () => {
  type Prepared = { extra: Record<string, unknown> };
  const roots: string[] = [];
  const services: KnowledgeService[] = [];
  const backendPort = globalThis as typeof globalThis & { __backendPort?: number };
  let browserRow: Record<string, unknown> | undefined;

  function setup(): KnowledgeService {
    const base = path.join(process.cwd(), 'reports');
    fs.mkdirSync(base, { recursive: true });
    const root = fs.mkdtempSync(path.join(base, 'browser-attach-'));
    roots.push(root);
    const knowledge = new KnowledgeService(root, path.join(root, 'desktop'));
    services.push(knowledge);
    knowledge.browserAttachment = () => attachment;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/api/mcp/servers'))
          return new Response(JSON.stringify({ data: browserRow ? [browserRow] : [] }), { status: 200 });
        return new Response('{}', { status: 200 });
      })
    );
    return knowledge;
  }
  const create = async (knowledge: KnowledgeService, extra: Record<string, unknown>): Promise<Prepared> =>
    (await knowledge.prepare('POST', '/api/conversations', { name: 'x', extra })) as Prepared;
  const names = (prepared: Prepared): string[] =>
    ((prepared.extra.selected_session_mcp_servers ?? []) as Array<{ name: string }>).map((row) => row.name);

  beforeEach(() => {
    backendPort.__backendPort = 1;
    browserRow = { id: 'mcp_1', name: 'workbarn-browser', enabled: true };
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete backendPort.__backendPort;
    for (const knowledge of services.splice(0)) knowledge.store.close();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it('with or without a project folder, next to the memory server', async () => {
    const knowledge = setup();
    // No folder (a quick chat): no memory server, but the browser.
    expect(names(await create(knowledge, { workbarn_engine: 'codex', workspace: '' }))).toEqual(['workbarn-browser']);
    const workspace = path.join(roots[0], 'repo');
    fs.mkdirSync(workspace);
    for (const workbarn_engine of ['claude', 'antigravity']) {
      expect(names(await create(knowledge, { workbarn_engine, workspace }))).toEqual([
        'workbarn_project_memory',
        'workbarn-browser',
      ]);
    }
  });

  it('replaces the entry a page attached itself (Messages) instead of adding a second one', async () => {
    const knowledge = setup();
    const own = {
      id: 'mcp_1',
      name: 'workbarn-browser',
      transport: { type: 'stdio', command: 'node', args: ['row.js'] },
    };
    const prepared = await create(knowledge, {
      workbarn_engine: 'codex',
      workbarn_inbox: 'all',
      selected_session_mcp_servers: [own],
    });
    expect(prepared.extra.selected_session_mcp_servers).toEqual([
      expect.objectContaining({ name: 'workbarn_project_memory' }),
      expect.objectContaining({ id: 'workbarn-browser-row', name: 'workbarn-browser' }),
    ]);
  });

  it('not for other agents, health checks, a switched-off connection, or while the browser cannot serve', async () => {
    const knowledge = setup();
    expect(names(await create(knowledge, { workbarn_engine: 'gemini', workspace: '' }))).toEqual([]);
    expect(names(await create(knowledge, { workspace: '' }))).toEqual([]);
    expect(names(await create(knowledge, { workbarn_engine: 'claude', is_health_check: true }))).toEqual([]);
    browserRow = { id: 'mcp_1', name: 'workbarn-browser', enabled: false };
    expect(names(await create(knowledge, { workbarn_engine: 'claude', workspace: '' }))).toEqual([]);
    browserRow = { id: 'mcp_1', name: 'workbarn-browser', enabled: true };
    knowledge.browserAttachment = () => ({ server: serverFor, attach: false });
    expect(names(await create(knowledge, { workbarn_engine: 'claude', workspace: '' }))).toEqual([]);
    knowledge.browserAttachment = undefined;
    expect(names(await create(knowledge, { workbarn_engine: 'claude', workspace: '' }))).toEqual([]);
  });

  it('gives each new conversation a key and links it to the id the backend answers with', async () => {
    const knowledge = setup();
    const linked: Array<[string, string]> = [];
    knowledge.browserCallerLinked = (key, id) => linked.push([key, id]);
    const first = await create(knowledge, { workbarn_engine: 'codex', workspace: '' });
    const second = await create(knowledge, { workbarn_engine: 'codex', workspace: '' });
    const keyOf = (prepared: Prepared): string => callerKeyOf(prepared.extra.selected_session_mcp_servers) ?? '';
    expect(keyOf(first)).toMatch(/^new:[0-9a-f-]{36}$/);
    expect(keyOf(second)).not.toBe(keyOf(first));
    // The interface reports the answer of the creation; other requests and answers without an id link nothing.
    knowledge.observe('POST', '/api/conversations', first, { success: true, data: { id: 'conv-9' } });
    knowledge.observe('POST', '/api/conversations', second, { success: false });
    knowledge.observe('POST', '/api/conversations/conv-9/messages', first, { data: { id: 'msg-1' } });
    knowledge.observe('POST', '/api/conversations', { extra: {} }, { data: { id: 'conv-10' } });
    expect(linked).toEqual([[keyOf(first), 'conv-9']]);
  });

  it('still attaches when the connection list cannot be read', async () => {
    const knowledge = setup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      })
    );
    expect(names(await create(knowledge, { workbarn_engine: 'claude', workspace: '' }))).toEqual(['workbarn-browser']);
  });
});
