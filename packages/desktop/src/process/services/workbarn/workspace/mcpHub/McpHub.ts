import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  CompleteRequestSchema,
  CompleteResultSchema,
  GetPromptRequestSchema,
  GetPromptResultSchema,
  isInitializeRequest,
  ListPromptsRequestSchema,
  ListPromptsResultSchema,
  ListResourcesRequestSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesRequestSchema,
  ListResourceTemplatesResultSchema,
  ListToolsRequestSchema,
  ListToolsResultSchema,
  PromptListChangedNotificationSchema,
  ReadResourceRequestSchema,
  ReadResourceResultSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';

/** A stdio MCP server as a CLI would launch it. */
export type StdioSpec = { name: string; command: string; args: string[]; env: Record<string, string>; cwd?: string };
export type RouteAnswer = {
  routes: Record<string, string>;
  extra: Array<{ name: string; url: string }>;
  /** Servers the session starts itself, one copy of its own (a team member's in-app browser launcher). */
  spawn: StdioSpec[];
};
export type HubServerState = {
  name: string;
  state: 'starting' | 'running' | 'failed' | 'idle';
  clients: number;
  error?: string;
};

type Session = { transport: StreamableHTTPServerTransport; server: Server; upstream: Upstream };
type Upstream = {
  id: string;
  spec: StdioSpec;
  client?: Client;
  ready?: Promise<Client>;
  failedAt?: number;
  error?: string;
  sessions: Set<Session>;
  /** Kept running even without clients (the user's own Claude servers, started ahead of time). */
  keep?: boolean;
  /** Last time a CLI used it; a stopped server restarts transparently on the next request. */
  lastUsed: number;
  /** Requests in flight; a busy server is never stopped as idle. */
  busy: number;
  /** What the server offered when it first started; CLI sessions keep it across restarts. */
  capabilities?: ReturnType<Client['getServerCapabilities']>;
  info?: ReturnType<Client['getServerVersion']>;
  instructions?: string;
};

/** Names never shared: the team coordination server is per session by design. */
const NEVER_SHARED = new Set(['workbarn-team']);
/**
 * The in-app browser's launcher is per conversation while Workbarn's own browser serves the tools: the launcher
 * tells the browser which conversation is calling, which one shared copy could not (and it is only a thin forwarder,
 * so a copy per conversation costs nothing). With the legacy browser engine it stays shared as before: that
 * launcher needs the app's env, which a CLI that cleans the env of its MCP servers (Codex) only gets via the hub.
 */
const BROWSER_SERVER = 'workbarn-browser';
const BROWSER_ENDPOINT_ENV = 'WORKBARN_BROWSER_MCP_URL';
export const neverShared = (name: string, env: NodeJS.ProcessEnv = process.env): boolean =>
  NEVER_SHARED.has(name) || (name === BROWSER_SERVER && !!env[BROWSER_ENDPOINT_ENV]);
/** A server that failed to start is retried after this long, not on every new conversation. */
const RETRY_AFTER_FAILURE_MS = 60_000;
const CONNECT_TIMEOUT_MS = 120_000;
/** Tool calls may run long (builds, searches); the CLI applies its own limits on top. */
const REQUEST_TIMEOUT_MS = 60 * 60_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** A server no conversation used for this long is stopped (it starts again on next use); warmed ones stay. */
const IDLE_STOP_MS = 20 * 60_000;
const IDLE_CHECK_MS = 60_000;

const commandKey = (command: string): string =>
  path
    .basename(command)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1)$/, '');

/**
 * Identity of a server: two specs that would start the same program share one running copy. The command is compared
 * by name (WorkbarnCore resolves `npx` to its full path, a user config writes `npx`).
 */
export function specKey(spec: StdioSpec): string {
  const env = Object.entries(spec.env ?? {}).toSorted(([a], [b]) => a.localeCompare(b));
  return createHash('sha256')
    .update(JSON.stringify([spec.name, commandKey(spec.command), spec.args ?? [], env, spec.cwd ?? '']))
    .digest('hex')
    .slice(0, 20);
}

const environment = (extra: Record<string, string>): Record<string, string> => {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (typeof value === 'string') merged[key] = value;
  return { ...merged, ...extra };
};

async function readBody(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('Request too large.');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

const sendJson = (response: http.ServerResponse, status: number, value: unknown): void => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
};

/**
 * Workbarn's MCP hub. Each stdio MCP server is started ONCE and kept running; every conversation's CLI reaches it
 * over local streamable HTTP (`/<secret>/s/<id>`), so a new conversation no longer spawns and connects its own copy of
 * every server. WorkbarnCore asks `/<secret>/route` which of a session's stdio servers to send here (see the WorkbarnCore side
 * `workbarn_hub.rs`); for Claude Code the answer also covers the stdio servers of the user's own Claude config.
 */
