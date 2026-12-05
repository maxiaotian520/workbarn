import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import {
  codexImportDirectory,
  runCodexImport,
  takeHandoff,
  type CodexImportPlan,
} from '@/process/services/workbarn/workspace/codexImport';

type Call = { method: string; relative: string; body?: unknown };

function fixture(): { store: MemoryStore; file: string; life: string; quant: string; root: string } {
  const dir = path.join(process.cwd(), 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const root = fs.mkdtempSync(path.join(dir, 'codex-import-unit-'));
  const life = path.join(root, 'Life');
  const quant = path.join(root, 'Quant');
  fs.mkdirSync(life);
  fs.mkdirSync(quant);
  const file = path.join(root, 'core.db');
  const db = new DatabaseSync(file);
  db.exec(
    'CREATE TABLE conversations(id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER, status TEXT);' +
      'CREATE TABLE messages(id TEXT PRIMARY KEY, conversation_id TEXT, msg_id TEXT, type TEXT, content TEXT, position TEXT, status TEXT, hidden INTEGER, created_at INTEGER);'
  );
  db.close();
  return { store: new MemoryStore(root), file, life, quant, root };
}

/** A conversation backend that creates rows in the fixture database, like the real one does. */
function backend(file: string, calls: Call[], fail?: string, prefix = 'conv') {
  let next = 0;
  return async (method: string, relative: string, body?: unknown): Promise<Record<string, unknown>> => {
    calls.push({ method, relative, body });
    if (relative === '/api/conversations') {
      const name = (body as { name: string }).name;
      if (name === fail) throw new Error('backend down');
      const id = prefix + ++next;
      const db = new DatabaseSync(file);
      db.prepare("INSERT INTO conversations VALUES(?, 1, 1, 'pending')").run(id);
      db.close();
      return { id };
    }
    return {};
  };
}

const plan = (life: string, quant: string): CodexImportPlan => ({
  version: 1,
  assistantId: 'bare:codex',
  projects: [
    {
      workspace: life,
      archive: false,
      memories: [{ key: 'codex_mem_1', title: 'Codex memory', text: 'Prefers desktops over laptops.' }],
      conversations: [
        {
          thread: 't-life',
          name: 'Buy a computer',
          model: 'gpt-x',
          effort: 'high',
          createdAt: 1000,
          messages: [
            { role: 'user', text: 'Find a home AI computer', at: 1000 },
            { role: 'assistant', text: 'Here are four options', at: 2000 },
          ],
          handoff: 'Earlier conversation: User asked for a home AI computer.',
        },
      ],
    },
    {
      workspace: quant,
      archive: true,
      memories: [],
      conversations: [
        {
          thread: 't-quant',
          name: 'Backtest',
          createdAt: 500,
          messages: [{ role: 'user', text: 'Run it', at: 500 }],
          handoff: '',
        },
      ],
    },
  ],
});

describe('Codex project import', () => {
  it('creates each conversation for the Codex agent with its earlier messages, memories and archive state', async () => {
    const { store, file, life, quant } = fixture();
    const calls: Call[] = [];
    try {
      fs.mkdirSync(codexImportDirectory(store), { recursive: true });
      fs.writeFileSync(path.join(codexImportDirectory(store), 'plan.json'), JSON.stringify(plan(life, quant)));
      const result = await runCodexImport(store, file, backend(file, calls));

      expect(result?.conversations).toEqual({ 't-life': 'conv1', 't-quant': 'conv2' });
      expect(result?.errors).toEqual([]);
      const create = calls.find((call) => call.relative === '/api/conversations')?.body as Record<string, unknown>;
      expect(create.assistant).toEqual({
        id: 'bare:codex',
        conversation_overrides: { model: 'gpt-x', thought_level: 'high' },
      });
      expect(create.extra).toMatchObject({
        workspace: life,
        custom_workspace: true,
        workbarn_import: 'codex:t-life',
      });

      const db = new DatabaseSync(file, { readOnly: true });
      const rows = db
        .prepare("SELECT position, content, created_at FROM messages WHERE conversation_id='conv1' ORDER BY created_at")
        .all() as Array<{ position: string; content: string; created_at: number }>;
      expect(rows.map((row) => [row.position, JSON.parse(row.content).content, row.created_at])).toEqual([
        ['right', 'Find a home AI computer', 1000],
        ['left', 'Here are four options', 2000],
      ]);
      expect(db.prepare("SELECT created_at, updated_at, status FROM conversations WHERE id='conv1'").get()).toEqual({
        created_at: 1000,
        updated_at: 2000,
        status: 'finished',
      });
      db.close();

      // Only the archived project's conversation goes to the archive, and that project is not in the sidebar.
      expect(calls.filter((call) => call.relative.endsWith('/archive')).map((call) => call.relative)).toEqual([
        '/api/sidebar/conversation/conv2/archive',
      ]);
      expect(store.find(quant)?.sidebar).toBe(false);
      expect(store.find(life)?.sidebar).toBe(true);
      expect(store.context(store.find(life)!.id, 'desktops')).toContain('Prefers desktops over laptops.');

      // The plan is used once; the hand-off note rides with the first message only.
      expect(fs.existsSync(path.join(codexImportDirectory(store), 'plan.json'))).toBe(false);
      expect(takeHandoff(store, 'conv1')).toContain('home AI computer');
      expect(takeHandoff(store, 'conv1')).toBe('');
      expect(takeHandoff(store, 'conv2')).toBe('');
      expect(takeHandoff(store, '../escape')).toBe('');
    } finally {
      store.close();
    }
  });

  it('continues an interrupted import without creating anything twice', async () => {
    const { store, file, life, quant } = fixture();
    const calls: Call[] = [];
    try {
      fs.mkdirSync(codexImportDirectory(store), { recursive: true });
      const planFile = path.join(codexImportDirectory(store), 'plan.json');
      fs.writeFileSync(planFile, JSON.stringify(plan(life, quant)));
      const first = await runCodexImport(store, file, backend(file, calls, 'Backtest'));
      expect(first?.conversations).toEqual({ 't-life': 'conv1' });
      expect(first?.errors[0]).toContain('t-quant');

      // Re-run the same plan: only the failed conversation is created now.
      fs.writeFileSync(planFile, JSON.stringify(plan(life, quant)));
      calls.length = 0;
      const second = await runCodexImport(store, file, backend(file, calls, undefined, 'again'));
      expect(calls.filter((call) => call.relative === '/api/conversations')).toHaveLength(1);
      expect(Object.keys(second?.conversations ?? {}).toSorted()).toEqual(['t-life', 't-quant']);
    } finally {
      store.close();
    }
  });

  it('does nothing when no plan is waiting', async () => {
    const { store, file } = fixture();
    try {
      expect(await runCodexImport(store, file, backend(file, []))).toBeUndefined();
    } finally {
      store.close();
    }
  });
});
