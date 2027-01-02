import fs from 'node:fs';
import path from 'node:path';
import { cleanWorkbarnMessages } from '@/common/platformTypes';
import { isTempPart } from '@/common/chat/agentHandOff';
import type { MemoryStore } from './MemoryStore';
import { atomicWrite, hash, locked, object, readJson, redact, safePath } from './io';
import { textContent } from './context';

type SqliteDatabase = {
  prepare: (sql: string) => { all: (...values: (string | number)[]) => Record<string, unknown>[] };
  close: () => void;
};
type Cursor = { timestamp: number; pending: string[]; fingerprints: Record<string, string>; statusSweepAt?: number };
type ConversationRecord = {
  id: string;
  name: string;
  provider: string;
  updatedAt: string;
  messages: Record<string, unknown>[];
};

/** Rows archived between two breaks for the event loop: the app's window stays responsive during a long backlog. */
export const ARCHIVE_YIELD_EVERY = 25;
/**
 * How often a pass also looks for unfinished rows (`pending`/`work`) the cursor has never seen. The Core database has
 * no index on `status`, so that lookup reads every message (1.5 GB); every other pass only reads new rows and the
 * ids it already tracks, both indexed. Run on every pass, the full read saturated the disk and froze the window.
 */
export const ARCHIVE_STATUS_SWEEP_MS = 10 * 60_000;
/** Let timers, IPC and painting run before the archive continues (it runs in the app's main process). */
export const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** `knowledge/archive-worker.json`: which background worker archives conversations and extracts memory. */
export type WorkerLease = { pid?: number; nonce?: string; worker?: string; heartbeatAt?: string; startedAt?: string };
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
/**
 * Who holds the lease, seen from the worker file `worker`: nobody (no process, a dead one, or no heartbeat for a
 * minute), a worker running that same file, or a worker of another release. The worker is detached and outlives the
 * app, so after an install the one still running is the previous release's; it has to be replaced, not kept.
 */
export function leaseHolder(
  lease: WorkerLease,
  worker: string,
  alive: (pid: number) => boolean = processAlive,
  now = Date.now()
): 'none' | 'same' | 'other' {
  if (!lease.pid) return 'none';
  const seen = Date.parse(lease.heartbeatAt || lease.startedAt || '') || 0;
  if (now - seen > 60_000 || !alive(lease.pid)) return 'none';
  const file = (value: string): string => path.resolve(value).toLowerCase();
  return lease.worker && file(lease.worker) === file(worker) ? 'same' : 'other';
}

/** The dispatcher's memory scope of an Auto worker conversation (`extra.workbarn_auto_scope`), when known. */
function autoProject(store: MemoryStore, extra: Record<string, unknown>): { id: string } | undefined {
  const scope = extra.workbarn_auto_scope;
  if (typeof scope !== 'string' || !scope) return undefined;
  try {
    return store.project(scope);
  } catch {
    return undefined;
  }
}

