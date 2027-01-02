import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { ARCHIVE_STATUS_SWEEP_MS, archiveSnapshot, leaseHolder } from '@/process/services/workbarn/memory/archive';

function fixture(): { store: MemoryStore; db: DatabaseSync; file: string; workspace: string } {
  const dir = path.join(process.cwd(), 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const root = fs.mkdtempSync(path.join(dir, 'archive-unit-'));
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
    'Task',
    'acp',
    'finished'
  );
  return { store: new MemoryStore(root), db, file, workspace };
}
describe('automatic durable conversation archive', () => {
  it('records an exchange without an agent calling a memory tool', async () => {
    const { store, db, file, workspace } = fixture();
    try {
      db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)').run(
        'm1',
        'chat',
        JSON.stringify({ content: 'Remember local code BLUE-42' }),
        'text',
        'right',
        'finish',
        0,
        1000
      );
      await archiveSnapshot(store, file);
      const project = await store.register(workspace);
      expect(store.context(project.id, 'code')).toContain('BLUE-42');
    } finally {
      db.close();
      store.close();
    }
  });
  it('writes nothing of a temporary chat to memory or to the records', async () => {
    const { store, db, file, workspace } = fixture();
    try {
      const temp = JSON.stringify({ workspace, backend: 'claude', workbarn_temp_part: true });
      db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?)').run('temp', temp, 'Free', 'acp', 'finished');
      const say = db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)');
      say.run('t1', 'temp', JSON.stringify({ content: 'PRIVATE-77 idea' }), 'text', 'right', 'finish', 0, 1000);
      say.run('m1', 'chat', JSON.stringify({ content: 'Remember BLUE-42' }), 'text', 'right', 'finish', 0, 1001);
      await archiveSnapshot(store, file);
      const project = await store.register(workspace);
      expect(
        store
          .view(project.id)
          .entries.map((entry) => entry.text)
          .join()
      ).not.toContain('PRIVATE-77');
      expect(store.context(project.id, 'BLUE')).toContain('BLUE-42');
      expect(fs.existsSync(path.join(store.dataRoot, 'records', project.id, 'temp.json'))).toBe(false);
      expect(fs.existsSync(path.join(store.dataRoot, 'records', project.id, 'chat.json'))).toBe(true);
    } finally {
      db.close();
      store.close();
    }
  });
  it('does not duplicate unchanged messages', async () => {
    const { store, db, file, workspace } = fixture();
    try {
      db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)').run(
        'm1',
        'chat',
        JSON.stringify({ content: 'done' }),
        'text',
        'left',
        'finish',
        0,
        1000
      );
      await archiveSnapshot(store, file);
      await archiveSnapshot(store, file);
      const project = await store.register(workspace);
      expect(store.view(project.id).entries).toHaveLength(1);
    } finally {
      db.close();
      store.close();
    }
  });
  it('archives a completed long-running message even after newer chats advanced the cursor', async () => {
    const { store, db, file, workspace } = fixture();
    try {
      db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)').run(
        'slow',
        'chat',
        JSON.stringify({ content: 'partial' }),
        'text',
        'left',
        'pending',
        0,
        1000
      );
      await archiveSnapshot(store, file);
      db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)').run(
        'new',
        'chat',
        JSON.stringify({ content: 'new message' }),
        'text',
        'right',
        'finish',
        0,
        900000
      );
      await archiveSnapshot(store, file);
      db.prepare('UPDATE messages SET content=?,status=? WHERE id=?').run(
        JSON.stringify({ content: 'COMPLETE_LONG_REPLY' }),
        'finish',
        'slow'
      );
      await archiveSnapshot(store, file);
      const project = await store.register(workspace);
      expect(store.context(project.id, 'COMPLETE_LONG_REPLY')).toContain('COMPLETE_LONG_REPLY');
    } finally {
      db.close();
      store.close();
    }
  });
  it('looks for unseen unfinished rows only once per sweep interval', async () => {
    const { store, db, file, workspace } = fixture();
    const now = vi.spyOn(Date, 'now');
    try {
      const insert = db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)');
      insert.run('first', 'chat', JSON.stringify({ content: 'first reply' }), 'text', 'left', 'finish', 0, 5000);
      now.mockReturnValue(1_000_000);
      await archiveSnapshot(store, file);
      // An unfinished row older than the cursor that no pass has seen: only the status sweep can find it.
      insert.run('late', 'chat', JSON.stringify({ content: 'LATE_UNFINISHED' }), 'text', 'left', 'work', 0, 10);
      now.mockReturnValue(1_000_000 + ARCHIVE_STATUS_SWEEP_MS - 1);
      await archiveSnapshot(store, file);
      const project = await store.register(workspace);
      const cursorFile = path.join(store.base, 'archive-cursor.json');
      expect(JSON.parse(fs.readFileSync(cursorFile, 'utf8')).pending).not.toContain('late');
      now.mockReturnValue(1_000_000 + ARCHIVE_STATUS_SWEEP_MS);
      await archiveSnapshot(store, file);
      expect(JSON.parse(fs.readFileSync(cursorFile, 'utf8')).pending).toContain('late');
      db.prepare('UPDATE messages SET content=?,status=? WHERE id=?').run(
        JSON.stringify({ content: 'LATE_FINISHED_REPLY' }),
        'finish',
        'late'
      );
      await archiveSnapshot(store, file);
      expect(store.context(project.id, 'LATE_FINISHED_REPLY')).toContain('LATE_FINISHED_REPLY');
    } finally {
      now.mockRestore();
      db.close();
      store.close();
    }
  });
  it('does not modify the Core database', async () => {
    const { store, db, file } = fixture();
    try {
      const before = db.prepare('SELECT count(*) AS count FROM messages').get();
      await archiveSnapshot(store, file);
      expect(db.prepare('SELECT count(*) AS count FROM messages').get()).toEqual(before);
    } finally {
      db.close();
      store.close();
    }
  });
  it('fails without replacing corrupt application storage', async () => {
    const { store, db, file } = fixture();
    try {
      fs.writeFileSync(path.join(store.base, 'registry.json'), '{broken');
      db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)').run(
        'm',
        'chat',
        '{}',
        'text',
        'right',
        'finish',
        0,
        1
      );
      await expect(archiveSnapshot(store, file)).rejects.toThrow();
      expect(fs.readFileSync(path.join(store.base, 'registry.json'), 'utf8')).toBe('{broken');
    } finally {
      db.close();
      store.close();
    }
  });
});

