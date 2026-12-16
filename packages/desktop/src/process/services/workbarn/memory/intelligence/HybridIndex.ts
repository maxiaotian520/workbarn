import type { DatabaseSync } from 'node:sqlite';
import type { ProjectMemoryEntry } from '@/common/platformTypes';
import { hash } from '../io';
import { fuse, searchTerms, HOME_WEIGHT, RRF_K, SHARED_WEIGHT } from './retrieval';

export const EMBEDDING_MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2@2c4055b:q8';
export const contentHash = (entry: Pick<ProjectMemoryEntry, 'title' | 'text'>): string =>
  hash(entry.title + '\n' + entry.text);
/** Lowest cosine similarity that still counts as a semantic match. */
const SEMANTIC_MIN_SCORE = 0.38;
/**
 * How often a search re-runs the safety-net `sync` scan. Entries written through MemoryStore are indexed on write,
 * and the archive worker runs `sync` every few seconds, so the send path does not need to scan every time.
 */
export const SEARCH_SYNC_INTERVAL_MS = 30_000;
type CachedVector = { hash: string; vector: Float32Array; norm: number };
type SemanticHit = { scope: string; id: string; score: number };
type Candidate = { scope: string; id: string; hash: string };
/** Changes whenever a vector or an index-state row is added, replaced or removed, by any process. */
const CANDIDATES_VERSION_SQL =
  'SELECT (SELECT max(rowid) FROM memory_vectors) AS v,(SELECT count(*) FROM memory_vectors) AS vc,' +
  '(SELECT max(rowid) FROM memory_index_state) AS s,(SELECT count(*) FROM memory_index_state) AS sc';