/** Read the committed Core database; never migrate, update or take over its writer. */
export async function archiveSnapshot(store: MemoryStore, database: string): Promise<number> {
  if (!fs.existsSync(database)) return 0;
  return locked(safePath(store.base, 'archive.lock'), async () => {
    const sqlite = (await import('node:sqlite')) as unknown as {
      DatabaseSync: new (file: string, options: { readOnly: boolean; timeout: number }) => SqliteDatabase;
    };
    const connection = new sqlite.DatabaseSync(database, { readOnly: true, timeout: 2000 });
    const cursorFile = safePath(store.base, 'archive-cursor.json');
    const cursor = readJson<Cursor>(cursorFile, { timestamp: 0, pending: [], fingerprints: {} });
    let count = 0;
    // Each conversation's record file is read once and written once per pass, however many of its messages
    // changed: rewriting a multi-megabyte record for every message froze the window for tens of seconds.
    const records = new Map<string, ConversationRecord>();
    try {
      const pending = cursor.pending.slice(0, 1000);
      const sweep = Date.now() - (cursor.statusSweepAt ?? 0) >= ARCHIVE_STATUS_SWEEP_MS;
      // Each branch is its own indexed lookup (an OR across columns would read the whole table).
      const wanted = [
        'SELECT rowid FROM messages WHERE created_at>=?',
        ...(pending.length
          ? ['SELECT rowid FROM messages WHERE id IN (' + pending.map(() => '?').join(',') + ')']
          : []),
        ...(sweep ? ["SELECT rowid FROM messages WHERE status IN ('pending','work')"] : []),
      ].join(' UNION ');
      const rows = connection
        .prepare(
          `SELECT m.*, c.name AS conversation_name, c.extra AS conversation_extra, c.type AS conversation_provider, c.status AS conversation_status FROM messages m JOIN conversations c ON c.id=m.conversation_id WHERE m.rowid IN (${wanted}) ORDER BY m.created_at ASC LIMIT 2000`
        )
        .all(Math.max(0, cursor.timestamp - 1000), ...pending);
      if (sweep) cursor.statusSweepAt = Date.now();
      const pendingSet = new Set(pending);
      let seen = 0;
      for (const row of rows) {
        if (++seen % ARCHIVE_YIELD_EVERY === 0) await yieldToEventLoop();
        const id = String(row.id);
        const conversationId = String(row.conversation_id);
        cursor.timestamp = Math.max(cursor.timestamp, Number(row.created_at || 0));
        const extra = object(JSON.parse(String(row.conversation_extra || '{}')));
        // 「临时聊天」 is not written to memory; the conversation itself stays where it is.
        if (isTempPart({ extra })) {
          pendingSet.delete(id);
          continue;
        }
        const workspace = typeof extra.workspace === 'string' ? extra.workspace : '';
        if (!workspace || !fs.existsSync(workspace)) continue;
        // Auto workers run in a worktree or output folder: they are filed under the dispatcher's scope instead.
        const project = autoProject(store, extra) ?? (await store.register(workspace));
        const isPending =
          row.status === 'pending' ||
          row.status === 'work' ||
          (row.position === 'left' && row.conversation_status === 'running' && row.status !== 'finish');
        if (isPending) pendingSet.add(id);
        else pendingSet.delete(id);
        const fingerprint = hash(JSON.stringify([row.content, row.status, row.hidden]));
        if (cursor.fingerprints[id] === fingerprint) continue;
        const directory = safePath(store.dataRoot, 'records', project.id);
        fs.mkdirSync(directory, { recursive: true });
        const file = safePath(directory, conversationId + '.json');
        const record =
          records.get(file) ??
          readJson<ConversationRecord>(file, {
            id: conversationId,
            name: String(row.conversation_name || conversationId),
            provider: String(extra.backend || row.conversation_provider || ''),
            updatedAt: '',
            messages: [],
          });
        records.set(file, record);
        let content: unknown;
        try {
          content = JSON.parse(String(row.content));
        } catch {
          content = row.content;
        }
        const message = redact({
          id,
          type: row.type,
          position: row.position,
          status: row.status,
          hidden: row.hidden,
          createdAt: row.created_at,
          content: cleanWorkbarnMessages(content),
        }) as Record<string, unknown>;
        const previous = record.messages.findIndex((item) => item.id === id);
        if (previous >= 0) record.messages[previous] = message;
        else record.messages.push(message);
        record.updatedAt = new Date().toISOString();
        record.name = String(row.conversation_name || conversationId);
        if (!isPending && row.type === 'text' && !row.hidden) {
          const text = textContent(message.content);
          if (text.trim())
            await store.remember(project.id, {
              title: text.split('\n')[0].slice(0, 100),
              text,
              kind: row.position === 'right' ? 'request' : 'result',
              conversationId,
              messageId: id,
              provider: record.provider,
              key: 'message_' + hash(conversationId + ':' + id).slice(0, 32),
            });
        }
        cursor.fingerprints[id] = fingerprint;
        count++;
      }
      for (const [file, record] of records) {
        atomicWrite(file, record);
        await yieldToEventLoop();
      }
      cursor.pending = [...pendingSet];
      const keys = Object.keys(cursor.fingerprints);
      if (keys.length > 15000) for (const key of keys.slice(0, keys.length - 15000)) delete cursor.fingerprints[key];
      atomicWrite(cursorFile, cursor);
      return count;
    } finally {
      connection.close();
    }
  });
}
