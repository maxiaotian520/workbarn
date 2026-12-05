import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { MemoryStore } from '../memory/MemoryStore';
import { atomicWrite, object, readJson, safePath } from '../memory/io';

/**
 * One-time move of Codex desktop projects into Workbarn. A plan file (written by the migration script from the
 * Codex data) lists, per target folder, the conversations with their visible messages and the memories to keep.
 * On start-up Workbarn applies it once: registers each project, creates each conversation for the Codex agent,
 * writes its earlier messages, saves the memories, archives the projects that should be archived, and leaves a
 * hand-off note per conversation that rides with its first new message (Codex starts a new thread there).
 */

export type CodexImportMessage = { role: 'user' | 'assistant'; text: string; at: number };
export type CodexImportConversation = {
  thread: string;
  name: string;
  model?: string;
  effort?: string;
  createdAt: number;
  messages: CodexImportMessage[];
  /** Earlier conversation for the agent, sent hidden with the first new message. */
  handoff: string;
};
export type CodexImportProject = {
  workspace: string;
  archive: boolean;
  memories: Array<{ key: string; title: string; text: string }>;
  conversations: CodexImportConversation[];
};
export type CodexImportPlan = { version: 1; assistantId: string; projects: CodexImportProject[] };
export type CodexImportResult = {
  conversations: Record<string, string>;
  memories: string[];
  archived: string[];
  errors: string[];
  finishedAt?: string;
};

type Backend = (method: 'GET' | 'POST', relative: string, body?: unknown) => Promise<Record<string, unknown>>;
type SqliteDatabase = {
  prepare(sql: string): { run(...values: unknown[]): unknown };
  exec(sql: string): void;
  close(): void;
};
type Sqlite = { DatabaseSync: new (file: string, options: { timeout: number }) => SqliteDatabase };

const CONVERSATION_ID = /^[a-zA-Z0-9_-]+$/;

export const codexImportDirectory = (store: MemoryStore): string => safePath(store.base, 'imports', 'codex');

const handoffFile = (store: MemoryStore, conversationId: string): string =>
  safePath(store.base, 'handoffs', conversationId + '.md');

/**
 * The hand-off note of an imported conversation, once: it is renamed to `.sent.md` when taken, so only the first
 * new message carries it (the agent's new thread keeps it from then on).
 */
export function takeHandoff(store: MemoryStore, conversationId: string): string {
  if (!CONVERSATION_ID.test(conversationId)) return '';
  const file = handoffFile(store, conversationId);
  if (!fs.existsSync(file)) return '';
  const text = fs.readFileSync(file, 'utf8');
  fs.renameSync(file, file.replace(/\.md$/, '.sent.md'));
  return text;
}

/** Earlier messages of a new conversation, in their original order and times. */
function writeMessages(sqlite: Sqlite, database: string, conversationId: string, item: CodexImportConversation): void {
  const connection = new sqlite.DatabaseSync(database, { timeout: 10000 });
  try {
    connection.exec('BEGIN IMMEDIATE');
    const insert = connection.prepare(
      "INSERT INTO messages (id, conversation_id, msg_id, type, content, position, status, hidden, created_at) VALUES (?, ?, ?, 'text', ?, ?, 'finish', 0, ?)"
    );
    // A long Codex thread can be re-created later than its first message; the conversation starts at its first message.
    const first = Math.min(item.createdAt, ...item.messages.map((message) => message.at));
    let last = first;
    for (const message of item.messages) {
      const id = randomUUID();
      last = Math.max(last, message.at);
      insert.run(
        id,
        conversationId,
        id,
        JSON.stringify({ content: message.text }),
        message.role === 'user' ? 'right' : 'left',
        message.at
      );
    }
    connection
      .prepare("UPDATE conversations SET created_at = ?, updated_at = ?, status = 'finished' WHERE id = ?")
      .run(first, last, conversationId);
    connection.exec('COMMIT');
  } catch (error) {
    try {
      connection.exec('ROLLBACK');
    } catch {
      /* Nothing to roll back. */
    }
    throw error;
  } finally {
    connection.close();
  }
}

