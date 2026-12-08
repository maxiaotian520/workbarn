/**
 * Keeps the Messages page's MCP connections (Outlook / Teams, Gmail, WhatsApp) running between calls.
 *
 * Starting a connector costs far more than a call: measured 2026-12-07, an Outlook connector takes ~1.8 s to start
 * and ~4 s for its first call (sign-in token), then ~0.1 s per call; Gmail ~0.5 s + ~0.5 s, then ~0.1 s. Each
 * connection (command, arguments and environment) therefore stays connected and is reused; one that is idle for
 * `idleMs` is closed, so a connector used only to open a mail does not stay in memory.
 */

/** One stdio MCP connection as Workbarn's backend lists it. */
export type PoolConnection = { command: string; args: string[]; env: Record<string, string> };

/** What the pool needs of a connected MCP client. */
export type PoolClient = {
  callTool: (name: string, args: Record<string, unknown>, timeoutMs: number) => Promise<PoolToolResult>;
  close: () => Promise<void>;
  /** Set by the pool: called when the connection ends by itself (the connector exited). */
  onclose?: () => void;
};
export type PoolToolResult = { text: string; isError: boolean };

export type McpPool = {
  /** Calls a tool, starting the connection when it is not running; a connection that broke is started again once. */
  call: (connection: PoolConnection, tool: string, args: Record<string, unknown>) => Promise<string>;
  /** Closes the connections of this command and arguments (any environment), e.g. after signing in again. */
  drop: (connection: Pick<PoolConnection, 'command' | 'args'>) => Promise<void>;
  /** Closes every connection (Workbarn quits). */
  closeAll: () => Promise<void>;
  /** How many connections are open now (tests and diagnostics). */
  size: () => number;
};

/** A connection unused this long is closed. */
export const POOL_IDLE_MS = 5 * 60_000;

type Entry = {
  client: Promise<PoolClient>;
  busy: number;
  timer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
};

const identity = (connection: Pick<PoolConnection, 'command' | 'args'>): string =>
  JSON.stringify([connection.command, connection.args]);
const keyOf = (connection: PoolConnection): string =>
  JSON.stringify([
    connection.command,
    connection.args,
    Object.entries(connection.env).toSorted(([a], [b]) => a.localeCompare(b)),
  ]);

/** The connection itself failed (it exited, its pipe closed, or a call never answered), not the tool. */
export const isConnectionFailure = (error: unknown): boolean =>
  /connection closed|not connected|EPIPE|ECONNRESET|spawn|exited|timed? ?out|-32001/i.test(
    error instanceof Error ? error.message : String(error)
  );

export function createMcpPool({
  connect,
  callTimeoutMs,
  idleMs = POOL_IDLE_MS,
}: {
  connect: (connection: PoolConnection) => Promise<PoolClient>;
  callTimeoutMs: number;
  idleMs?: number;
}): McpPool {
  const entries = new Map<string, Entry>();

  const close = (key: string, entry: Entry): Promise<void> => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    entry.closed = true;
    if (entries.get(key) === entry) entries.delete(key);
    return entry.client.then((client) => client.close()).catch((): undefined => undefined);
  };

  const open = (key: string, connection: PoolConnection): Entry => {
    const existing = entries.get(key);
    if (existing && !existing.closed) return existing;
    const entry: Entry = { client: connect(connection), busy: 0, timer: null, closed: false };
    entries.set(key, entry);
    entry.client.then(
      (client) => {
        client.onclose = () => {
          // The connector exited by itself: the next call starts it again.
          entry.closed = true;
          if (entries.get(key) === entry) entries.delete(key);
          if (entry.timer) clearTimeout(entry.timer);
        };
      },
      () => {
        entry.closed = true;
        if (entries.get(key) === entry) entries.delete(key);
      }
    );
    return entry;
  };

  const once = async (key: string, connection: PoolConnection, tool: string, args: Record<string, unknown>) => {
    const entry = open(key, connection);
    entry.busy += 1;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    try {
      const result = await (await entry.client).callTool(tool, args, callTimeoutMs);
      if (result.isError) throw new ToolError(result.text.slice(0, 300) || `${tool} failed.`);
      return result.text;
    } catch (error) {
      // A broken or hung connection is not reused; a tool that answered with an error keeps it.
      if (!(error instanceof ToolError)) void close(key, entry);
      throw error;
    } finally {
      entry.busy -= 1;
      if (entry.busy === 0 && !entry.closed) {
        entry.timer = setTimeout(() => void close(key, entry), idleMs);
        entry.timer.unref?.();
      }
    }
  };

  return {
    async call(connection, tool, args) {
      const key = keyOf(connection);
      const reused = entries.has(key);
      try {
        return await once(key, connection, tool, args);
      } catch (error) {
        // Only a connection that was already running may have died in between; a fresh one that fails is final.
        if (!reused || error instanceof ToolError || !isConnectionFailure(error)) throw error;
        return once(key, connection, tool, args);
      }
    },
    async drop(connection) {
      const id = identity(connection);
      await Promise.all(
        [...entries].filter(([key]) => key.startsWith(id.slice(0, -1))).map(([key, entry]) => close(key, entry))
      );
    },
    async closeAll() {
      await Promise.all([...entries].map(([key, entry]) => close(key, entry)));
    },
    size: () => entries.size,
  };
}

/** The tool itself reported an error (the connection is fine). */
export class ToolError extends Error {}

/** Connects with the official MCP client over stdio, as a pooled client. */
export async function connectStdio(connection: PoolConnection, timeoutMs: number): Promise<PoolClient> {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (typeof value === 'string') env[key] = value;
  delete env.ELECTRON_RUN_AS_NODE;
  Object.assign(env, connection.env);
  const transport = new StdioClientTransport({
    command: connection.command,
    args: connection.args,
    env,
    stderr: 'ignore',
  });
  const client = new Client({ name: 'workbarn-inbox', version: '1' });
  await client.connect(transport, { timeout: timeoutMs });
  const pooled: PoolClient = {
    async callTool(name, args, callTimeoutMs) {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: callTimeoutMs });
      const content = Array.isArray(result.content) ? result.content : [];
      const text = content
        .map((part) => (part && typeof part === 'object' && 'text' in part ? String(part.text) : ''))
        .join('\n');
      return { text, isError: Boolean(result.isError) };
    },
    close: () => client.close(),
  };
  client.onclose = () => pooled.onclose?.();
  return pooled;
}
