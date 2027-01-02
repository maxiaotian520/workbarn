import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ExecutionSelection, MemorySettings, ProjectMemoryEntry } from '@/common/platformTypes';
import { DEFAULT_CODEX_EFFORT, DEFAULT_CODEX_MODEL } from '@/common/platformTypes';
import { MAIL_SCOPE, type MemoryStore } from '../MemoryStore';
import { atomicWrite, hash, readJson, redact, safePath } from '../io';
import { cliEnvironment, runCommand } from '../../processTools';
import { EmbeddingClient } from './EmbeddingClient';
import { extractionPrompt, extractionSchema, validateFacts } from './extraction';
import { COEXIST_MIGRATION, releaseHidden } from './coexist';
import { TaskRouter } from '../../updates/routing/TaskRouter';
import { cliPath } from '../../updates/CliUpdateService';

/** How often `scan` offers every entry to the job queue instead of only the ones added since its last pass. */
export const JOBS_FULL_SCAN_MS = 10 * 60_000;

/** Durable background jobs are independent of chat providers and never edit project source. */
export class MemoryIntelligence {
  readonly embeddings: EmbeddingClient;
  readonly router: TaskRouter;
  private running = false;
  constructor(
    readonly store: MemoryStore,
    router?: TaskRouter
  ) {
    this.embeddings = new EmbeddingClient(store.platformRoot, store.dataRoot);
    this.router =
      router || new TaskRouter(process.env.WORKBARN_TEST_STATE_ROOT || path.join(store.platformRoot, 'data/platform'));
    store.database
      .exec(`CREATE TABLE IF NOT EXISTS memory_jobs(scope TEXT,id TEXT,hash TEXT,state TEXT,attempts INTEGER DEFAULT 0,retry_at INTEGER DEFAULT 0,error TEXT,PRIMARY KEY(scope,id));
      CREATE TABLE IF NOT EXISTS memory_runs(id TEXT PRIMARY KEY,scope TEXT,started_at INTEGER,state TEXT,error TEXT);
      CREATE TABLE IF NOT EXISTS memory_engine_state(key TEXT PRIMARY KEY,value TEXT);`);
  }
  settings(): MemorySettings {
    return {
      enabled: true,
      engine: 'claude',
      model: '',
      maxCallsPerHour: 6,
      ...readJson<Partial<MemorySettings>>(safePath(this.store.base, 'settings.json'), {}),
    };
  }
  configure(input: Partial<MemorySettings>): MemorySettings {
    const next = { ...this.settings(), ...input };
    if (
      typeof next.enabled !== 'boolean' ||
      !['claude', 'codex'].includes(next.engine) ||
      typeof next.model !== 'string' ||
      next.model.length > 150 ||
      next.model.startsWith('-') ||
      [...next.model].some((character) => character.charCodeAt(0) < 32) ||
      !Number.isInteger(next.maxCallsPerHour) ||
      next.maxCallsPerHour < 1 ||
      next.maxCallsPerHour > 60
    )
      throw new Error('Invalid memory settings.');
    atomicWrite(safePath(this.store.base, 'settings.json'), next);
    return next;
  }
  private state(key: string, value: string): void {
    this.store.database.prepare('INSERT OR REPLACE INTO memory_engine_state VALUES(?,?)').run(key, value);
  }
  /** Entries up to this rowid have been offered to the job queue; see `scan`. */
  private jobsRowid = 0;
  private jobsFullAt = 0;
  scan(): void {
    this.store.index.sync(500);
    // Reading every entry's payload holds the database's write lock for a large part of a second, and the worker
    // scans every 3 s: the window's own memory writes on send waited behind it. New entries get new rowids, so only
    // those are offered each pass; a full pass now and then catches an older entry that became eligible later.
    const db = this.store.database;
    const full = Date.now() - this.jobsFullAt >= JOBS_FULL_SCAN_MS;
    const top = Number(db.prepare('SELECT max(rowid) AS r FROM entries').get()?.r || 0);
    db.prepare(
      `INSERT OR IGNORE INTO memory_jobs(scope,id,hash,state)
      SELECT scope,id,'','queued' FROM entries WHERE rowid>? AND rowid<=? AND deleted=0
      AND json_extract(payload,'$.kind') IN ('request','result')
      AND coalesce(json_extract(payload,'$.edited'),0)=0 AND coalesce(json_extract(payload,'$.status'),'active')='active'`
    ).run(full ? 0 : this.jobsRowid, top);
    this.jobsRowid = top;
    if (full) this.jobsFullAt = Date.now();
  }
  status(scope: string): unknown {
    this.store.project(scope);
    const db = this.store.database;
    return {
      settings: this.settings(),
      modelReady: this.embeddings.available(),
      queue: db.prepare('SELECT state,count(*) AS count FROM memory_jobs WHERE scope=? GROUP BY state').all(scope),
      vectors: Number(db.prepare('SELECT count(*) AS count FROM memory_vectors WHERE scope=?').get(scope)?.count || 0),
      indexed: Number(
        db.prepare('SELECT count(*) AS count FROM memory_index_state WHERE scope=?').get(scope)?.count || 0
      ),
      lastError: String(
        db.prepare('SELECT value FROM memory_engine_state WHERE key=?').get('error:' + scope)?.value || ''
      ),
      lastRun:
        db.prepare('SELECT * FROM memory_runs WHERE scope=? ORDER BY started_at DESC LIMIT 1').get(scope) || null,
      recentRuns: db.prepare('SELECT * FROM memory_runs WHERE scope=? ORDER BY started_at DESC LIMIT 8').all(scope),
      trace: readJson(safePath(this.store.directory(scope), 'last-retrieval.json'), null),
    };
  }
  retry(scope: string): void {
    this.store.project(scope);
    this.store.database
      .prepare(
        "UPDATE memory_jobs SET state='queued',attempts=0,retry_at=0,error=NULL WHERE scope=? AND state='failed'"
      )
      .run(scope);
    this.scan();
  }
  async search(scope: string, query: string, includeRecent = false): Promise<ProjectMemoryEntry[]> {
    const mode = await this.prepareQuery(scope, query);
    const results = this.store.search(scope, query);
    this.trace(scope, query, mode, results, includeRecent);
    return results;
  }
  /**
   * The slow, asynchronous part of a search: embeds the query in the local ONNX worker and caches its vector, so a
   * following synchronous search can rank semantically. Memories still lacking a vector are left to `runOnce` (the
   * archive worker, every few seconds): looking them up here ran on the window's thread on every send. Embedding
   * failures fall back to full-text search; the returned mode says which one the search will use.
   */
  async prepareQuery(scope: string, query: string): Promise<'hybrid' | 'full-text'> {
    this.store.project(scope);
    let mode: 'hybrid' | 'full-text' = 'full-text';
    if (query.trim() && this.embeddings.available()) {
      try {
        if (!this.store.index.cachedQuery(scope, query)) {
          const [vector] = await this.embeddings.embed([query]);
          this.store.index.cacheQuery(scope, query, vector);
        }
        mode = 'hybrid';
      } catch (error) {
        this.state('error:' + scope, String((error as Error).message));
      }
    }
    return mode;
  }
  /** Records the last retrieval for the memory settings page. */
  trace(scope: string, query: string, mode: string, results: ProjectMemoryEntry[], includeRecent = false): void {
    atomicWrite(safePath(this.store.directory(scope), 'last-retrieval.json'), {
      at: new Date().toISOString(),
      query: String(redact(query)).slice(0, 1000),
      mode,
      entries: [
        ...new Map(
          [...results.slice(0, 10), ...(includeRecent ? this.store.recent(scope) : [])].map((entry) => [
            entry.id,
            entry,
          ])
        ).values(),
      ].map((e) => ({ id: e.id, title: e.title, relevance: e.relevance, status: e.status || 'active' })),
    });
  }
  private async extract(sources: ProjectMemoryEntry[], existing: ProjectMemoryEntry[]): Promise<unknown> {
    const settings = this.settings();
    // An explicit memory model wins; otherwise the brain allocates this recurring job once a day.
    const routed: ExecutionSelection = settings.model
      ? {}
      : await this.router.routine(
          'memory-extraction',
          'Extract durable project facts, decisions and pending work from a few chat messages into a small JSON list (Chinese text, schema-validated). Recurring background job, up to several runs per hour.',
          settings.engine
        );
    const model = settings.model || routed.model;
    const folder = safePath(this.store.base, 'engine/runs', randomUUID());
    fs.mkdirSync(folder, { recursive: true });
    const output = path.join(folder, 'result.json'),
      prompt = extractionPrompt(sources, existing);
    const env = {
      ...cliEnvironment(safePath(this.store.base, 'engine/cache')),
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_TMPDIR: path.join(this.store.base, 'engine/cache/temp'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    if (settings.engine === 'claude') {
      const raw = await runCommand(
        cliPath('claude'),
        [
          '-p',
          '--output-format',
          'json',
          '--tools',
          '',
          '--strict-mcp-config',
          '--mcp-config',
          '{"mcpServers":{}}',
          '--settings',
          '{"disableAllHooks":true}',
          '--no-session-persistence',
          '--json-schema',
          JSON.stringify(extractionSchema),
          ...(model ? ['--model', model] : []),
          ...(routed.effort ? ['--effort', routed.effort] : []),
        ],
        folder,
        { env, input: prompt, timeout: 180000 }
      );
      const response = JSON.parse(raw) as { is_error?: boolean; result?: string; structured_output?: unknown };
      if (response.is_error) throw new Error(response.result || 'Claude memory extraction failed.');
      const result: unknown = response.structured_output || JSON.parse(response.result || '{}');
      atomicWrite(output, redact(result));
      return result;
    }
    atomicWrite(output + '.schema.json', extractionSchema);
    const native = path.join(this.store.platformRoot, 'runtime/codex.exe');
    await runCommand(
      !process.env.WORKBARN_CODEX_CLI && fs.existsSync(native) ? native : cliPath('codex'),
      [
        'exec',
        '--ignore-user-config',
        '--sandbox',
        'read-only',
        '--ephemeral',
        '--skip-git-repo-check',
        '-c',
        'mcp_servers={}',
        '-c',
        'features.shell_tool=false',
        '-c',
        'features.apply_patch_freeform=false',
        '-c',
        'model_reasoning_effort=' + JSON.stringify(routed.effort || DEFAULT_CODEX_EFFORT),
        '--model',
        model || DEFAULT_CODEX_MODEL,
        '-C',
        folder,
        '--output-schema',
        output + '.schema.json',
        '--output-last-message',
        output,
        '-',
      ],
      folder,
      { env, input: prompt, timeout: 180000 }
    );
    return readJson<unknown>(output, null);
  }
  /**
   * The existing facts shown to the extractor so it reuses their subject keys: first the ones closest to each
   * message of the batch (keyword search), then the newest, 80 at most.
   */
  private candidates(scope: string, sources: ProjectMemoryEntry[]): ProjectMemoryEntry[] {
    const usable = (entry: ProjectMemoryEntry): boolean =>
      !!entry.extracted && (!entry.status || entry.status === 'active');
    const related = sources.flatMap((source) =>
      this.store.index.search(scope, source.text.slice(0, 300), 12).filter(usable).slice(0, 4)
    );
    const newest = this.store.entries(scope, '', 0, 500).filter(usable);
    return [...new Map([...related, ...newest].map((entry) => [entry.id, entry])).values()].slice(0, 80);
  }
  private migrated = false;
  /** One-time data migrations of a release. Each is recorded in memory_engine_state and never runs twice. */
  private migrate(): void {
    // Packaged-app validation (E2E) must not change memory.
    if (this.migrated || process.env.WORKBARN_E2E_TEST === '1') return;
    const db = this.store.database;
    const done = (name: string): boolean =>
      !!db.prepare('SELECT value FROM memory_engine_state WHERE key=?').get('migration:' + name);
    if (!done(COEXIST_MIGRATION)) {
      const result = releaseHidden(this.store);
      this.state('migration:' + COEXIST_MIGRATION, JSON.stringify({ at: new Date().toISOString(), ...result }));
      this.store.audit({ action: 'memory-migration', name: COEXIST_MIGRATION, ...result });
    }
    // Batches the earlier all-or-nothing validation rejected get another turn under the per-fact validation.
    if (!done('requeue-provenance-v1')) {
      const requeued = Number(
        db
          .prepare(
            "UPDATE memory_jobs SET state='queued',attempts=0,retry_at=0,error=NULL WHERE state='failed' AND error LIKE 'Extracted memory has invalid provenance%'"
          )
          .run().changes
      );
      this.state('migration:requeue-provenance-v1', JSON.stringify({ at: new Date().toISOString(), requeued }));
      this.store.audit({ action: 'memory-migration', name: 'requeue-provenance-v1', requeued });
    }
    this.migrated = true;
  }
  async runOnce(
    onlyScope?: string,
    extractor?: (sources: ProjectMemoryEntry[], existing: ProjectMemoryEntry[]) => Promise<unknown>
  ): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      this.migrate();
      this.scan();
      // Mail is not a registered project but is searched with every shared one, so its memories need vectors too.
      const scopes = [...this.store.projects().map((p) => p.id), MAIL_SCOPE];
      for (const scope of scopes.filter((id) => !onlyScope || id === onlyScope)) {
        if (this.embeddings.available()) {
          const pending = this.store.index.pending(scope, 24);
          if (pending.length) {
            try {
              const vectors = await this.embeddings.embed(pending.map((e) => e.title + '\n' + e.text));
              if (vectors.length !== pending.length) throw new Error('Incomplete embedding batch.');
              pending.forEach((entry, i) => this.store.index.saveVector(scope, entry, vectors[i]));
            } catch (error) {
              this.state('error:' + scope, (error as Error).message);
            }
          }
        }
      }
      if (!this.settings().enabled && !extractor) return;
      const db = this.store.database,
        now = Date.now();
      db.prepare("UPDATE memory_jobs SET state='queued' WHERE state='working' AND retry_at<?").run(now);
      db.prepare(
        "UPDATE memory_runs SET state='failed',error='Interrupted worker; queued for retry' WHERE state='working' AND started_at<?"
      ).run(now - 240000);
      const used = Number(
        db.prepare('SELECT count(*) AS count FROM memory_runs WHERE started_at>?').get(now - 3600000)?.count || 0
      );
      if (used >= this.settings().maxCallsPerHour && !extractor) return;
      const jobs = db
        .prepare(`SELECT j.scope,j.id,e.payload FROM memory_jobs j JOIN entries e ON j.scope=e.scope AND j.id=e.id
        WHERE j.state IN ('queued','failed') AND j.attempts<3 AND j.retry_at<=? AND e.deleted=0
        AND (?='' OR j.scope=?) AND coalesce(json_extract(e.payload,'$.edited'),0)=0
        AND coalesce(json_extract(e.payload,'$.status'),'active')='active' ORDER BY e.updated_at DESC LIMIT 60`)
        .all(now, onlyScope || '', onlyScope || '');
      if (!jobs.length) return;
      const scope = String(jobs[0].scope),
        sources: ProjectMemoryEntry[] = [];
      const archives = new Map<string, { messages?: { id?: string; createdAt?: unknown }[] }>();
      let size = 0;
      for (const job of jobs.filter((j) => j.scope === scope)) {
        const entry = JSON.parse(String(job.payload)) as ProjectMemoryEntry;
        if (entry.conversationId && entry.messageId) {
          try {
            if (!archives.has(entry.conversationId))
              archives.set(
                entry.conversationId,
                (this.store.record(scope, entry.conversationId) as {
                  messages?: { id?: string; createdAt?: unknown }[];
                }) || {}
              );
            const timestamp = archives
              .get(entry.conversationId)
              ?.messages?.find((message) => message.id === entry.messageId)?.createdAt;
            const numeric =
              typeof timestamp === 'number' || (typeof timestamp === 'string' && /^\d{10,13}$/.test(timestamp))
                ? Number(timestamp)
                : undefined;
            const time =
              numeric !== undefined
                ? numeric < 100000000000
                  ? numeric * 1000
                  : numeric
                : typeof timestamp === 'string'
                  ? Date.parse(timestamp)
                  : NaN;
            if (Number.isFinite(time)) entry.sourceAt = new Date(time).toISOString();
          } catch {
            /* Older imports without normalized timestamps retain their ingestion time. */
          }
        }
        if (sources.length && (sources.length >= 12 || size + entry.text.length > 24000)) break;
        sources.push(entry);
        size += entry.text.length;
      }
      const claim = randomUUID();
      db.exec('BEGIN IMMEDIATE');
      try {
        const occupied = Number(
          db
            .prepare("SELECT count(*) AS count FROM memory_runs WHERE state='working' AND started_at>?")
            .get(now - 240000)?.count || 0
        );
        if (occupied) {
          db.exec('ROLLBACK');
          return;
        }
        db.prepare('INSERT INTO memory_runs VALUES(?,?,?,?,NULL)').run(claim, scope, now, 'working');
        for (const source of sources)
          db.prepare("UPDATE memory_jobs SET state='working',hash=?,retry_at=? WHERE scope=? AND id=?").run(
            hash(source.text),
            now + 240000,
            scope,
            source.id
          );
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      try {
        const existing = this.candidates(scope, sources);
        const raw = extractor ? await extractor(sources, existing) : await this.extract(sources, existing);
        const facts = validateFacts(raw, sources, existing);
        await this.store.consolidate(scope, facts, sources);
        for (const source of sources)
          db.prepare("UPDATE memory_jobs SET state='done',error=NULL WHERE scope=? AND id=?").run(scope, source.id);
        db.prepare("UPDATE memory_runs SET state='done' WHERE id=?").run(claim);
        this.state('error:' + scope, '');
      } catch (error) {
        const message = String(redact((error as Error).message)).slice(0, 2000);
        for (const source of sources)
          db.prepare(
            "UPDATE memory_jobs SET state='failed',attempts=attempts+1,retry_at=?,error=? WHERE scope=? AND id=?"
          ).run(Date.now() + 600000, message, scope, source.id);
        db.prepare("UPDATE memory_runs SET state='failed',error=? WHERE id=?").run(message, claim);
        this.state('error:' + scope, message);
      }
    } finally {
      this.running = false;
    }
  }
  /**
   * Gives a few not-yet-embedded memories of each shared scope a local vector, so semantic search also reaches other
   * categories. Bounded per call (the rest follow on later messages); lexical search covers them meanwhile.
   */
  async warm(scopes: string[], perCall = 12): Promise<number> {
    if (!this.embeddings.available()) return 0;
    const pending = scopes
      .flatMap((scope) => this.store.index.pending(scope, 4).map((entry) => ({ scope, entry })))
      .slice(0, perCall);
    if (!pending.length) return 0;
    const vectors = await this.embeddings.embed(pending.map(({ entry }) => entry.title + '\n' + entry.text));
    pending.forEach(({ scope, entry }, index) => this.store.index.saveVector(scope, entry, vectors[index]));
    return pending.length;
  }
  close(): void {
    this.embeddings.close();
  }
}