/**
 * Applies a pending plan. Safe to re-run: conversations and memories already done (listed in the result file) are
 * skipped, so an interrupted import continues where it stopped. Returns undefined when there is no plan.
 */
export async function runCodexImport(
  store: MemoryStore,
  database: string,
  backend: Backend,
  loadSqlite: () => Promise<Sqlite> = async () => (await import('node:sqlite')) as unknown as Sqlite
): Promise<CodexImportResult | undefined> {
  const directory = codexImportDirectory(store);
  const planFile = safePath(directory, 'plan.json');
  if (!fs.existsSync(planFile)) return undefined;
  const plan = readJson<CodexImportPlan>(planFile, { version: 1, assistantId: '', projects: [] });
  const resultFile = safePath(directory, 'result.json');
  const result = readJson<CodexImportResult>(resultFile, { conversations: {}, memories: [], archived: [], errors: [] });
  const save = (): void => atomicWrite(resultFile, result);
  const sqlite = await loadSqlite();
  for (const project of plan.projects) {
    if (!fs.existsSync(project.workspace)) {
      result.errors.push(`Folder not found: ${project.workspace}`);
      continue;
    }
    // Archived projects stay out of the sidebar's project list; their conversations move to the archive below.
    const registered = await store.register(project.workspace, { sidebar: !project.archive });
    for (const memory of project.memories) {
      if (result.memories.includes(memory.key)) continue;
      await store.remember(registered.id, {
        key: memory.key,
        title: memory.title,
        text: memory.text,
        kind: 'fact',
        provider: 'codex',
      });
      result.memories.push(memory.key);
      save();
    }
    const createdHere: string[] = [];
    for (const item of project.conversations) {
      const existing = result.conversations[item.thread];
      if (existing) {
        createdHere.push(existing);
        continue;
      }
      try {
        const created = await backend('POST', '/api/conversations', {
          name: item.name,
          assistant: {
            id: plan.assistantId,
            conversation_overrides: { model: item.model || undefined, thought_level: item.effort || undefined },
          },
          extra: {
            workspace: project.workspace,
            custom_workspace: true,
            workbarn_import: 'codex:' + item.thread,
          },
        });
        const conversationId = String(created.id || '');
        if (!CONVERSATION_ID.test(conversationId)) throw new Error('The backend returned no conversation id.');
        writeMessages(sqlite, database, conversationId, item);
        if (item.handoff.trim()) atomicWrite(handoffFile(store, conversationId), item.handoff);
        result.conversations[item.thread] = conversationId;
        createdHere.push(conversationId);
      } catch (error) {
        result.errors.push(`${item.thread}: ${(error as Error)?.message || String(error)}`);
      }
      save();
    }
    if (project.archive) {
      for (const conversationId of createdHere) {
        if (result.archived.includes(conversationId)) continue;
        try {
          await backend('POST', `/api/sidebar/conversation/${encodeURIComponent(conversationId)}/archive`, {});
          result.archived.push(conversationId);
        } catch (error) {
          result.errors.push(`archive ${conversationId}: ${(error as Error)?.message || String(error)}`);
        }
        save();
      }
    }
  }
  result.finishedAt = new Date().toISOString();
  save();
  fs.renameSync(planFile, safePath(directory, `plan.done-${Date.now()}.json`));
  store.audit({
    action: 'codex-import',
    conversations: Object.keys(result.conversations).length,
    memories: result.memories.length,
    errors: result.errors.length,
  });
  return result;
}

/** Calls the conversation backend once it is up (the plan is applied shortly after start-up). */
export function backendCaller(): Backend {
  return async (method, relative, body) => {
    const port = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
    if (!port) throw new Error('The conversation backend is not ready.');
    const url = `http://127.0.0.1:${port}${relative}`;
    const signal = AbortSignal.timeout(30000);
    const response =
      method === 'GET'
        ? await fetch(url, { signal })
        : await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body ?? {}),
            signal,
          });
    if (!response.ok) throw new Error(`The conversation backend refused ${relative} (${response.status}).`);
    const text = await response.text();
    if (!text) return {};
    const value = object(JSON.parse(text));
    return object(value.data ?? value);
  };
}
