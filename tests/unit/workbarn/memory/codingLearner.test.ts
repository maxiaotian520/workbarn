import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { CHECK_INTERVAL_MS, CodingLearner, IDLE_MS, episode } from '@/process/services/workbarn/memory/coding/learner';
import { currentLessons } from '@/process/services/workbarn/memory/coding/skill';

const NOW = Date.parse('2026-11-07T20:00:00Z');
const lesson = {
  replaces: '',
  title: '先找状态来源再改',
  scenario: '界面状态显示不对',
  userSaid: '按钮还是灰的',
  understanding: '状态只看了主回复',
  approach: '查到状态来源后把子任务也算进去',
  why: '改在了真正决定状态的地方',
  evidence: '用户说"好了，满意"',
};

type Fixture = { store: MemoryStore; db: DatabaseSync; file: string; code: string; plain: string; root: string };
const fixtures: Fixture[] = [];

async function fixture(): Promise<Fixture> {
  const base = path.join(process.cwd(), 'reports');
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'coding-learner-'));
  const code = path.join(root, 'code-project');
  const plain = path.join(root, 'plain-project');
  fs.mkdirSync(code);
  fs.mkdirSync(plain);
  const file = path.join(root, 'desktop', 'workbarn', 'workbarn-backend.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE conversations(id TEXT,extra TEXT,name TEXT,type TEXT,status TEXT); CREATE TABLE messages(id TEXT,conversation_id TEXT,content TEXT,type TEXT,position TEXT,status TEXT,hidden INTEGER,created_at INTEGER);'
  );
  const store = new MemoryStore(root);
  await store.register(code, { code: true });
  await store.register(plain);
  const result = { store, db, file, code, plain, root };
  fixtures.push(result);
  return result;
}

function conversation(db: DatabaseSync, id: string, workspace: string, status = 'finished'): void {
  db.prepare('INSERT INTO conversations VALUES(?,?,?,?,?)').run(id, JSON.stringify({ workspace }), id, 'acp', status);
}
function message(db: DatabaseSync, conversationId: string, position: 'left' | 'right', text: string, at: number): void {
  db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?)').run(
    `${conversationId}-${at}`,
    conversationId,
    JSON.stringify({ content: text }),
    'text',
    position,
    'finish',
    0,
    at
  );
}

afterEach(() => {
  for (const item of fixtures.splice(0)) {
    item.db.close();
    item.store.close();
    fs.rmSync(item.root, { recursive: true, force: true });
  }
});

describe('Code mode experience reviewer', () => {
  it('reviews a quiet Code-project conversation once and writes the lesson into the coding skill', async () => {
    const { store, db, file, code, plain } = await fixture();
    conversation(db, 'code-chat', code);
    conversation(db, 'plain-chat', plain);
    const at = NOW - IDLE_MS - 1000;
    message(db, 'code-chat', 'right', '按钮还是灰的', at - 3000);
    message(db, 'code-chat', 'left', '我把子任务也算进运行状态了', at - 2000);
    message(db, 'code-chat', 'right', '好了，满意', at);
    message(db, 'plain-chat', 'right', 'not a code project', at);
    const judge = vi.fn(async (_prompt: string) => ({ summary: 'fixed', lessons: [lesson] }));
    const learner = new CodingLearner(store, file, judge);

    expect(await learner.runOnce(NOW)).toBe(1);
    expect(judge).toHaveBeenCalledTimes(1);
    expect(judge.mock.calls[0][0]).toContain('好了，满意');
    expect(judge.mock.calls[0][0]).not.toContain('not a code project');
    expect(currentLessons(store.base, file).map((row) => row.title)).toEqual([lesson.title]);

    // Nothing new: no second review, even after the check interval.
    expect(await learner.runOnce(NOW + CHECK_INTERVAL_MS)).toBe(0);
    expect(judge).toHaveBeenCalledTimes(1);

    // New work later: only the new stretch is reviewed, with a little earlier context.
    message(db, 'code-chat', 'right', '再加一个导出按钮', NOW + 1000);
    message(db, 'code-chat', 'left', '加好了', NOW + 2000);
    const later = NOW + 2000 + IDLE_MS + 1000;
    judge.mockResolvedValueOnce({ summary: 'none', lessons: [] });
    expect(await learner.runOnce(later)).toBe(0);
    expect(judge).toHaveBeenCalledTimes(2);
    expect(judge.mock.calls[1][0]).toContain('[之前 用户');
    expect(judge.mock.calls[1][0]).toContain('再加一个导出按钮');
  });

  it('waits for the conversation to go quiet and to stop running, and checks at most once a minute', async () => {
    const { store, db, file, code } = await fixture();
    conversation(db, 'busy', code, 'running');
    conversation(db, 'fresh', code);
    message(db, 'busy', 'right', 'still working', NOW - IDLE_MS - 1000);
    message(db, 'fresh', 'right', 'just said this', NOW - 1000);
    const judge = vi.fn(async () => ({ lessons: [lesson] }));
    const learner = new CodingLearner(store, file, judge);
    expect(await learner.runOnce(NOW)).toBe(0);
    db.prepare("UPDATE conversations SET status='finished' WHERE id='busy'").run();
    // Within the check interval nothing is looked at.
    expect(await learner.runOnce(NOW + 1000)).toBe(0);
    expect(judge).not.toHaveBeenCalled();
    expect(await learner.runOnce(NOW + CHECK_INTERVAL_MS)).toBe(1);
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it('retries a failed review and skips the stretch after repeated failures', async () => {
    const { store, db, file, code } = await fixture();
    conversation(db, 'chat', code);
    message(db, 'chat', 'right', '修一下', NOW - IDLE_MS - 1000);
    const judge = vi.fn(async () => {
      throw new Error('reviewer offline');
    });
    const learner = new CodingLearner(store, file, judge);
    for (let attempt = 0; attempt < 4; attempt++) await learner.runOnce(NOW + attempt * CHECK_INTERVAL_MS);
    expect(judge).toHaveBeenCalledTimes(3);
    expect(currentLessons(store.base, file)).toEqual([]);
  });

  it('builds episodes from visible text messages only', () => {
    const row = (position: string, content: unknown, at: number, extra: Record<string, unknown> = {}) => ({
      type: 'text',
      position,
      hidden: 0,
      content: JSON.stringify(content),
      created_at: at,
      ...extra,
    });
    const messages = episode(
      [
        row('right', { content: 'old' }, 1),
        row('left', { content: 'tool' }, 2, { type: 'tool_call' }),
        row('left', { content: 'hidden' }, 3, { hidden: 1 }),
        row('right', { content: 'new' }, 4),
      ],
      2
    );
    expect(messages.map((item) => [item.role, item.text, item.earlier])).toEqual([
      ['user', 'old', true],
      ['user', 'new', false],
    ]);
    expect(episode([row('right', { content: 'old' }, 1)], 5)).toEqual([]);
  });
});
