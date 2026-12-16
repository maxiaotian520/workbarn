import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { ARCHIVE_YIELD_EVERY, archiveSnapshot } from '@/process/services/workbarn/memory/archive';
import { KnowledgeService } from '@/process/services/workbarn/memory/KnowledgeService';

/**
 * The archive runs in the app's main process. Switching chats used to run it synchronously for every request and
 * rewrite a conversation's whole record file once per changed message; with a backlog or a multi-megabyte record
 * that froze the window (white, unresponsive) for tens of seconds.
 */
function fixture(): { root: string; store: MemoryStore; db: DatabaseSync; file: string } {
  const dir = path.join(process.cwd(), 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const root = fs.mkdtempSync(path.join(dir, 'archive-responsive-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const file = path.join(root, 'core.db');
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE conversations(id TEXT,extra TEXT,name TEXT,type TEXT,status TEXT); CREATE TABLE messages(id TEXT,conversation_id TEXT,content TEXT,type TEXT,position TEXT,status TEXT,hidden INTEGER,created_at INTEGER);'
  );
  db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?)').run(
    'chat',
    JSON.stringify({ workspace, backend: 'claude' }),
    'Long task',
    'acp',
    'finished'
  );
  return { root, store: new MemoryStore(root), db, file };
}

const created: string[] = [];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('archive keeps the window responsive', () => {
  it('writes a conversation record once per pass, however many of its messages changed', async () => {
    const { root, store, db, file } = fixture();
    created.push(root);
    try {
      const insert = db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)');
      for (let i = 0; i < 60; i++)
        insert.run(
          `m${i}`,
          'chat',
          JSON.stringify({ content: `step ${i}` }),
          'tool_call',
          'left',
          'finish',
          0,
          1000 + i
        );
      const renames = vi.spyOn(fs, 'renameSync');
      const count = await archiveSnapshot(store, file);
      expect(count).toBe(60);
      const recordWrites = renames.mock.calls.filter(([, target]) => String(target).endsWith(`${path.sep}chat.json`));
      expect(recordWrites).toHaveLength(1);
      const record = JSON.parse(fs.readFileSync(String(recordWrites[0][1]), 'utf8')) as { messages: unknown[] };
      expect(record.messages).toHaveLength(60);
    } finally {
      db.close();
      store.close();
    }
  });

  it('gives the event loop a turn while working through a backlog', async () => {
    const { root, store, db, file } = fixture();
    created.push(root);
    try {
      const insert = db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)');
      for (let i = 0; i < 100; i++)
        insert.run(
          `m${i}`,
          'chat',
          JSON.stringify({ content: `step ${i}` }),
          'tool_call',
          'left',
          'finish',
          0,
          1000 + i
        );
      const breaks = vi.spyOn(globalThis, 'setImmediate');
      await archiveSnapshot(store, file);
      expect(breaks.mock.calls.length).toBeGreaterThanOrEqual(Math.floor(100 / ARCHIVE_YIELD_EVERY));
    } finally {
      db.close();
      store.close();
    }
  });
});

describe('archive scheduling', () => {
  const service = () => {
    const dir = path.join(process.cwd(), 'reports');
    fs.mkdirSync(dir, { recursive: true });
    const root = fs.mkdtempSync(path.join(dir, 'archive-schedule-'));
    created.push(root);
    const knowledge = new KnowledgeService(root, path.join(root, 'desktop'));
    knowledge.captureDelayMs = 20;
    return knowledge;
  };

  it('runs one archive pass for a burst of write requests, after they stop, not inside them', async () => {
    const knowledge = service();
    const capture = vi.spyOn(knowledge, 'capture').mockResolvedValue(0);
    for (let i = 0; i < 5; i++) knowledge.observe('POST', '/api/conversations/x/active-lease', {}, {});
    expect(capture).not.toHaveBeenCalled();
    await wait(80);
    expect(capture).toHaveBeenCalledTimes(1);
    knowledge.observe('GET', '/api/conversations/x', {}, {});
    await wait(60);
    expect(capture).toHaveBeenCalledTimes(1);
    knowledge.store.close();
  });

  it('leaves archiving to a live background worker instead of running it in the window process', async () => {
    const knowledge = service();
    const capture = vi.spyOn(knowledge, 'capture').mockResolvedValue(0);
    const lease = path.join(knowledge.store.base, 'archive-worker.json');
    fs.writeFileSync(
      lease,
      JSON.stringify({ pid: process.pid, worker: 'other-release-worker.cjs', heartbeatAt: new Date().toISOString() })
    );
    knowledge.observe('POST', '/api/conversations/x/messages', {}, {});
    await wait(80);
    expect(capture).not.toHaveBeenCalled();
    // The worker went quiet (no heartbeat for over a minute): the window process archives again.
    fs.writeFileSync(
      lease,
      JSON.stringify({ pid: process.pid, worker: 'w.cjs', heartbeatAt: new Date(Date.now() - 120_000).toISOString() })
    );
    knowledge.observe('POST', '/api/conversations/x/messages', {}, {});
    await wait(80);
    expect(capture).toHaveBeenCalledTimes(1);
    knowledge.store.close();
  });

  it('a request during a pass makes exactly one more pass afterwards', async () => {
    const knowledge = service();
    let finish: (value: number) => void = () => undefined;
    const capture = vi
      .spyOn(knowledge, 'capture')
      .mockImplementationOnce(() => new Promise<number>((resolve) => (finish = resolve)))
      .mockResolvedValue(0);
    knowledge.observe('POST', '/api/conversations/x/runtime/ensure', {}, {});
    await wait(50);
    expect(capture).toHaveBeenCalledTimes(1);
    knowledge.observe('POST', '/api/conversations/y/active-lease', {}, {});
    knowledge.observe('POST', '/api/conversations/y/runtime/ensure', {}, {});
    await wait(50);
    expect(capture).toHaveBeenCalledTimes(1);
    finish(0);
    await wait(80);
    expect(capture).toHaveBeenCalledTimes(2);
    knowledge.store.close();
  });
});
