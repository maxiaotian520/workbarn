import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { McpHub, type StdioSpec } from './McpHub';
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

/** Reads the always-on connections from WorkbarnCore's database (read only; nothing when it cannot be read). */
function readConnections(database: string, wanted: string[]): StdioSpec[] {
  if (!wanted.length || !fs.existsSync(database)) return [];
  try {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      const rows = db
        .prepare(
          'SELECT name, transport_type, transport_config FROM mcp_servers WHERE enabled=1 AND deleted_at IS NULL'
        )
        .all() as ConnectionRow[];
      return connectionSpecs(rows, wanted);
    } finally {
      db.close();
    }
  } catch (error) {
    console.warn('[McpHub] always-on connections not read:', (error as Error)?.message);
    return [];
  }
}

let hub: McpHub | null = null;

/**
 * Starts Workbarn's MCP hub and publishes its address to WorkbarnCore (inherited env), then starts the user's Claude
 * Code stdio servers in the background so the first conversation finds them running. `data/platform/mcp-hub.json`:
 * `{"exclude": ["name", …]}` keeps servers out of the hub (they then start per conversation as before);
 * `{"always": ["name", …]}` gives every Claude Code and Codex conversation those Settings → Tools connections,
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
  const candidate = new McpHub({
    claudeServers,
    alwaysServers: () => readConnections(database, config().always),
    excluded: () => config().exclude,
  });
  try {
    const url = await candidate.start();
    hub = candidate;
    process.env[HUB_ENV] = url;
    void candidate.warm(claudeServers());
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