export class McpHub {
  private readonly secret = randomBytes(18).toString('hex');
  private readonly upstreams = new Map<string, Upstream>();
  private readonly sessions = new Map<string, Session>();
  private server: http.Server | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private port = 0;

  constructor(
    private readonly options: {
      /** stdio servers of the user's own Claude Code config. */
      claudeServers: () => StdioSpec[];
      /** Connections every Claude Code and Codex conversation gets, whatever it selected (`mcp-hub.json` `always`). */
      alwaysServers?: () => StdioSpec[];
      /** Servers this one conversation gets on top of its own (a team member's project memory and browser). */
      conversationServers?: (conversation: string, backend: 'claude' | 'codex') => StdioSpec[];
      /** Server names the user keeps out of the hub. */
      excluded: () => Set<string>;
      /** Told each time a CLI opens a session on a server (to warm the servers in use at the next start). */
      used?: (server: { id: string; name: string }) => void;
      log?: (message: string) => void;
    }
  ) {}

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}/${this.secret}`;
  }

  async start(): Promise<string> {
    const server = http.createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        this.log(`request failed: ${(error as Error)?.message ?? String(error)}`);
        if (!response.headersSent) sendJson(response, 500, { error: 'MCP hub error' });
        else response.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.idleTimer = setInterval(() => this.stopIdle(), IDLE_CHECK_MS);
    this.idleTimer.unref();
    this.port = (server.address() as { port: number }).port;
    this.log(`listening on 127.0.0.1:${this.port}`);
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
    for (const session of this.sessions.values()) await session.transport.close().catch((): undefined => undefined);
    this.sessions.clear();
    for (const upstream of this.upstreams.values()) await upstream.client?.close().catch((): undefined => undefined);
    this.upstreams.clear();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }

  /**
   * Which of a session's stdio servers go through the hub, plus the servers the session gets on top: its
   * conversation's own extras and the always-on connections (Claude Code, Codex and Gemini's agy) and, for Claude Code, the user config's own. A session's own server of the
   * same name wins. A conversation's extra that is never shared (the in-app browser's launcher, which must know its
   * conversation) or that the user keeps out of the hub is handed back in `spawn`: the session starts its own copy.
   */
  route(backend: string, servers: StdioSpec[], conversation = ''): RouteAnswer {
    const excluded = this.options.excluded();
    const shareable = (name: string): boolean => !neverShared(name) && !excluded.has(name);
    const routes: Record<string, string> = {};
    for (const spec of servers) if (shareable(spec.name)) routes[spec.name] = this.urlFor(this.register(spec));
    const extra: RouteAnswer['extra'] = [];
    const spawn: StdioSpec[] = [];
    const present = new Set(servers.map((spec) => spec.name));
    const add = (specs: StdioSpec[]): void => {
      for (const spec of specs) {
        if (present.has(spec.name) || !shareable(spec.name)) continue;
        present.add(spec.name);
        extra.push({ name: spec.name, url: this.urlFor(this.register(spec)) });
      }
    };
    if (['claude', 'codex', 'antigravity'].includes(backend)) {
      const engine = backend === 'claude' ? 'claude' : 'codex';
      if (conversation) {
        const own = this.options.conversationServers?.(conversation, engine) ?? [];
        add(own);
        for (const spec of own) {
          if (present.has(spec.name)) continue;
          present.add(spec.name);
          spawn.push(spec);
        }
      }
      add(this.options.alwaysServers?.() ?? []);
    }
    if (backend === 'claude') add(this.options.claudeServers());
    return { routes, extra, spawn };
  }

  /**
   * Starts servers ahead of the first conversation and keeps them running (never stopped as idle), `parallel` at a
   * time so start-up stays light. A slow server (a mailbox connection took 23 s) is then ready when the first chat
   * after a restart connects, instead of making that chat wait for it.
   */
  async warm(specs: StdioSpec[], parallel = 1): Promise<void> {
    const excluded = this.options.excluded();
    const queue = specs.filter((spec) => !neverShared(spec.name) && !excluded.has(spec.name));
    const next = async (): Promise<void> => {
      for (let spec = queue.shift(); spec; spec = queue.shift()) {
        const upstream = this.upstreams.get(specKey(spec)) ?? this.register(spec);
        upstream.keep = true;
        // oxlint-disable-next-line no-await-in-loop
        await this.connect(upstream).catch((): undefined => undefined);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, parallel) }, next));
  }

  status(): HubServerState[] {
    return [...this.upstreams.values()].map((upstream) => ({
      name: upstream.spec.name,
      state: upstream.client ? 'running' : upstream.ready ? 'starting' : upstream.failedAt ? 'failed' : 'idle',
      clients: upstream.sessions.size,
      ...(upstream.error && !upstream.client ? { error: upstream.error } : {}),
    }));
  }

  /** Stops servers that no conversation has used for a while; they start again on next use. */
  stopIdle(now = Date.now(), idleMs = IDLE_STOP_MS): void {
    for (const upstream of this.upstreams.values()) {
      if (upstream.keep || upstream.busy > 0 || !upstream.client || now - upstream.lastUsed < idleMs) continue;
      const { client } = upstream;
      upstream.client = undefined;
      this.log(`"${upstream.spec.name}" idle, stopped`);
      void client.close().catch((): undefined => undefined);
    }
  }

  private log(message: string): void {
    (this.options.log ?? ((text: string) => console.log(text)))(`[McpHub] ${message}`);
  }

  private urlFor(upstream: Upstream): string {
    return `${this.baseUrl}/s/${upstream.id}`;
  }

  /** Registers a server (once) and starts it in the background so it is ready when the CLI connects. */
  private register(spec: StdioSpec): Upstream {
    const id = specKey(spec);
    let upstream = this.upstreams.get(id);
    if (!upstream) {
      upstream = { id, spec, sessions: new Set(), lastUsed: Date.now(), busy: 0 };
      this.upstreams.set(id, upstream);
    }
    void this.connect(upstream).catch((): undefined => undefined);
    return upstream;
  }

  private connect(upstream: Upstream): Promise<Client> {
    if (upstream.client) return Promise.resolve(upstream.client);
    if (upstream.ready) return upstream.ready;
    if (upstream.failedAt && Date.now() - upstream.failedAt < RETRY_AFTER_FAILURE_MS)
      return Promise.reject(new Error(upstream.error ?? 'did not start'));
    const { spec } = upstream;
    const transport = new StdioClientTransport({
      command: spec.command,
      args: spec.args ?? [],
      env: environment(spec.env ?? {}),
      cwd: spec.cwd ?? os.homedir(),
      stderr: 'pipe',
    });
    const stderr: string[] = [];
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderr.push(...String(chunk).split(/\r?\n/).filter(Boolean));
      stderr.splice(0, Math.max(0, stderr.length - 5));
    });
    const client = new Client({ name: 'workbarn-mcp-hub', version: '1.0.0' }, { capabilities: {} });
    const started = Date.now();
    upstream.ready = client.connect(transport, { timeout: CONNECT_TIMEOUT_MS }).then(
      () => {
        upstream.client = client;
        upstream.lastUsed = Date.now();
        upstream.capabilities ??= client.getServerCapabilities();
        upstream.info ??= client.getServerVersion();
        upstream.instructions ??= client.getInstructions();
        upstream.ready = undefined;
        upstream.failedAt = undefined;
        upstream.error = undefined;
        this.listen(upstream, client);
        this.log(`"${spec.name}" running (${Date.now() - started} ms)`);
        return client;
      },
      (error: unknown) => {
        upstream.ready = undefined;
        upstream.failedAt = Date.now();
        upstream.error =
          `${(error as Error)?.message ?? String(error)}${stderr.length ? ` — ${stderr.join(' | ')}` : ''}`.slice(
            0,
            500
          );
        void transport.close().catch((): undefined => undefined);
        this.log(`"${spec.name}" did not start: ${upstream.error}`);
        throw error;
      }
    );
    return upstream.ready;
  }

  /** Relays list-changed notices to every connected CLI; a server that exits restarts on its next use. */
  private listen(upstream: Upstream, client: Client): void {
    const relay = (send: (server: Server) => Promise<void>) => (): void => {
      for (const session of upstream.sessions) void send(session.server).catch((): undefined => undefined);
    };
    client.setNotificationHandler(
      ToolListChangedNotificationSchema,
      relay((server) => server.sendToolListChanged())
    );
    client.setNotificationHandler(
      ResourceListChangedNotificationSchema,
      relay((server) => server.sendResourceListChanged())
    );
    client.setNotificationHandler(
      PromptListChangedNotificationSchema,
      relay((server) => server.sendPromptListChanged())
    );
    client.onclose = () => {
      if (upstream.client !== client) return;
      upstream.client = undefined;
      this.log(`"${upstream.spec.name}" exited; it restarts on next use`);
    };
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const parts = new URL(request.url ?? '/', 'http://127.0.0.1').pathname.split('/').filter(Boolean);
    if (parts[0] !== this.secret) return sendJson(response, 404, { error: 'Not found' });
    if (parts[1] === 'route' && parts.length === 2 && request.method === 'POST') {
      const body = (await readBody(request)) as
        | { backend?: unknown; servers?: unknown; conversation?: unknown }
        | undefined;
      const servers = Array.isArray(body?.servers) ? body.servers.filter(isSpec) : [];
      return sendJson(
        response,
        200,
        this.route(String(body?.backend ?? ''), servers, String(body?.conversation ?? ''))
      );
    }
    if (parts[1] === 's' && parts[2] && parts.length === 3) return this.handleMcp(parts[2], request, response);
    return sendJson(response, 404, { error: 'Not found' });
  }

  /** Streamable-HTTP MCP endpoint of one shared server; each CLI connection is its own MCP session. */
  private async handleMcp(id: string, request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const upstream = this.upstreams.get(id);
    if (!upstream) return sendJson(response, 404, { error: 'Unknown MCP server' });
    const sessionId = request.headers['mcp-session-id'];
    if (typeof sessionId === 'string') {
      const session = this.sessions.get(sessionId);
      if (!session || session.upstream !== upstream)
        return sendJson(response, 404, {
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found' },
          id: null,
        });
      const body = request.method === 'POST' ? await readBody(request) : undefined;
      return session.transport.handleRequest(request, response, body);
    }
    if (request.method !== 'POST') return sendJson(response, 400, { error: 'An MCP session starts with initialize.' });
    const body = await readBody(request);
    if (!isInitializeRequest(body))
      return sendJson(response, 400, {
        jsonrpc: '2.0',
        error: { code: -32600, message: 'An MCP session starts with initialize.' },
        id: null,
      });
    try {
      await this.connect(upstream);
    } catch (error) {
      return sendJson(response, 502, {
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: `MCP server "${upstream.spec.name}" did not start: ${(error as Error).message}`,
        },
        id: (body as { id?: unknown }).id ?? null,
      });
    }
    const server = new Server(upstream.info ?? { name: upstream.spec.name, version: '0' }, {
      capabilities: upstream.capabilities ?? {},
      instructions: upstream.instructions,
    });
    forward(server, upstream.capabilities ?? {}, async (call) => {
      upstream.busy += 1;
      try {
        return await call(await this.connect(upstream));
      } finally {
        upstream.busy -= 1;
        upstream.lastUsed = Date.now();
      }
    });
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newId) => {
        const session = { transport, server, upstream };
        this.sessions.set(newId, session);
        upstream.sessions.add(session);
        try {
          this.options.used?.({ id: upstream.id, name: upstream.spec.name });
        } catch {
          /* Recording use only decides what to warm next time; it never breaks a session. */
        }
      },
    });
    transport.onclose = () => {
      const closedId = transport.sessionId;
      const session = closedId ? this.sessions.get(closedId) : undefined;
      if (closedId) this.sessions.delete(closedId);
      if (session) upstream.sessions.delete(session);
    };
    await server.connect(transport);
    await transport.handleRequest(request, response, body);
  }
}

function isSpec(value: unknown): value is StdioSpec {
  const row = value as Partial<StdioSpec> | null;
  return (
    !!row &&
    typeof row.name === 'string' &&
    !!row.name &&
    typeof row.command === 'string' &&
    !!row.command &&
    (row.args === undefined || (Array.isArray(row.args) && row.args.every((arg) => typeof arg === 'string')))
  );
}

/** Answers a CLI's requests from the shared server, for the capabilities that server has. */
function forward(
  server: Server,
  capabilities: NonNullable<ReturnType<Client['getServerCapabilities']>>,
  use: <T>(call: (client: Client) => Promise<T>) => Promise<T>
): void {
  const options = { timeout: REQUEST_TIMEOUT_MS };
  const pass =
    <R extends Parameters<Client['request']>[1]>(schema: R) =>
    async (request: { method: string; params?: Record<string, unknown> }) =>
      use((client) => client.request({ method: request.method, params: request.params }, schema, options));
  if (capabilities.tools) {
    server.setRequestHandler(ListToolsRequestSchema, pass(ListToolsResultSchema));
    server.setRequestHandler(CallToolRequestSchema, pass(CallToolResultSchema));
  }
  if (capabilities.resources) {
    server.setRequestHandler(ListResourcesRequestSchema, pass(ListResourcesResultSchema));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, pass(ListResourceTemplatesResultSchema));
    server.setRequestHandler(ReadResourceRequestSchema, pass(ReadResourceResultSchema));
  }
  if (capabilities.prompts) {
    server.setRequestHandler(ListPromptsRequestSchema, pass(ListPromptsResultSchema));
    server.setRequestHandler(GetPromptRequestSchema, pass(GetPromptResultSchema));
  }
  if (capabilities.completions) server.setRequestHandler(CompleteRequestSchema, pass(CompleteResultSchema));
}