describe('archive worker lease', () => {
  const now = Date.parse('2026-11-14T18:00:00.000Z');
  const fresh = '2026-11-14T17:59:50.000Z';
  const current = 'D:\Projects\releases\new\resources\workbarn\knowledge-worker.cjs';
  const earlier = 'D:\Projects\releases\old\resources\workbarn\knowledge-worker.cjs';
  const alive = (): boolean => true;

  it('keeps a running worker of the same release and replaces one of another release', () => {
    expect(leaseHolder({ pid: 7, worker: current, heartbeatAt: fresh }, current, alive, now)).toBe('same');
    expect(leaseHolder({ pid: 7, worker: current.toUpperCase(), heartbeatAt: fresh }, current, alive, now)).toBe(
      'same'
    );
    expect(leaseHolder({ pid: 7, worker: earlier, heartbeatAt: fresh }, current, alive, now)).toBe('other');
    // Leases written before workers named their file belong to an earlier release.
    expect(leaseHolder({ pid: 7, heartbeatAt: fresh }, current, alive, now)).toBe('other');
  });

  it('treats a missing, dead or silent worker as nobody holding the lease', () => {
    expect(leaseHolder({}, current, alive, now)).toBe('none');
    expect(leaseHolder({ pid: 7, worker: current, heartbeatAt: fresh }, current, () => false, now)).toBe('none');
    expect(leaseHolder({ pid: 7, worker: current, heartbeatAt: '2026-11-14T17:58:00.000Z' }, current, alive, now)).toBe(
      'none'
    );
    expect(leaseHolder({ pid: 7, worker: current, startedAt: fresh }, current, alive, now)).toBe('same');
  });
});
