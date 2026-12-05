import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import type { ProjectMemoryEntry } from '@/common/platformTypes';

// Meaning-only matches: titles/texts share no keywords with the query, so only the vector search can find them.
const vector = (index: number): number[] => Array.from({ length: 384 }, (_, i) => (i === index ? 1 : 0));
const stores: MemoryStore[] = [];
const roots: string[] = [];
afterEach(() => {
  stores.splice(0).forEach((store) => store.close());
  roots.splice(0).forEach((root) => fs.rmSync(root, { recursive: true, force: true }));
});
async function fixture(): Promise<{ root: string; store: MemoryStore; scope: string; other: string }> {
  const reports = path.join(process.cwd(), 'reports');
  fs.mkdirSync(reports, { recursive: true });
  const root = fs.mkdtempSync(path.join(reports, 'vector-cache-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'a'));
  fs.mkdirSync(path.join(root, 'b'));
  const store = new MemoryStore(root);
  stores.push(store);
  return {
    root,
    store,
    scope: (await store.register(path.join(root, 'a'))).id,
    other: (await store.register(path.join(root, 'b'))).id,
  };
}
const add = (store: MemoryStore, scope: string, title: string, text: string): Promise<ProjectMemoryEntry> =>
  store.remember(scope, { title, text, kind: 'fact' });
const ids = (rows: ProjectMemoryEntry[]): string[] => rows.map((row) => row.title);
// Exact search results: with `includeHistorical` the index never falls back to a "latest facts" overview.
const exact = (store: MemoryStore, scope: string, query: string): string[] =>
  ids(store.index.search(scope, query, 30, true));

describe('search vector cache', () => {
  it('finds by meaning across scopes, and keeps finding after the cache is warm', async () => {
    const { store, scope, other } = await fixture();
    const near = await add(store, scope, 'Alpha', 'zz1');
    const far = await add(store, other, 'Beta', 'zz2');
    store.index.saveVector(scope, near, vector(1));
    store.index.saveVector(other, far, vector(2));
    store.index.cacheQuery(scope, 'qq', vector(1));
    expect(ids(store.searchShared(scope, 'qq'))).toEqual(['Alpha']);
    expect(ids(store.searchShared(scope, 'qq'))).toEqual(['Alpha']);
    store.index.cacheQuery(scope, 'rr', vector(2));
    expect(ids(store.searchShared(scope, 'rr'))).toEqual(['Beta']);
  });

  it('sees vectors written by another process after the first search', async () => {
    const { root, store, scope } = await fixture();
    const entry = await add(store, scope, 'Gamma', 'zz3');
    store.index.cacheQuery(scope, 'qq', vector(3));
    expect(exact(store, scope, 'qq')).toEqual([]);
    // The archive worker embeds in its own process (its own database connection).
    const worker = new MemoryStore(root);
    stores.push(worker);
    worker.index.saveVector(scope, entry, vector(3));
    expect(exact(store, scope, 'qq')).toEqual(['Gamma']);
    expect(ids(store.searchShared(scope, 'qq'))).toEqual(['Gamma']);
  });

  it('uses the new vector after an entry is edited and re-embedded, and drops deleted or superseded entries', async () => {
    const { root, store, scope } = await fixture();
    const entry = await add(store, scope, 'Delta', 'zz4');
    store.index.saveVector(scope, entry, vector(4));
    store.index.cacheQuery(scope, 'four', vector(4));
    store.index.cacheQuery(scope, 'five', vector(5));
    expect(ids(store.searchShared(scope, 'four'))).toEqual(['Delta']);

    // Edited and re-embedded elsewhere: the cached vector's hash no longer matches, so the new one is read.
    const edited = await store.edit(scope, entry.id, entry.revision, { text: 'zz5' }, true);
    const worker = new MemoryStore(root);
    stores.push(worker);
    worker.index.saveVector(scope, edited, vector(5));
    expect(exact(store, scope, 'four')).toEqual([]);
    expect(exact(store, scope, 'five')).toEqual(['Delta']);

    // Superseded: no longer an active result, still found when history is included.
    const superseded = await store.edit(scope, edited.id, edited.revision, { status: 'superseded' }, true);
    expect(ids(store.searchShared(scope, 'five'))).not.toContain('Delta');
    expect(exact(store, scope, 'five')).toEqual(['Delta']);
    await store.edit(scope, superseded.id, superseded.revision, { deleted: true }, true);
    expect(exact(store, scope, 'five')).toEqual([]);
  });

  it('preloads the cache in yielding batches', async () => {
    const { store, scope } = await fixture();
    for (let index = 0; index < 5; index++)
      store.index.saveVector(scope, await add(store, scope, 'E' + index, 'zz' + index), vector(10 + index));
    const fresh = new MemoryStore(path.dirname(store.base.replace(/[\\/]knowledge$/, '')) + path.sep + 'x');
    stores.push(fresh);
    expect(await store.index.preload([scope], 2)).toBeGreaterThanOrEqual(5);
    expect(await fresh.index.preload([])).toBe(0);
  });
});

describe('project registry cache', () => {
  it('re-reads the registry after it changes', async () => {
    const { root, store } = await fixture();
    expect(store.projects()).toHaveLength(2);
    fs.mkdirSync(path.join(root, 'c'));
    const other = new MemoryStore(root);
    stores.push(other);
    await other.register(path.join(root, 'c'));
    expect(store.projects().map((project) => project.name)).toContain('c');
  });
});
