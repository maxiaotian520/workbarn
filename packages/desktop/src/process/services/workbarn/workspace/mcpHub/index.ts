import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { McpHub, specKey, type StdioSpec } from './McpHub';
import { userClaudeConfigFile } from '../cliHomes';

export { McpHub, specKey, type StdioSpec, type RouteAnswer, type HubServerState } from './McpHub';

/** Env var that tells WorkbarnCore where the hub is (read by `workbarn_hub.rs`). */
export const HUB_ENV = 'WORKBARN_MCP_HUB_URL';

/** `${VAR}` and `${VAR:-default}` as Claude Code expands them in MCP configs. */
export const expandEnv = (value: string, env: NodeJS.ProcessEnv = process.env): string =>
  value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) =>
    env[name] !== undefined ? String(env[name]) : (fallback ?? '')
  );

/** Re-reads a JSON file only when it changed. */
function cachedJson<T>(file: string, parse: (value: unknown) => T, empty: T): () => T {
  let stamp = '';
  let value = empty;
  return () => {
    try {
      const stat = fs.statSync(file);
      const next = `${stat.mtimeMs}:${stat.size}`;
      if (next !== stamp) {
        value = parse(JSON.parse(fs.readFileSync(file, 'utf8')));
        stamp = next;
      }
    } catch {
      value = empty;
      stamp = '';
    }
    return value;
  };
}

/** The stdio servers in the user-scope `mcpServers` of a Claude Code config file (`~/.claude.json`). */
export function claudeStdioServers(config: unknown): StdioSpec[] {
  const servers = (config as { mcpServers?: Record<string, unknown> } | null)?.mcpServers ?? {};
  const result: StdioSpec[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    const row = raw as { type?: unknown; command?: unknown; args?: unknown; env?: unknown };
    if ((row.type ?? 'stdio') !== 'stdio' || typeof row.command !== 'string' || !row.command) continue;
    const args = Array.isArray(row.args) ? row.args.filter((arg): arg is string => typeof arg === 'string') : [];
    const env =
      row.env && typeof row.env === 'object'
        ? Object.fromEntries(
            Object.entries(row.env as Record<string, unknown>)
              .filter(([, value]) => typeof value === 'string')
              .map(([key, value]) => [key, expandEnv(value as string)])
          )
        : {};
    result.push({ name, command: expandEnv(row.command), args: args.map((arg) => expandEnv(arg)), env });
  }
  return result;
}

/** `data/platform/mcp-hub.json`: servers kept out of the hub, and connections every conversation gets. */
export type HubConfig = { exclude: Set<string>; always: string[] };

const names = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((name): name is string => typeof name === 'string' && name.trim() !== '') : [];

export function parseHubConfig(value: unknown): HubConfig {
  const row = (value ?? {}) as { exclude?: unknown; always?: unknown };
  return { exclude: new Set(names(row.exclude)), always: [...new Set(names(row.always))] };
}

type ConnectionRow = { name: unknown; transport_type: unknown; transport_config: unknown };

/**
 * The stdio connections of Settings → Tools (WorkbarnCore's `mcp_servers`) with the given names that exist and are
 * switched on, in the order asked. A connection switched off or deleted there drops out of every conversation.
 */
export function connectionSpecs(rows: ConnectionRow[], wanted: string[]): StdioSpec[] {
  const byName = new Map<string, StdioSpec>();
  for (const row of rows) {
    if (typeof row.name !== 'string' || row.transport_type !== 'stdio') continue;
    let config: { command?: unknown; args?: unknown; env?: unknown; cwd?: unknown };
    try {
      config = JSON.parse(String(row.transport_config));
    } catch {
      continue;
    }
    if (typeof config.command !== 'string' || !config.command) continue;
    const env =
      config.env && typeof config.env === 'object'
        ? (Object.fromEntries(
            Object.entries(config.env as Record<string, unknown>).filter(([, value]) => typeof value === 'string')
          ) as Record<string, string>)
        : {};
    byName.set(row.name, {
      name: row.name,
      command: config.command,
      args: names(config.args),
      env,
      ...(typeof config.cwd === 'string' && config.cwd ? { cwd: config.cwd } : {}),
    });
  }
  return wanted.map((name) => byName.get(name)).filter((spec): spec is StdioSpec => Boolean(spec));
}

