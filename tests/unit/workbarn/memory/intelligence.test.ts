import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { MemoryIntelligence } from '@/process/services/workbarn/memory/intelligence';
import { validateFacts } from '@/process/services/workbarn/memory/intelligence/extraction';
import type { MemoryFact, ProjectMemoryEntry } from '@/common/platformTypes';

const stores: MemoryStore[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));
async function fixture(): Promise<{ store: MemoryStore; engine: MemoryIntelligence; scope: string; other: string }> {
  const reports = path.join(process.cwd(), 'reports');
  fs.mkdirSync(reports, { recursive: true });
  const root = fs.mkdtempSync(path.join(reports, 'memory-v2-'));
  fs.mkdirSync(path.join(root, 'a'));
  fs.mkdirSync(path.join(root, 'b'));
  const store = new MemoryStore(root);
  stores.push(store);
  return {
    store,
    engine: new MemoryIntelligence(store),
    scope: (await store.register(path.join(root, 'a'))).id,
    other: (await store.register(path.join(root, 'b'))).id,
  };
}
function fact(source: ProjectMemoryEntry, text = 'Use pnpm for this project', supersedes: string[] = []): MemoryFact {
  return {
    title: 'Package manager',
    text,
    category: 'decision',
    key: 'project.packageManager',
    sourceIds: [source.id],
    supersedes,
  };
}
async function source(store: MemoryStore, scope: string, text = 'This project uses pnpm'): Promise<ProjectMemoryEntry> {
  return store.remember(scope, { title: 'User decision', text, kind: 'request', conversationId: 'chat-1' });
}
const vector = (index: number): number[] => Array.from({ length: 384 }, (_, i) => (i === index ? 1 : 0));

