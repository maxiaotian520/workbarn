import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

/** One model call with its token use, read from a Claude Code or Codex session file. */
export type UsageEvent = {
  at: number;
  model?: string;
  effort?: string;
  /** Uncached input tokens. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
};

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function eachLine(file: string, visit: (row: Record<string, unknown>) => void): Promise<void> {
  const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as unknown;
      if (row && typeof row === 'object') visit(row as Record<string, unknown>);
    } catch {
      /* A torn last line while the CLI writes: skip it. */
    }
  }
}

/** Claude Code JSONL: one event per API request (content blocks of one request repeat its usage). */
export async function claudeUsage(file: string, from: number, to: number): Promise<UsageEvent[]> {
  const seen = new Set<string>();
  const events: UsageEvent[] = [];
  await eachLine(file, (row) => {
    if (row.type !== 'assistant') return;
    const message = (row.message ?? {}) as Record<string, unknown>;
    const usage = message.usage as Record<string, unknown> | undefined;
    const at = Date.parse(String(row.timestamp ?? ''));
    if (!usage || !(at >= from && at < to)) return;
    const key = text(row.requestId) ?? text(message.id) ?? text(row.uuid) ?? String(at);
    if (seen.has(key)) return;
    seen.add(key);
    events.push({
      at,
      model: text(message.model),
      effort: text(row.effort) ?? text(row.perTurnEffort),
      input: num(usage.input_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
      cacheWrite: num(usage.cache_creation_input_tokens),
      output: num(usage.output_tokens),
    });
  });
  return events;
}

/** Codex rollout JSONL: `turn_context` sets model and effort, each `token_count` is one API call. */
export async function codexUsage(file: string, from: number, to: number): Promise<UsageEvent[]> {
  const events: UsageEvent[] = [];
  let model: string | undefined;
  let effort: string | undefined;
  await eachLine(file, (row) => {
    const payload = (row.payload ?? {}) as Record<string, unknown>;
    if (row.type === 'turn_context') {
      model = text(payload.model) ?? model;
      effort = text(payload.effort) ?? effort;
      return;
    }
    if (payload.type !== 'token_count') return;
    const last = ((payload.info ?? {}) as Record<string, unknown>).last_token_usage as
      | Record<string, unknown>
      | undefined;
    const at = Date.parse(String(row.timestamp ?? ''));
    if (!last || !(at >= from && at < to)) return;
    const cached = num(last.cached_input_tokens);
    events.push({
      at,
      model,
      effort,
      input: Math.max(0, num(last.input_tokens) - cached),
      cacheRead: cached,
      cacheWrite: num(last.cache_write_input_tokens),
      output: num(last.output_tokens),
    });
  });
  return events;
}

/**
 * Session files changed since `since`, by session id, under the given CLI homes (Claude `projects`, Codex
 * `sessions`). Names carry the id: `<id>.jsonl` (Claude) and `rollout-<time>-<id>.jsonl` (Codex).
 */
export function indexSessionFiles(roots: string[], since: number): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (directory: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (depth < 5) walk(full, depth + 1);
        continue;
      }
      if (!entry.name.endsWith('.jsonl')) continue;
      const id = (entry.name.match(new RegExp(UUID.source + '(?=\\.jsonl$)', 'i')) ?? [])[0];
      if (!id || found.has(id.toLowerCase())) continue;
      try {
        if (fs.statSync(full).mtimeMs < since) continue;
      } catch {
        continue;
      }
      found.set(id.toLowerCase(), full);
    }
  };
  for (const root of roots) walk(root, 0);
  return found;
}

/** Where Workbarn's CLIs keep session files: its own homes, the extra accounts and the user's own homes. */
export function sessionRoots(dataRoot: string, home: string): string[] {
  const roots = [
    path.join(dataRoot, 'cli-home', 'claude', 'projects'),
    path.join(dataRoot, 'cli-home', 'codex', 'sessions'),
    path.join(home, '.claude', 'projects'),
    path.join(home, '.codex', 'sessions'),
  ];
  const accounts = path.join(dataRoot, 'platform', 'accounts');
  try {
    for (const name of fs.readdirSync(accounts))
      roots.push(path.join(accounts, name, 'projects'), path.join(accounts, name, 'sessions'));
  } catch {
    /* No extra accounts. */
  }
  return roots;
}