/**
 * Reads Settings → Tools connections from WorkbarnCore's database (read only; nothing when it cannot be read): the
 * ones named, or every switched-on stdio connection when `wanted` is `'all'`.
 */
function readConnections(database: string, wanted: string[] | 'all'): StdioSpec[] {
  if ((wanted !== 'all' && !wanted.length) || !fs.existsSync(database)) return [];
  try {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const rows = db
        .prepare(
          'SELECT name, transport_type, transport_config FROM mcp_servers WHERE enabled=1 AND deleted_at IS NULL'
        )
        .all() as ConnectionRow[];
      return connectionSpecs(rows, wanted === 'all' ? rows.map((row) => String(row.name)) : wanted);
    } finally {
      db.close();
    }
  } catch (error) {
    console.warn('[McpHub] always-on connections not read:', (error as Error)?.message);
    return [];
  }
}

type MemberServer = (extra: Record<string, unknown>, backend: 'claude' | 'codex') => StdioSpec | undefined;
/** The in-app browser's launcher for one conversation; none while agents do not get the browser. */
type MemberBrowser = (conversation: string) => StdioSpec | undefined;
let memberServer: MemberServer | undefined;
let memberBrowser: MemberBrowser | undefined;

/** Says which memory server a team member gets (set once the memory service exists; see `memberServers`). */
export function setMemberServer(server: MemberServer | undefined): void {
  memberServer = server;
}

/** Says which browser launcher a team member gets (see `memberServers`). */
export function setMemberBrowser(browser: MemberBrowser | undefined): void {
  memberBrowser = browser;
}

/** The user switched this connection off in Settings → Tools (no row, or no such table, counts as on). */
function switchedOff(db: DatabaseSync, name: string): boolean {
  try {
    const row = db.prepare('SELECT enabled FROM mcp_servers WHERE name=? AND deleted_at IS NULL').get(name);
    return row !== undefined && Number(row.enabled) === 0;
  } catch {
    return false;
  }
}

/**
 * The servers a team member's session (its Leader's too) gets on top of its own: the project's memory and the in-app
 * browser. WorkbarnCore rebuilds a member's connections from its assistant on every start, so they cannot be stored
 * on the conversation the way ordinary conversations store theirs; none for ordinary conversations. No browser when
 * the user switched its connection off in the MCP settings.
 */
export function memberServers(
  database: string,
  conversation: string,
  backend: 'claude' | 'codex',
  server: MemberServer | undefined = memberServer,
  browser: MemberBrowser | undefined = memberBrowser
): StdioSpec[] {
  if ((!server && !browser) || !fs.existsSync(database)) return [];
  try {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const row = db.prepare('SELECT extra FROM conversations WHERE id=?').get(conversation);
      const extra = JSON.parse(String(row?.extra ?? '{}')) as Record<string, unknown>;
      if (!extra.teamId) return [];
      const specs: StdioSpec[] = [];
      const memory = server?.(extra, backend);
      if (memory) specs.push(memory);
      const launcher = browser?.(conversation);
      if (launcher && !switchedOff(db, launcher.name)) specs.push(launcher);
      return specs;
    } finally {
      db.close();
    }
  } catch (error) {
    console.warn('[McpHub] team member servers not attached:', (error as Error)?.message);
    return [];
  }
}

/** Connections a conversation used within this long are started with the hub. */
export const WARM_RECENT_MS = 14 * 24 * 60 * 60_000;
/** Connections warmed at once at start-up. */
const WARM_PARALLEL = 4;
/** A server's last use is written again only after this long (one write per server per hour at most). */
const USAGE_WRITE_EVERY_MS = 60 * 60_000;

/** `data/platform/mcp-hub-usage.json`: hub id → name and last use. Ids and names only, never commands or keys. */
export type HubUsage = Record<string, { name: string; lastUsed: string }>;