describe('portable hybrid memory and knowledge lifecycle', () => {
  it('adds derived indexes without rewriting any existing memory payload', async () => {
    const { store, scope } = await fixture();
    const entry = await source(store, scope);
    const before = String(
      store.database.prepare('SELECT payload FROM entries WHERE scope=? AND id=?').get(scope, entry.id)?.payload
    );
    store.index.sync(1000);
    expect(
      String(store.database.prepare('SELECT payload FROM entries WHERE scope=? AND id=?').get(scope, entry.id)?.payload)
    ).toBe(before);
    expect(store.search(scope, 'pnpm')[0].id).toBe(entry.id);
  });
  it('can recall a paraphrase by vector even when no keyword overlaps', async () => {
    const { store, scope } = await fixture();
    const entry = await source(store, scope, 'Keep the application source unchanged');
    store.index.saveVector(scope, entry, vector(0));
    store.index.cacheQuery(scope, '保留程序原样', vector(0));
    expect(store.search(scope, '保留程序原样').map((e) => e.id)).toContain(entry.id);
    expect(store.search(scope, '完全无关词语')).toHaveLength(0);
  });
  it('never recalls a matching vector from another project', async () => {
    const { store, scope, other } = await fixture();
    const entry = await source(store, scope, 'PRIVATE_PROJECT_VECTOR');
    store.index.saveVector(scope, entry, vector(0));
    store.index.cacheQuery(other, '保留程序原样', vector(0));
    expect(store.search(other, '保留程序原样')).toHaveLength(0);
    expect(() => store.details(other, entry.id)).toThrow('not found');
  });
  it('keeps immediate cross-chat continuity while semantic indexing is unavailable', async () => {
    const { store, scope, other } = await fixture();
    await source(store, scope, '{"project_code":"CONTINUITY-4937","instruction":"remember for the next chat"}');
    expect(store.context(scope, '这个项目的代号是什么')).toContain('CONTINUITY-4937');
    expect(store.context(other, '这个项目的代号是什么')).not.toContain('CONTINUITY-4937');
  });
  it('rejects embeddings with an unexpected dimension or nonfinite values', async () => {
    const { store, scope } = await fixture();
    expect(() => store.index.cacheQuery(scope, 'query', [1, 2])).toThrow('Invalid');
    expect(() =>
      store.index.cacheQuery(
        scope,
        'query',
        vector(0).map(() => NaN)
      )
    ).toThrow('Invalid');
  });
  it('finds an exact fact near the end of a long retained memory', async () => {
    const { store, scope } = await fixture();
    const text = Array.from({ length: 1200 }, (_, i) => 'word' + i).join(' ') + ' UNIQUE_TAIL_MARKER';
    const entry = await source(store, scope, text);
    expect(store.search(scope, 'UNIQUE_TAIL_MARKER').some((item) => item.id === entry.id)).toBe(true);
  });
  it('retains case-insensitive exact lookup of camel-case code identifiers', async () => {
    const { store, scope } = await fixture();
    const entry = await source(store, scope, 'Use MemoryStore for project persistence.');
    expect(store.search(scope, 'memorystore').some((item) => item.id === entry.id)).toBe(true);
  });
  it('does not use a stale vector after its source text changes', async () => {
    const { store, scope } = await fixture();
    const entry = await source(store, scope, 'original content');
    store.index.saveVector(scope, entry, vector(0));
    store.index.cacheQuery(scope, '完全不同', vector(0));
    await store.edit(scope, entry.id, entry.revision, { text: 'replacement content' }, true);
    expect(store.search(scope, '完全不同')).toHaveLength(0);
  });
  it('extracts knowledge automatically and retains the original as historical evidence', async () => {
    const { store, engine, scope } = await fixture();
    const original = await source(store, scope);
    await engine.runOnce(scope, async (sources) => ({ facts: [fact(sources[0])] }));
    const knowledge = store.view(scope).entries.find((e) => e.extracted)!;
    expect(store.context(scope, 'package manager')).toContain('Use pnpm');
    expect(store.details(scope, knowledge.id).sources[0]).toMatchObject({
      id: original.id,
      status: 'archived',
      text: original.text,
    });
    expect(store.view(scope).entries).toHaveLength(2);
  });
  it('uses a newer explicit correction to supersede the previous extracted fact', async () => {
    const { store, engine, scope } = await fixture();
    await source(store, scope);
    await engine.runOnce(scope, async (sources) => ({ facts: [fact(sources[0])] }));
    const old = store.view(scope).entries.find((e) => e.extracted)!;
    await source(store, scope, '更正：项目包管理器改为 bun。');
    await engine.runOnce(scope, async (sources) => ({
      facts: [fact(sources[0], 'Use bun for this project', [old.id])],
    }));
    expect(store.details(scope, old.id).entry.status).toBe('superseded');
    expect(store.search(scope, 'package manager').map((e) => e.text)).toEqual(['Use bun for this project']);
  });
  it('keeps an assistant report on a user decision out of current context until the user resolves it', async () => {
    const { store, engine, scope } = await fixture();
    await source(store, scope);
    await engine.runOnce(scope, async (sources) => ({ facts: [fact(sources[0])] }));
    await store.remember(scope, { title: 'Report', text: 'Switched the project to bun', kind: 'result' });
    await engine.runOnce(scope, async (sources) => ({ facts: [fact(sources[0], 'Use bun for this project')] }));
    const disputed = store.view(scope).entries.find((e) => e.status === 'disputed')!;
    expect(store.context(scope, 'package manager')).not.toContain('Use bun');
    await store.edit(scope, disputed.id, disputed.revision, { status: 'active' }, true);
    expect(store.context(scope, 'package manager')).toContain('Use bun');
    expect(store.search(scope, 'package manager').some((e) => e.text.includes('pnpm'))).toBe(false);
  });
  it('protects manually edited knowledge against automatic replacement', async () => {
    const { store, engine, scope } = await fixture();
    await source(store, scope);
    await engine.runOnce(scope, async (sources) => ({ facts: [fact(sources[0])] }));
    const old = store.view(scope).entries.find((e) => e.extracted)!;
    await store.edit(scope, old.id, old.revision, { text: 'Human: always use pnpm', pinned: true }, true);
    await source(store, scope, '更正：改成 bun');
    await engine.runOnce(scope, async (sources) => ({ facts: [fact(sources[0], 'Use bun', [old.id])] }));
    expect(store.details(scope, old.id).entry.text).toBe('Human: always use pnpm');
    expect(store.details(scope, old.id).entry.status).toBe('active');
    // The claim is kept for the user to decide; it replaces nothing and is not given to agents.
    expect(store.view(scope).entries.find((e) => e.text === 'Use bun')).toMatchObject({
      status: 'disputed',
      supersedes: [],
    });
    expect(store.context(scope, 'package manager')).not.toContain('Use bun');
  });
  it('does not let an older imported correction replace a newer decision', async () => {
    const { store, engine, scope } = await fixture();
    await source(store, scope);
    await engine.runOnce(scope, async (sources) => {
      sources[0].sourceAt = '2026-10-15T00:00:00Z';
      return { facts: [fact(sources[0])] };
    });
    const previous = store.view(scope).entries.find((entry) => entry.extracted)!;
    await source(store, scope, '更正：旧项目当时改用 bun');
    await engine.runOnce(scope, async (sources) => {
      sources[0].sourceAt = '2026-01-01T00:00:00Z';
      return { facts: [fact(sources[0], 'Use bun', [previous.id])] };
    });
    expect(store.details(scope, previous.id).entry.status).toBe('active');
    expect(store.view(scope).entries.find((entry) => entry.text === 'Use bun')?.status).toBe('disputed');
  });
  it('retains revisions so a user can restore an earlier text with conflict protection', async () => {
    const { store, scope } = await fixture();
    const original = await source(store, scope);
    const changed = await store.edit(scope, original.id, original.revision, { text: 'new value' }, true);
    const detail = store.details(scope, original.id);
    expect(detail.revisions[0].text).toBe(original.text);
    await store.edit(scope, original.id, changed.revision, { text: detail.revisions[0].text }, true);
    await expect(store.edit(scope, original.id, changed.revision, { text: 'stale window' }, true)).rejects.toThrow(
      'MEMORY_CONFLICT'
    );
  });
  it('rolls back an extraction if the user edits its source while the model is thinking', async () => {
    const { store, engine, scope } = await fixture();
    await source(store, scope);
    await engine.runOnce(scope, async (sources) => {
      await store.edit(scope, sources[0].id, sources[0].revision, { text: 'Human correction' }, true);
      return { facts: [fact(sources[0])] };
    });
    expect(store.view(scope).entries.filter((e) => e.extracted)).toHaveLength(0);
    expect(store.view(scope).entries[0].text).toBe('Human correction');
  });
  it('records a failed model call without losing sources and supports a bounded retry', async () => {
    const { store, engine, scope } = await fixture();
    const original = await source(store, scope);
    await engine.runOnce(scope, async () => {
      throw new Error('CLI temporarily unavailable');
    });
    expect(store.details(scope, original.id).entry.status).toBeUndefined();
    engine.retry(scope);
    await engine.runOnce(scope, async (sources) => ({ facts: [fact(sources[0])] }));
    expect(store.view(scope).entries.some((e) => e.extracted)).toBe(true);
  });
  it('does not fabricate facts from an empty extraction or resurrect deleted knowledge', async () => {
    const { store, engine, scope } = await fixture();
    const original = await source(store, scope);
    await engine.runOnce(scope, async () => ({ facts: [] }));
    expect(store.view(scope).entries).toHaveLength(1);
    expect(store.details(scope, original.id).entry.status).toBe('archived');
  });
  it('rejects invented and cross-project source citations before any write', async () => {
    const { store, scope, other } = await fixture();
    const a = await source(store, scope),
      b = await source(store, other);
    expect(() => validateFacts({ facts: [fact(b)] }, [a], [])).toThrow('provenance');
    // A fabricated replacement id is removed; the fact itself is supported and replaces nothing.
    expect(validateFacts({ facts: [{ ...fact(a), supersedes: ['fabricated-id'] }] }, [a], [])[0].supersedes).toEqual(
      []
    );
  });
  it('marks assistant-only knowledge as reported rather than verified user instruction', async () => {
    const { store, engine, scope } = await fixture();
    await store.remember(scope, { title: 'Report', text: 'The build passed', kind: 'result' });
    await engine.runOnce(scope, async (sources) => ({
      facts: [fact(sources[0], 'The assistant reported a passing build')],
    }));
    expect(store.view(scope).entries.find((e) => e.extracted)?.verification).toBe('reported');
  });
  it('rejects malformed memory settings and does not enable external embedding endpoints', async () => {
    const { engine } = await fixture();
    expect(() => engine.configure({ maxCallsPerHour: 0 })).toThrow('Invalid');
    expect(() => engine.configure({ model: '--bad-option' })).toThrow('Invalid');
    expect(engine.settings().engine).toBe('claude');
  });
});