/** Derived, rebuildable indexes. The entries and normalized archives remain authoritative. */
export class HybridIndex {
  /**
   * Parsed embedding vectors kept between searches (key: scope + NUL + id). Parsing every stored vector on every
   * search was most of the time a send waited for memory. Rows are re-read only when new (rowid scan) or when their
   * content hash no longer matches, so vectors written by other processes are picked up too.
   */
  private readonly vectors = new Map<string, CachedVector>();
  private vectorRowid = 0;
  private lastSearchSync = 0;
  /**
   * The vector candidates of recent scope lists, kept while the vector and index-state tables are unchanged. Reading
   * the ~50 000 candidate rows again took most of a send's memory time though they rarely change between sends.
   */
  private readonly candidates = new Map<string, { version: string; rows: Candidate[] }>();
  constructor(readonly db: DatabaseSync) {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(scope UNINDEXED,id UNINDEXED,tokens);
      CREATE TABLE IF NOT EXISTS memory_index_state(scope TEXT,id TEXT,stamp TEXT,content_hash TEXT,PRIMARY KEY(scope,id));
      CREATE TABLE IF NOT EXISTS memory_vectors(scope TEXT,id TEXT,content_hash TEXT,model TEXT,vector TEXT,PRIMARY KEY(scope,id));
      CREATE TABLE IF NOT EXISTS memory_queries(scope TEXT,hash TEXT,model TEXT,vector TEXT,at TEXT,PRIMARY KEY(scope,hash));
      CREATE INDEX IF NOT EXISTS memory_vectors_cover ON memory_vectors(scope,id,model,content_hash);
      CREATE INDEX IF NOT EXISTS entries_index_stamp ON entries(scope,id,updated_at,revision);
      CREATE INDEX IF NOT EXISTS memory_index_state_cover ON memory_index_state(scope,id,stamp,content_hash);`);
    // These indexes keep the send path off the wide rows: a vector row carries ~8 KB of JSON and an entry its whole
    // payload, so the candidate join and the change scan below read every row (hundreds of MB) without them.
    this.sync(500);
  }
  upsert(scope: string, entry: ProjectMemoryEntry, stamp = entry.updatedAt + ':' + entry.revision): void {
    const source = this.db.prepare('SELECT rowid FROM entries WHERE scope=? AND id=?').get(scope, entry.id);
    if (!source) return;
    this.db.prepare('DELETE FROM memory_fts WHERE rowid=?').run(source.rowid);
    if (!entry.deleted)
      this.db
        .prepare('INSERT INTO memory_fts(rowid,scope,id,tokens) VALUES(?,?,?,?)')
        .run(source.rowid, scope, entry.id, searchTerms(entry.title + '\n' + entry.text).join(' '));
    this.db
      .prepare('INSERT OR REPLACE INTO memory_index_state VALUES(?,?,?,?)')
      .run(scope, entry.id, stamp, contentHash(entry));
    if (entry.deleted) this.db.prepare('DELETE FROM memory_vectors WHERE scope=? AND id=?').run(scope, entry.id);
  }
  sync(limit = 200): number {
    // Only the small stamp index is scanned; payloads are read for the changed rows alone.
    const changed = this.db
      .prepare(`SELECT e.rowid AS r FROM entries e LEFT JOIN memory_index_state i INDEXED BY memory_index_state_cover
      ON e.scope=i.scope AND e.id=i.id WHERE i.id IS NULL OR i.stamp != e.updated_at || ':' || e.revision LIMIT ?`)
      .all(limit);
    const read = this.db.prepare('SELECT scope,payload,updated_at,revision,deleted FROM entries WHERE rowid=?');
    for (const { r } of changed) {
      const row = read.get(Number(r));
      if (!row) continue;
      const entry = JSON.parse(String(row.payload)) as ProjectMemoryEntry;
      // The row's own columns are the truth for the stamp and the deletion: a row whose payload lags behind them
      // (an older soft delete) was otherwise re-indexed on every pass, a write every few seconds.
      this.upsert(
        String(row.scope),
        { ...entry, deleted: Number(row.deleted) !== 0 },
        String(row.updated_at) + ':' + String(row.revision)
      );
    }
    return changed.length;
  }
  cacheQuery(scope: string, query: string, vector: number[]): void {
    this.validate(vector);
    this.db
      .prepare('INSERT OR REPLACE INTO memory_queries VALUES(?,?,?,?,?)')
      .run(scope, hash(query), EMBEDDING_MODEL, JSON.stringify(vector), new Date().toISOString());
    this.db
      .prepare(
        'DELETE FROM memory_queries WHERE scope=? AND hash NOT IN (SELECT hash FROM memory_queries WHERE scope=? ORDER BY at DESC LIMIT 100)'
      )
      .run(scope, scope);
  }
  cachedQuery(scope: string, query: string): number[] | undefined {
    const row = this.db
      .prepare('SELECT vector FROM memory_queries WHERE scope=? AND hash=? AND model=?')
      .get(scope, hash(query), EMBEDDING_MODEL);
    return row ? (JSON.parse(String(row.vector)) as number[]) : undefined;
  }
  saveVector(scope: string, entry: ProjectMemoryEntry, vector: number[]): void {
    this.validate(vector);
    const content = contentHash(entry);
    this.db
      .prepare('INSERT OR REPLACE INTO memory_vectors VALUES(?,?,?,?,?)')
      .run(scope, entry.id, content, EMBEDDING_MODEL, JSON.stringify(vector));
    this.remember(scope, entry.id, content, vector);
  }
  private remember(scope: string, id: string, content: string, values: number[]): CachedVector | undefined {
    const vector = Float32Array.from(values);
    let sum = 0;
    for (const value of vector) sum += value * value;
    if (vector.length !== 384 || !Number.isFinite(sum) || sum <= 0) {
      this.vectors.delete(scope + '\u0000' + id);
      return undefined;
    }
    const cached = { hash: content, vector, norm: Math.sqrt(sum) };
    this.vectors.set(scope + '\u0000' + id, cached);
    return cached;
  }
  /**
   * Reads vector rows written since the last search (by any process) into the cache. The first call only notes
   * where the table ends: most stored vectors belong to categories a search never looks at (mail, other projects),
   * so the cache is filled lazily, row by row, by `vectorFor` as searches touch them.
   */
  private refreshVectors(): void {
    if (this.vectorRowid === 0) {
      this.vectorRowid = Number(this.db.prepare('SELECT max(rowid) AS r FROM memory_vectors').get()?.r || 0) || -1;
      return;
    }
    for (const row of this.db
      .prepare('SELECT rowid AS r,scope,id,content_hash,model,vector FROM memory_vectors WHERE rowid>? ORDER BY rowid')
      .all(this.vectorRowid)) {
      this.vectorRowid = Math.max(this.vectorRowid, Number(row.r));
      if (row.model !== EMBEDDING_MODEL) continue;
      try {
        this.remember(String(row.scope), String(row.id), String(row.content_hash), JSON.parse(String(row.vector)));
      } catch {
        /* A damaged row is skipped; it is re-read if its hash changes. */
      }
    }
  }
  /** The cached vector for a row, re-read when the cache is missing it or holds another content hash. */
  private vectorFor(scope: string, id: string, content: string): CachedVector | undefined {
    const cached = this.vectors.get(scope + '\u0000' + id);
    if (cached && cached.hash === content) return cached;
    const row = this.db
      .prepare('SELECT vector FROM memory_vectors WHERE scope=? AND id=? AND model=? AND content_hash=?')
      .get(scope, id, EMBEDDING_MODEL, content);
    if (!row) return undefined;
    try {
      return this.remember(scope, id, content, JSON.parse(String(row.vector)));
    } catch {
      return undefined;
    }
  }
  /**
   * Semantic matches in `scopes`, best first: current vectors of entries that are not deleted, scored against the
   * query with cached vectors, then (unless `includeHistorical`) only active entries, up to `limit`.
   */
  private semantic(scopes: string[], query: number[], limit: number, includeHistorical: boolean): SemanticHit[] {
    if (query.length !== 384) return [];
    this.refreshVectors();
    let sum = 0;
    for (const value of query) sum += value * value;
    if (!Number.isFinite(sum) || sum <= 0) return [];
    const queryNorm = Math.sqrt(sum);
    const hits: SemanticHit[] = [];
    // Entries are not joined here: their large payload makes every row slow to reach. Deleted entries lose their
    // vector on write; `live` re-checks deleted/status for the best hits only.
    for (const { scope, id, hash: content } of this.candidateRows(scopes)) {
      const cached = this.vectorFor(scope, id, content);
      if (!cached) continue;
      let dot = 0;
      for (let index = 0; index < 384; index++) dot += query[index] * cached.vector[index];
      const score = dot / (queryNorm * cached.norm);
      if (score >= SEMANTIC_MIN_SCORE) hits.push({ scope, id, score });
    }
    hits.sort((a, b) => b.score - a.score);
    return this.live(hits, limit, includeHistorical);
  }
  /** Current vectors of `scopes` (vector hash equals the entry's indexed hash), from the cache while unchanged. */
  private candidateRows(scopes: string[]): Candidate[] {
    const version = JSON.stringify(this.db.prepare(CANDIDATES_VERSION_SQL).get() ?? {});
    const key = scopes.join('\u0000');
    const cached = this.candidates.get(key);
    if (cached?.version === version) return cached.rows;
    const rows = this.db
      .prepare(`SELECT v.scope,v.id,v.content_hash FROM memory_vectors v INDEXED BY memory_vectors_cover JOIN memory_index_state i INDEXED BY memory_index_state_cover
      ON v.scope=i.scope AND v.id=i.id WHERE v.scope IN (${scopes.map(() => '?').join(',')}) AND v.model=? AND v.content_hash=i.content_hash`)
      .all(...scopes, EMBEDDING_MODEL)
      .map((row) => ({ scope: String(row.scope), id: String(row.id), hash: String(row.content_hash) }));
    this.candidates.delete(key);
    this.candidates.set(key, { version, rows });
    if (this.candidates.size > 8) this.candidates.delete(this.candidates.keys().next().value as string);
    return rows;
  }
  /**
   * The first `limit` hits (in order) whose entry still exists, is not deleted and, unless `includeHistorical`, is
   * active. Status lives in the payload, so it is read for the best hits only instead of for every candidate.
   */
  private live<T extends { scope: string; id: string }>(hits: T[], limit: number, includeHistorical: boolean): T[] {
    const state = this.db.prepare(
      "SELECT deleted,coalesce(json_extract(payload,'$.status'),'active') AS status FROM entries WHERE scope=? AND id=?"
    );
    const kept: T[] = [];
    for (const hit of hits) {
      if (kept.length >= limit) break;
      const row = state.get(hit.scope, hit.id);
      if (!row || Number(row.deleted) !== 0) continue;
      if (includeHistorical || String(row.status) === 'active') kept.push(hit);
    }
    return kept;
  }
  /**
   * Fills the vector cache for `scopes` ahead of the first send, in small batches that yield to the event loop
   * between them so the window stays responsive. Returns the number of cached vectors.
   */
  async preload(scopes: string[], batch = 200): Promise<number> {
    if (!scopes.length) return 0;
    this.syncForSearch();
    this.refreshVectors();
    const rows = this.candidateRows(scopes);
    for (let start = 0; start < rows.length; start += batch) {
      for (const row of rows.slice(start, start + batch)) this.vectorFor(row.scope, row.id, row.hash);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return this.vectors.size;
  }
  /** The safety-net `sync` for searches: at most once per SEARCH_SYNC_INTERVAL_MS (see there). */
  private syncForSearch(): void {
    const now = Date.now();
    if (now - this.lastSearchSync < SEARCH_SYNC_INTERVAL_MS) return;
    this.lastSearchSync = now;
    this.sync();
  }
  private validate(vector: number[]): void {
    if (vector.length !== 384 || vector.some((item) => !Number.isFinite(item)))
      throw new Error('Invalid local embedding.');
  }
  pending(scope: string, limit = 32): ProjectMemoryEntry[] {
    return this.db
      .prepare(`SELECT e.payload FROM entries e JOIN memory_index_state i INDEXED BY memory_index_state_cover ON e.scope=i.scope AND e.id=i.id
      LEFT JOIN memory_vectors v INDEXED BY memory_vectors_cover ON e.scope=v.scope AND e.id=v.id
      WHERE e.scope=? AND e.deleted=0 AND (v.id IS NULL OR v.content_hash!=i.content_hash OR v.model!=?)
      ORDER BY e.pinned DESC,e.updated_at DESC LIMIT ?`)
      .all(scope, EMBEDDING_MODEL, limit)
      .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry);
  }
  search(scope: string, query: string, limit = 30, includeHistorical = false): ProjectMemoryEntry[] {
    this.syncForSearch();
    const tokens = searchTerms(query).slice(0, 36);
    const lexical = tokens.length
      ? this.live(
          this.db
            .prepare(
              'SELECT scope,id FROM memory_fts WHERE memory_fts MATCH ? AND scope=? ORDER BY bm25(memory_fts) LIMIT 240'
            )
            .all(tokens.map((term) => '"' + term.replaceAll('"', '""') + '"').join(' OR '), scope)
            .map((row) => ({ scope: String(row.scope), id: String(row.id) })),
          120,
          includeHistorical
        ).map((hit) => hit.id)
      : [];
    const vector = this.cachedQuery(scope, query);
    const semantic = vector ? this.semantic([scope], vector, 80, includeHistorical).map((hit) => hit.id) : [];
    const ids = [...new Set([...lexical, ...semantic])];
    const pinned = this.db
      .prepare('SELECT payload FROM entries WHERE scope=? AND deleted=0 AND pinned=1 ORDER BY updated_at DESC LIMIT 20')
      .all(scope);
    const matches = ids.length
      ? this.db
          .prepare(`SELECT payload FROM entries WHERE scope=? AND id IN (${ids.map(() => '?').join(',')})`)
          .all(scope, ...ids)
      : [];
    const pool = [
      ...new Map(
        [...pinned, ...matches].map((row) => {
          const e = JSON.parse(String(row.payload)) as ProjectMemoryEntry;
          return [e.id, e] as const;
        })
      ).values(),
    ];
    if (!query.trim())
      return this.db
        .prepare('SELECT payload FROM entries WHERE scope=? AND deleted=0 ORDER BY pinned DESC,updated_at DESC LIMIT ?')
        .all(scope, limit)
        .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry)
        .filter((e) => !e.status || e.status === 'active');
    const results = fuse(pool, lexical, semantic, limit, includeHistorical);
    if (results.length || includeHistorical) return results;
    // A tiny current-fact overview preserves cross-chat continuity when the index is warming up.
    return this.db
      .prepare(
        "SELECT payload FROM entries WHERE scope=? AND deleted=0 AND json_extract(payload,'$.kind') IN ('fact','task') AND coalesce(json_extract(payload,'$.status'),'active')='active' ORDER BY pinned DESC,updated_at DESC LIMIT 3"
      )
      .all(scope)
      .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry);
  }

  /**
   * One search over several memory scopes (shared memory). Each result carries its `scope`. The home scope is
   * favoured, other projects slightly discounted; the same id in two scopes stays two results.
   */
  searchMany(
    home: string,
    scopes: string[],
    query: string,
    limit = 30,
    weights: Record<string, number> = {},
    includeHistorical = false
  ): ProjectMemoryEntry[] {
    const list = [...new Set([home, ...scopes])];
    if (list.length === 1)
      return this.search(home, query, limit, includeHistorical).map((entry) => ({ ...entry, scope: home }));
    this.syncForSearch();
    const marks = list.map(() => '?').join(',');
    const key = (scope: string, id: string): string => scope + '\u0000' + id;
    const tokens = searchTerms(query).slice(0, 36);
    const lexical = tokens.length
      ? this.live(
          this.db
            .prepare(
              `SELECT scope,id FROM memory_fts WHERE memory_fts MATCH ? AND scope IN (${marks}) ORDER BY bm25(memory_fts) LIMIT 400`
            )
            .all(tokens.map((term) => '"' + term.replaceAll('"', '""') + '"').join(' OR '), ...list)
            .map((row) => ({ scope: String(row.scope), id: String(row.id) })),
          200,
          includeHistorical
        ).map((hit) => key(hit.scope, hit.id))
      : [];
    // The query vector does not depend on the scope; it was cached under the home scope by MemoryIntelligence.
    const vector = this.cachedQuery(home, query);
    const semantic = vector
      ? this.semantic(list, vector, 120, includeHistorical).map((hit) => key(hit.scope, hit.id))
      : [];
    const scores = new Map<string, number>();
    for (const ranked of [lexical, semantic])
      ranked.forEach((id, rank) => scores.set(id, (scores.get(id) || 0) + 1 / (RRF_K + rank)));
    if (!scores.size)
      return this.search(home, query, limit, includeHistorical).map((entry) => ({ ...entry, scope: home }));
    const weight = (scope: string): number => weights[scope] ?? (scope === home ? HOME_WEIGHT : SHARED_WEIGHT);
    const ranked = [...scores.entries()]
      .map(([id, score]) => {
        const [scope] = id.split('\u0000');
        return { id, score: score * weight(scope) };
      })
      .toSorted((a, b) => b.score - a.score)
      .slice(0, limit);
    const read = this.db.prepare('SELECT payload FROM entries WHERE scope=? AND id=?');
    const results: ProjectMemoryEntry[] = [];
    for (const { id, score } of ranked) {
      const [scope, entryId] = id.split('\u0000');
      const row = read.get(scope, entryId);
      if (!row) continue;
      const entry = JSON.parse(String(row.payload)) as ProjectMemoryEntry;
      results.push({ ...entry, scope, relevance: score });
    }
    return results;
  }
}