/**
 * The Settings → Tools connections to start with the hub: those a conversation used recently (matched by hub id,
 * which is the same for the same name, command, arguments and environment), or every one when nothing was recorded
 * yet (the first start after this was installed).
 */
export function connectionsToWarm(
  connections: StdioSpec[],
  usage: HubUsage,
  now = Date.now(),
  recentMs = WARM_RECENT_MS
): StdioSpec[] {
  // The in-app browser's launcher is per conversation (see McpHub `neverShared`), never a shared server to warm.
  const shared = connections.filter((spec) => spec.name !== 'workbarn-browser');
  if (!Object.keys(usage).length) return shared;
  return shared.filter((spec) => {
    const seen = usage[specKey(spec)];
    return Boolean(seen) && now - Date.parse(seen.lastUsed) < recentMs;
  });
}

function usageRecorder(file: string): { read: () => HubUsage; used: (server: { id: string; name: string }) => void } {
  let usage: HubUsage = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) usage = parsed as HubUsage;
  } catch {
    /* Nothing recorded yet. */
  }
  return {
    read: () => usage,
    used: ({ id, name }) => {
      const now = Date.now();
      const seen = usage[id];
      if (seen && seen.name === name && now - Date.parse(seen.lastUsed) < USAGE_WRITE_EVERY_MS) return;
      usage = { ...usage, [id]: { name, lastUsed: new Date(now).toISOString() } };
      try {
        const temporary = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(usage, null, 2));
        fs.renameSync(temporary, file);
      } catch (error) {
        console.warn('[McpHub] usage not recorded:', (error as Error)?.message);
      }
    },
  };
}

let hub: McpHub | null = null;

/**
 * Starts Workbarn's MCP hub and publishes its address to WorkbarnCore (inherited env), then starts the user's Claude
 * Code stdio servers in the background so the first conversation finds them running. `data/platform/mcp-hub.json`:
 * `{"exclude": ["name", …]}` keeps servers out of the hub (they then start per conversation as before);
 * `{"always": ["name", …]}` gives every Claude Code, Codex and Gemini conversation those Settings → Tools connections,
 * whatever the conversation selected (read on each conversation start, so no restart is needed).
 */
export async function startMcpHub(platformRoot: string): Promise<string | null> {
  if (hub) return hub.baseUrl;
  // The user's own config (it holds their MCP servers and their keys); Workbarn's own Claude Code folder has no
  // copy of it, so the keys stay where the user put them.
  const claudeConfig = userClaudeConfigFile(process.env, os.homedir());
  const claudeServers = cachedJson(claudeConfig, claudeStdioServers, [] as StdioSpec[]);
  const config = cachedJson(path.join(platformRoot, 'data', 'platform', 'mcp-hub.json'), parseHubConfig, {
    exclude: new Set<string>(),
    always: [],
  } as HubConfig);
  const desktopData = process.env.WORKBARN_APP_DATA_DIR || path.join(platformRoot, 'data', 'desktop');
  const database = path.join(desktopData, 'workbarn', 'workbarn-backend.db');
  const usage = usageRecorder(path.join(platformRoot, 'data', 'platform', 'mcp-hub-usage.json'));
  const candidate = new McpHub({
    claudeServers,
    alwaysServers: () => readConnections(database, config().always),
    conversationServers: (conversation, backend) => memberServers(database, conversation, backend),
    excluded: () => config().exclude,
    used: usage.used,
  });
  try {
    const url = await candidate.start();
    hub = candidate;
    process.env[HUB_ENV] = url;
    void candidate.warm(claudeServers());
    // Settings → Tools connections start on first use otherwise: after a restart the first chat waited ~25 s for them.
    void candidate.warm(connectionsToWarm(readConnections(database, 'all'), usage.read()), WARM_PARALLEL);
    return url;
  } catch (error) {
    console.warn('[McpHub] not started; MCP servers start per conversation:', (error as Error)?.message);
    return null;
  }
}

export async function stopMcpHub(): Promise<void> {
  const running = hub;
  hub = null;
  delete process.env[HUB_ENV];
  await running?.stop();
}

export const mcpHub = (): McpHub | null => hub;
