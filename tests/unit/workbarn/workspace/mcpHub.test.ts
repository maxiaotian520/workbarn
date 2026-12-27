import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  claudeStdioServers,
  connectionSpecs,
  connectionsToWarm,
  expandEnv,
  memberServers,
  parseHubConfig,
  McpHub,
  specKey,
  type StdioSpec,
} from '@/process/services/workbarn/workspace/mcpHub';

const require = createRequire(import.meta.url);
const folders: string[] = [];
const hubs: McpHub[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch((): undefined => undefined);
  for (const hub of hubs.splice(0)) await hub.stop();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

/** A tiny stdio MCP server with an `echo` tool; every start appends its pid to `launches`. */
function fakeServer(): { spec: StdioSpec; launches: string } {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-hub-'));
  folders.push(folder);
  const launches = path.join(folder, 'launches.txt');
  const script = path.join(folder, 'server.cjs');
  fs.writeFileSync(
    script,
    `const fs = require('node:fs');
const { McpServer } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/mcp.js'))});
const { StdioServerTransport } = require(${JSON.stringify(require.resolve('@modelcontextprotocol/sdk/server/stdio.js'))});
const { z } = require(${JSON.stringify(require.resolve('zod'))});
fs.appendFileSync(process.env.LAUNCHES, process.pid + '\\n');
const server = new McpServer({ name: 'fake', version: '1.0.0' });
server.tool('echo', { text: z.string() }, async ({ text }) => ({ content: [{ type: 'text', text: 'echo:' + text }] }));
server.connect(new StdioServerTransport());
`
  );
  return { spec: { name: 'fake', command: process.execPath, args: [script], env: { LAUNCHES: launches } }, launches };
}

async function startHub(claude: StdioSpec[] = [], excluded: string[] = [], always: StdioSpec[] = []): Promise<McpHub> {
  const hub = new McpHub({
    claudeServers: () => claude,
    alwaysServers: () => always,
    excluded: () => new Set(excluded),
    log: () => {},
  });
  hubs.push(hub);
  await hub.start();
  return hub;
}

async function connect(url: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

describe('MCP hub', () => {
  it('starts a server once and serves several CLIs from it', async () => {
    const { spec, launches } = fakeServer();
    const hub = await startHub();
    const { routes } = hub.route('claude', [spec]);
    const [first, second] = await Promise.all([connect(routes.fake), connect(routes.fake)]);
    expect((await first.listTools()).tools.map((tool) => tool.name)).toEqual(['echo']);
    const answers = await Promise.all([
      first.callTool({ name: 'echo', arguments: { text: 'a' } }),
      second.callTool({ name: 'echo', arguments: { text: 'b' } }),
    ]);
    expect(answers.map((answer) => (answer.content as Array<{ text: string }>)[0].text)).toEqual(['echo:a', 'echo:b']);
    // A later conversation asking for the same server gets the same running copy.
    expect(hub.route('codex', [spec]).routes.fake).toBe(routes.fake);
    await connect(routes.fake);
    expect(fs.readFileSync(launches, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(hub.status()).toEqual([{ name: 'fake', state: 'running', clients: 3 }]);
  });

  it("adds the user's own Claude servers for Claude only, without overriding the session's", async () => {
    const own = fakeServer().spec;
    const hub = await startHub([
      { ...own, name: 'extra-tools' },
      { ...own, name: 'fake' },
    ]);
    const session = fakeServer().spec;
    const claude = hub.route('claude', [session]);
    expect(Object.keys(claude.routes)).toEqual(['fake']);
    expect(claude.extra.map((row) => row.name)).toEqual(['extra-tools']);
    expect(hub.route('codex', [session]).extra).toEqual([]);
  });

  it('gives every Claude Code, Codex and Gemini (agy) conversation the always-on connections, sharing one copy', async () => {
    const { spec, launches } = fakeServer();
    const look = { ...spec, name: 'shape-viewer' };
    const hub = await startHub([{ ...fakeServer().spec, name: 'extra-tools' }], [], [look]);
    const claude = hub.route('claude', []);
    const codex = hub.route('codex', []);
    expect(claude.extra.map((row) => row.name)).toEqual(['shape-viewer', 'extra-tools']);
    expect(codex.extra.map((row) => row.name)).toEqual(['shape-viewer']);
    expect(codex.extra[0].url).toBe(claude.extra[0].url);
    const client = await connect(codex.extra[0].url);
    const answer = await client.callTool({ name: 'echo', arguments: { text: 'look' } });
    expect((answer.content as Array<{ text: string }>)[0].text).toBe('echo:look');
    await connect(claude.extra[0].url);
    expect(fs.readFileSync(launches, 'utf8').trim().split('\n')).toHaveLength(1);
    // A conversation that selected the connection itself keeps its own; other agents get nothing extra.
    expect(hub.route('codex', [look]).extra).toEqual([]);
    expect(hub.route('antigravity', []).extra).toEqual(codex.extra);
    expect(hub.route('gemini', []).extra).toEqual([]);
  });

  it('adds what one conversation needs, unless it brought its own', async () => {
    const { spec } = fakeServer();
    const memory = { ...spec, name: 'workbarn_project_memory' };
    const hub = new McpHub({
      claudeServers: () => [],
      conversationServers: (id) => (id === 'member' ? [memory] : []),
      excluded: () => new Set(),
      log: () => {},
    });
    hubs.push(hub);
    await hub.start();
    // Through the endpoint the backend calls, with the field it sends.
    const answer = await fetch(`${hub.baseUrl}/route`, {
      method: 'POST',
      body: JSON.stringify({ backend: 'codex', conversation: 'member', servers: [] }),
    });
    const { extra } = (await answer.json()) as { extra: Array<{ name: string; url: string }> };
    expect(extra.map((row) => row.name)).toEqual(['workbarn_project_memory']);
    expect((await (await connect(extra[0].url)).listTools()).tools).toHaveLength(1);
    expect(hub.route('codex', [memory], 'member').extra).toEqual([]);
    expect(hub.route('codex', [], 'other').extra).toEqual([]);
    expect(hub.route('codex', []).extra).toEqual([]);
  });

  it('gives the memory server to team members only', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-member-'));
    folders.push(folder);
    const file = path.join(folder, 'backend.db');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE conversations (id TEXT, extra TEXT)');
    const add = db.prepare('INSERT INTO conversations VALUES (?,?)');
    add.run('member', JSON.stringify({ teamId: 't', workspace: 'W:/p' }));
    add.run('ordinary', JSON.stringify({ workspace: 'W:/p' }));
    add.run('broken', '{');
    db.close();
    const server = (extra: Record<string, unknown>): StdioSpec => ({
      name: 'memory',
      command: String(extra.workspace),
      args: [],
      env: {},
    });
    expect(memberServers(file, 'member', 'codex', server)).toEqual([
      { name: 'memory', command: 'W:/p', args: [], env: {} },
    ]);
    for (const id of ['ordinary', 'broken', 'missing']) expect(memberServers(file, id, 'codex', server)).toEqual([]);
    expect(memberServers(file, 'member', 'codex')).toEqual([]);
  });

  it('gives team members the browser launcher of their own conversation, unless it is switched off', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-member-'));
    folders.push(folder);
    const file = path.join(folder, 'backend.db');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE conversations (id TEXT, extra TEXT)');
    db.exec('CREATE TABLE mcp_servers (name TEXT, enabled INTEGER, deleted_at INTEGER)');
    const add = db.prepare('INSERT INTO conversations VALUES (?,?)');
    add.run('member', JSON.stringify({ teamId: 't', slot_id: 's', workspace: 'W:/p' }));
    add.run('leader', JSON.stringify({ teamId: 't', role: 'leader' }));
    add.run('ordinary', JSON.stringify({ workspace: 'W:/p' }));
    db.close();
    const memory = (): StdioSpec => ({ name: 'memory', command: 'node', args: [], env: {} });
    const browser = (conversation: string): StdioSpec => ({
      name: 'workbarn-browser',
      command: 'node',
      args: ['browser.js'],
      env: { WORKBARN_BROWSER_GROUP: conversation },
    });
    expect(memberServers(file, 'member', 'claude', memory, browser)).toEqual([memory(), browser('member')]);
    // The Leader is a team conversation too; without a memory server the browser still comes.
    expect(memberServers(file, 'leader', 'codex', undefined, browser)).toEqual([browser('leader')]);
    // Ordinary conversations store theirs.
    expect(memberServers(file, 'ordinary', 'claude', memory, browser)).toEqual([]);
    // No launcher (legacy engine, or agents may not control the browser): memory only.
    expect(memberServers(file, 'member', 'claude', memory, () => undefined)).toEqual([memory()]);
    const again = new DatabaseSync(file);
    again.prepare('INSERT INTO mcp_servers VALUES (?,?,NULL)').run('workbarn-browser', 0);
    again.close();
    expect(memberServers(file, 'member', 'claude', memory, browser)).toEqual([memory()]);
  });

  it('hands a never-shared conversation server back for the session to start itself', async () => {
    const { spec } = fakeServer();
    const memory = { ...spec, name: 'workbarn_project_memory' };
    const browser = { ...spec, name: 'workbarn-browser', env: { WORKBARN_BROWSER_GROUP: 'member' } };
    const hub = new McpHub({
      claudeServers: () => [],
      conversationServers: (id) => (id === 'member' ? [memory, browser] : []),
      excluded: () => new Set(),
      log: () => {},
    });
    hubs.push(hub);
    await hub.start();
    const before = process.env.WORKBARN_BROWSER_MCP_URL;
    // Workbarn's own browser serves the tools: the launcher is per conversation.
    process.env.WORKBARN_BROWSER_MCP_URL = 'http://127.0.0.1:1/mcp';
    try {
      const answer = await fetch(`${hub.baseUrl}/route`, {
        method: 'POST',
        body: JSON.stringify({ backend: 'claude', conversation: 'member', servers: [] }),
      });
      const routed = (await answer.json()) as { extra: Array<{ name: string }>; spawn: StdioSpec[] };
      expect(routed.extra.map((row) => row.name)).toEqual(['workbarn_project_memory']);
      expect(routed.spawn).toEqual([browser]);
      // The member's own entry of that name wins; other conversations get none.
      expect(hub.route('claude', [browser], 'member').spawn).toEqual([]);
      expect(hub.route('claude', [], 'other').spawn).toEqual([]);
      expect(hub.status().map((row) => row.name)).not.toContain('workbarn-browser');
    } finally {
      if (before === undefined) delete process.env.WORKBARN_BROWSER_MCP_URL;
      else process.env.WORKBARN_BROWSER_MCP_URL = before;
    }
  });

  it('keeps an excluded always-on connection out', async () => {
    const { spec } = fakeServer();
    const hub = await startHub([], ['shape-viewer'], [{ ...spec, name: 'shape-viewer' }]);
    expect(hub.route('codex', []).extra).toEqual([]);
  });

  it('keeps excluded and per-session team servers out', async () => {
    const { spec } = fakeServer();
    const hub = await startHub([], ['fake']);
    expect(hub.route('claude', [spec, { ...spec, name: 'workbarn-team' }]).routes).toEqual({});
  });

  it('reports a server that does not start, and stays up', async () => {
    const hub = await startHub();
    const { routes } = hub.route('claude', [
      { name: 'broken', command: process.execPath, args: ['-e', 'process.exit(3)'], env: {} },
    ]);
    await expect(connect(routes.broken)).rejects.toThrow();
    const { spec } = fakeServer();
    const client = await connect(hub.route('claude', [spec]).routes.fake);
    expect((await client.listTools()).tools).toHaveLength(1);
  });

  it('stops a server nobody used for a while and starts it again on next use', async () => {
    const { spec, launches } = fakeServer();
    const hub = await startHub();
    const url = hub.route('codex', [spec]).routes.fake;
    const client = await connect(url);
    hub.stopIdle(Date.now() + 1, 0);
    expect(hub.status()[0].state).toBe('idle');
    // The CLI's session survives: its next call starts the server again.
    expect((await client.listTools()).tools).toHaveLength(1);
    await connect(url);
    expect(fs.readFileSync(launches, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('warms connections several at a time, keeps them running and records which ones conversations use', async () => {
    const mail = fakeServer();
    const chat = fakeServer();
    const used: Array<{ id: string; name: string }> = [];
    const hub = new McpHub({
      claudeServers: () => [],
      excluded: () => new Set(['skipped']),
      used: (server) => used.push(server),
      log: () => {},
    });
    hubs.push(hub);
    await hub.start();
    const specs = [
      { ...mail.spec, name: 'mail' },
      { ...chat.spec, name: 'chat' },
      { ...fakeServer().spec, name: 'skipped' },
      { ...fakeServer().spec, name: 'workbarn-team' },
    ];
    await hub.warm(specs, 4);
    expect(hub.status().map((row) => [row.name, row.state])).toEqual([
      ['mail', 'running'],
      ['chat', 'running'],
    ]);
    // Warmed servers are never stopped as idle, and a conversation reuses the warmed copy.
    hub.stopIdle(Date.now() + 1, 0);
    expect(hub.status().every((row) => row.state === 'running')).toBe(true);
    const url = hub.route('claude', [{ ...mail.spec, name: 'mail' }]).routes.mail;
    await connect(url);
    expect(fs.readFileSync(mail.launches, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(used).toEqual([{ id: specKey({ ...mail.spec, name: 'mail' }), name: 'mail' }]);
  });

  it('answers only with its secret and on loopback', async () => {
    const hub = await startHub();
    const url = new URL(hub.baseUrl);
    expect(url.hostname).toBe('127.0.0.1');
    const wrong = await fetch(`${url.origin}/not-the-secret/route`, { method: 'POST', body: '{}' });
    expect(wrong.status).toBe(404);
    const right = await fetch(`${hub.baseUrl}/route`, {
      method: 'POST',
      body: JSON.stringify({ backend: 'claude', servers: [{ name: 'x' }] }),
    });
    expect(await right.json()).toEqual({ routes: {}, extra: [], spawn: [] });
  });
});

describe('MCP hub configuration', () => {
  it('reads the stdio servers of a Claude Code config and expands variables', () => {
    const servers = claudeStdioServers({
      mcpServers: {
        local: { command: 'uvx', args: ['tool', '${HOME_X}'], env: { KEY: '${MISSING:-fallback}' } },
        remote: { type: 'http', url: 'https://x/mcp' },
        broken: { args: [] },
      },
    });
    expect(servers).toEqual([
      { name: 'local', command: 'uvx', args: ['tool', expandEnv('${HOME_X}')], env: { KEY: 'fallback' } },
    ]);
    expect(expandEnv('a-${Y}-b', { Y: 'z' })).toBe('a-z-b');
  });

  it('treats a resolved command path and its bare name as the same server', () => {
    const base = { name: 'n', args: ['-y', 'pkg'], env: { A: '1' } };
    expect(specKey({ ...base, command: 'npx' })).toBe(
      specKey({ ...base, command: 'C:\\Program Files\\nodejs\\npx.cmd' })
    );
    expect(specKey({ ...base, command: 'npx' })).not.toBe(specKey({ ...base, command: 'npx', env: { A: '2' } }));
  });

  it('reads mcp-hub.json: excluded names and always-on names', () => {
    expect(parseHubConfig({ exclude: ['a', 3], always: ['look', 'look', '', null] })).toEqual({
      exclude: new Set(['a']),
      always: ['look'],
    });
    expect(parseHubConfig(null)).toEqual({ exclude: new Set(), always: [] });
  });

  it('turns Settings → Tools rows into stdio servers, only the asked and usable ones', () => {
    const rows = [
      {
        name: 'shape-viewer',
        transport_type: 'stdio',
        transport_config: JSON.stringify({ command: 'python.exe', args: ['look_server.py', 1], env: { A: 'x', B: 2 } }),
      },
      { name: 'remote', transport_type: 'http', transport_config: '{"url":"https://x"}' },
      { name: 'broken', transport_type: 'stdio', transport_config: 'not json' },
      { name: 'other', transport_type: 'stdio', transport_config: '{"command":"x"}' },
    ];
    expect(connectionSpecs(rows, ['remote', 'missing', 'broken', 'shape-viewer'])).toEqual([
      { name: 'shape-viewer', command: 'python.exe', args: ['look_server.py'], env: { A: 'x' } },
    ]);
  });

  it('warms every connection on the first start, afterwards only the ones used in the last two weeks', () => {
    const mail: StdioSpec = { name: 'mail', command: 'node', args: ['mail.js'], env: {} };
    const chat: StdioSpec = { name: 'chat', command: 'node', args: ['chat.js'], env: {} };
    const browser: StdioSpec = { name: 'workbarn-browser', command: 'node', args: ['browser.js'], env: {} };
    const now = Date.parse('2026-12-15T12:00:00Z');
    expect(connectionsToWarm([mail, chat, browser], {}, now)).toEqual([mail, chat]);
    const usage = {
      [specKey(mail)]: { name: 'mail', lastUsed: '2026-12-14T12:00:00Z' },
      [specKey(chat)]: { name: 'chat', lastUsed: '2026-11-20T12:00:00Z' },
    };
    expect(connectionsToWarm([mail, chat, browser], usage, now)).toEqual([mail]);
    // A connection whose command changed since it was used has a new id and waits for its first use.
    expect(connectionsToWarm([{ ...mail, args: ['mail2.js'] }], usage, now)).toEqual([]);
  });
});
