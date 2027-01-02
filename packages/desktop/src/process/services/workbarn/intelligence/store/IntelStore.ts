import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  IntelCategory,
  IntelMailState,
  IntelOutlook,
  IntelReport,
  IntelSource,
  IntelStatus,
  IntelVersion,
} from '@/common/types/intelligence';
import type { ModelRole } from '../config';
import { titleKey, urlKey } from '../sources/keys';
import type { RawItem } from '../sources/parse';
import { SCHEMA, SCHEMA_VERSION } from './schema';

export const databaseFile = (directory: string): string => path.join(directory, 'intelligence.db');

/**
 * `new`: waits for sorting; `history`: was already there when its source was first read, or came up too old;
 * `skipped`: left out by a rule; `minor`: sorted as not worth an event; `event`: belongs to an event.
 */
export type ArticleState = 'new' | 'history' | 'skipped' | 'minor' | 'event';
export type ArticleRow = {
  id: number;
  source_id: string;
  url: string;
  title: string;
  excerpt: string;
  published_at: string | null;
  first_seen_at: string;
  via: 'poll' | 'push';
  delayed_minutes: number;
  symbols: string;
  state: ArticleState;
  event_id: string | null;
};
export type SourceRow = {
  id: string;
  etag: string;
  last_modified: string;
  last_attempt_at: string | null;
  last_ok_at: string | null;
  last_new_at: string | null;
  fails: number;
  error: string;
  started_at: string | null;
  cursor: string;
};
/** The outlook is not part of it: it is written later, to its own table (`addOutlook`). */
export type VersionInput = Omit<IntelVersion, 'version' | 'visibleAt' | 'outlook'> & {
  direct: boolean;
  symbols: string[];
  industries: string[];
  /** Worth a mail (decided from importance, status and whether there are new facts). */
  mail: boolean;
};
export type SourceInput = Omit<IntelSource, 'id' | 'firstSeenAt' | 'version'> & {
  firstSeenAt?: string;
  articleId?: number;
};
export type VersionRow = {
  event_id: string;
  version: number;
  kind: IntelVersion['kind'];
  visible_at: string;
  analysed_at: string | null;
  title: string;
  summary: string;
  importance: number;
  status: IntelStatus;
  direct: number;
  symbols: string;
  industries: string;
  delayed_minutes: number;
  mail: number;
  body: string;
};
export type EventRow = {
  id: string;
  category: IntelCategory;
  first_visible_at: string;
  checks: number;
  check_at: string | null;
};
export type MailRow = {
  key: string;
  kind: 'flash' | 'daily';
  ref: string;
  subject: string;
  html: string;
  text: string;
  state: IntelMailState;
  created_at: string;
  sent_at: string | null;
  draft_id: string;
  tries: number;
  next_try_at: string | null;
  error: string;
};

type Sql = string | number | null;
const hash = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 24);

export type AddResult = 'new' | 'revised' | 'known';

/** The collector's side of the database. */
export class IntelStore {
  readonly db: DatabaseSync;
  constructor(directory: string) {
    fs.mkdirSync(directory, { recursive: true });
    this.db = new DatabaseSync(databaseFile(directory));
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
    this.db.exec(SCHEMA);
    const version = this.meta('schema');
    if (version && Number(version) > SCHEMA_VERSION)
      throw new Error('This database was written by a newer version of the collector.');
    this.setMeta('schema', String(SCHEMA_VERSION));
  }
  close(): void {
    this.db.close();
  }
  all<T>(sql: string, ...values: Sql[]): T[] {
    return this.db.prepare(sql).all(...values) as T[];
  }
  get<T>(sql: string, ...values: Sql[]): T | undefined {
    return this.db.prepare(sql).get(...values) as T | undefined;
  }
  run(sql: string, ...values: Sql[]): number {
    return Number(this.db.prepare(sql).run(...values).changes);
  }
  tx<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  meta(key: string): string | null {
    return this.get<{ v: string }>('SELECT v FROM meta WHERE k=?', key)?.v ?? null;
  }
  setMeta(key: string, value: string): void {
    this.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', key, value);
  }

  source(id: string): SourceRow {
    this.run('INSERT OR IGNORE INTO sources(id) VALUES(?)', id);
    return this.get<SourceRow>('SELECT * FROM sources WHERE id=?', id)!;
  }
  sourceOk(id: string, now: string, patch: { etag?: string; lastModified?: string; fresh: boolean }): void {
    this.source(id);
    this.run(
      `UPDATE sources SET last_attempt_at=?, last_ok_at=?, started_at=COALESCE(started_at,?), fails=0, error='',
       etag=COALESCE(?,etag), last_modified=COALESCE(?,last_modified), last_new_at=CASE WHEN ? THEN ? ELSE last_new_at END
       WHERE id=?`,
      now,
      now,
      now,
      patch.etag ?? null,
      patch.lastModified ?? null,
      patch.fresh ? 1 : 0,
      now,
      id
    );
  }
  sourceFailed(id: string, now: string, error: string): void {
    this.source(id);
    this.run(
      'UPDATE sources SET last_attempt_at=?, fails=fails+1, error=? WHERE id=?',
      now,
      error.replace(/\s+/g, ' ').slice(0, 300),
      id
    );
  }
  setCursor(id: string, cursor: string): void {
    this.source(id);
    this.run('UPDATE sources SET cursor=? WHERE id=?', cursor, id);
  }

  /** Stores one item. The same address again is a revision when its text changed, otherwise nothing. */
  addArticle(
    sourceId: string,
    item: RawItem,
    options: { now: string; via: 'poll' | 'push'; state: ArticleState; delayedMinutes?: number }
  ): AddResult {
    const key = urlKey(item.url);
    const digest = hash(item.title + '\n' + item.excerpt);
    const known = this.get<{ id: number; hash: string; source_id: string }>(
      'SELECT id, hash, source_id FROM articles WHERE url_key=?',
      key
    );
    if (known) {
      // The same page listed by another feed often has another teaser: only its own source revises it.
      if (known.hash === digest || known.source_id !== sourceId) return 'known';
      this.tx(() => {
        this.run(
          'UPDATE articles SET title=?, title_key=?, excerpt=?, hash=? WHERE id=?',
          item.title,
          titleKey(item.title),
          item.excerpt,
          digest,
          known.id
        );
        this.addRevision(known.id, item, digest, options.now);
      });
      return 'revised';
    }
    this.tx(() => {
      this.run(
        `INSERT INTO articles(source_id,url,url_key,title,title_key,excerpt,published_at,first_seen_at,hash,via,
         delayed_minutes,symbols,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        sourceId,
        item.url,
        key,
        item.title,
        titleKey(item.title),
        item.excerpt,
        item.publishedAt,
        options.now,
        digest,
        options.via,
        options.delayedMinutes ?? 0,
        JSON.stringify(item.symbols ?? []),
        options.state
      );
      const { id } = this.get<{ id: number }>('SELECT last_insert_rowid() AS id')!;
      this.addRevision(id, item, digest, options.now);
    });
    return 'new';
  }
  private addRevision(id: number, item: RawItem, digest: string, now: string): void {
    this.run(
      'INSERT INTO article_revisions(article_id,title,excerpt,hash,seen_at) VALUES(?,?,?,?,?)',
      id,
      item.title,
      item.excerpt,
      digest,
      now
    );
  }
  waiting(limit: number): ArticleRow[] {
    // Give each source a turn: a large feed must not hide a small lab behind hundreds of papers.
    return this.all<ArticleRow>(
      `SELECT * FROM articles WHERE id IN (
        SELECT id FROM (
          SELECT id, first_seen_at, ROW_NUMBER() OVER (PARTITION BY source_id ORDER BY first_seen_at, id) AS turn
          FROM articles WHERE state='new'
        ) ORDER BY turn, first_seen_at, id LIMIT ?
      ) ORDER BY first_seen_at, id`,
      limit
    );
  }
  waitingCount(): number {
    return this.get<{ n: number }>("SELECT COUNT(*) AS n FROM articles WHERE state='new'")!.n;
  }
  setArticle(id: number, state: ArticleState, eventId: string | null = null): void {
    this.run('UPDATE articles SET state=?, event_id=? WHERE id=?', state, eventId, id);
  }
  /** An earlier article with the same headline (a syndicated copy) from the last five days. */
  sameTitle(article: ArticleRow, since: string): ArticleRow | undefined {
    const key = titleKey(article.title);
    if (key.length < 16) return undefined;
    return this.get<ArticleRow>(
      `SELECT * FROM articles WHERE title_key=? AND id<>? AND first_seen_at>=? AND state IN ('event','minor','skipped')
       ORDER BY (state='event') DESC, id LIMIT 1`,
      key,
      article.id,
      since
    );
  }

  newEventId(now: string): string {
    return 'ev_' + now.slice(0, 10).replaceAll('-', '') + '_' + randomBytes(4).toString('hex');
  }
  event(id: string): EventRow | undefined {
    return this.get<EventRow>('SELECT * FROM events WHERE id=?', id);
  }
  latest(eventId: string): VersionRow | undefined {
    return this.get<VersionRow>('SELECT * FROM event_versions WHERE event_id=? ORDER BY version DESC LIMIT 1', eventId);
  }
  /** Newest version of every event touched since a moment, newest first. */
  recentEvents(since: string, limit: number): (VersionRow & { category: IntelCategory })[] {
    return this.all(
      `SELECT v.*, e.category FROM event_versions v JOIN events e ON e.id=v.event_id
       WHERE v.version=(SELECT MAX(version) FROM event_versions WHERE event_id=v.event_id) AND v.visible_at>=?
       ORDER BY v.visible_at DESC LIMIT ?`,
      since,
      limit
    );
  }
  /**
   * Adds a version (and the event itself with its first one) together with its new sources. Facts refer to sources by
   * their position in `sources`; the stored version refers to the stored sources' ids.
   */
  addVersion(
    eventId: string,
    category: IntelCategory,
    input: VersionInput,
    sources: SourceInput[],
    now: string
  ): number {
    return this.tx(() => {
      this.run('INSERT OR IGNORE INTO events(id,category,first_visible_at) VALUES(?,?,?)', eventId, category, now);
      const version = (this.latest(eventId)?.version ?? 0) + 1;
      const ids = sources.map((source) => this.addSource(eventId, version, source, now));
      const facts = input.facts.map((fact) => ({
        text: fact.text,
        sources: [...new Set(fact.sources.map((position) => ids[position]).filter((id) => id !== undefined))],
      }));
      this.run(
        `INSERT INTO event_versions(event_id,version,kind,visible_at,analysed_at,title,summary,importance,status,direct,
         symbols,industries,delayed_minutes,mail,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        eventId,
        version,
        version === 1 ? 'new' : input.kind === 'new' ? 'update' : input.kind,
        now,
        input.analysedAt,
        input.title,
        input.summary,
        input.importance,
        input.status,
        input.direct ? 1 : 0,
        JSON.stringify(input.symbols),
        JSON.stringify(input.industries),
        input.delayedMinutes,
        input.mail ? 1 : 0,
        JSON.stringify({
          whatChanged: input.whatChanged,
          facts,
          analysis: input.analysis,
          projection: input.projection,
          impact: input.impact,
          counterEvidence: input.counterEvidence,
          relevance: input.relevance,
          watch: input.watch,
          confidence: input.confidence,
        })
      );
      return version;
    });
  }
  /** Newest versions since a moment that have no outlook yet, the important ones first. Major ones still unchecked wait. */
  withoutOutlook(since: string, pendingBefore: string): (VersionRow & { category: IntelCategory })[] {
    return this.all(
      `SELECT v.*, e.category FROM event_versions v JOIN events e ON e.id=v.event_id
       WHERE v.version=(SELECT MAX(version) FROM event_versions WHERE event_id=v.event_id) AND v.visible_at>=?
       AND (v.status<>'pending' OR v.visible_at<=?)
       AND NOT EXISTS(SELECT 1 FROM outlooks o WHERE o.event_id=v.event_id AND o.version=v.version)
       ORDER BY v.importance DESC, v.visible_at DESC`,
      since,
      pendingBefore
    );
  }
  /** Null is kept too: the model had nothing to say, and is not asked again. */
  addOutlook(eventId: string, version: number, outlook: IntelOutlook | null, now: string): void {
    this.run(
      'INSERT INTO outlooks(event_id,version,written_at,body) VALUES(?,?,?,?)',
      eventId,
      version,
      now,
      JSON.stringify(outlook)
    );
  }
  /** Another report of a known event: kept as a source, no new version. */
  addSource(eventId: string, version: number, source: SourceInput, now: string): number {
    const key = urlKey(source.url);
    const find = (): number | undefined =>
      this.get<{ id: number }>('SELECT id FROM event_sources WHERE event_id=? AND url_key=?', eventId, key)?.id;
    const known = find();
    if (known !== undefined) return known;
    this.run(
      `INSERT INTO event_sources(event_id,version,article_id,url,url_key,publisher,title,quote,lang,official,
       published_at,first_seen_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      eventId,
      version,
      source.articleId ?? null,
      source.url,
      key,
      source.publisher,
      source.title,
      source.quote,
      source.lang,
      source.official ? 1 : 0,
      source.publishedAt,
      source.firstSeenAt ?? now
    );
    return find()!;
  }
  setCheck(eventId: string, checks: number, at: string | null): void {
    this.run('UPDATE events SET checks=?, check_at=? WHERE id=?', checks, at, eventId);
  }

  addReport(report: Omit<IntelReport, 'mail'>): boolean {
    const { date, visibleAt, headline, delayedMinutes, writtenBy, ...body } = report;
    return (
      this.run(
        'INSERT OR IGNORE INTO reports(date,visible_at,headline,delayed_minutes,written_by,body) VALUES(?,?,?,?,?,?)',
        date,
        visibleAt,
        headline,
        delayedMinutes,
        writtenBy,
        JSON.stringify(body)
      ) === 1
    );
  }
  report(date: string): Omit<IntelReport, 'mail'> | null {
    return reportOf(this.get<ReportRow>('SELECT * FROM reports WHERE date=?', date));
  }

  /** Versions that deserve a mail and are in none yet. */
  mailDue(since: string): (VersionRow & { category: IntelCategory })[] {
    return this.all(
      `SELECT v.*, e.category FROM event_versions v JOIN events e ON e.id=v.event_id
       LEFT JOIN mail_events m ON m.event_id=v.event_id AND m.version=v.version
       WHERE v.mail=1 AND m.mail_key IS NULL AND v.visible_at>=? ORDER BY v.importance DESC, v.visible_at`,
      since
    );
  }
  /** Queues a mail for these versions. Each version can be in one mail only; false when any already is. */
  queueMail(
    mail: Pick<MailRow, 'key' | 'kind' | 'ref' | 'subject' | 'html' | 'text'> & {
      state?: IntelMailState;
      error?: string;
    },
    versions: { event_id: string; version: number }[],
    now: string
  ): boolean {
    try {
      this.tx(() => {
        this.run(
          'INSERT INTO mails(key,kind,ref,subject,html,text,state,created_at,error) VALUES(?,?,?,?,?,?,?,?,?)',
          mail.key,
          mail.kind,
          mail.ref,
          mail.subject,
          mail.html,
          mail.text,
          mail.state ?? 'queued',
          now,
          mail.error ?? ''
        );
        for (const item of versions)
          this.run(
            'INSERT INTO mail_events(event_id,version,mail_key) VALUES(?,?,?)',
            item.event_id,
            item.version,
            mail.key
          );
      });
      return true;
    } catch (error) {
      if (/UNIQUE constraint/i.test(String(error))) return false;
      throw error;
    }
  }
  mail(key: string): MailRow | undefined {
    return this.get<MailRow>('SELECT * FROM mails WHERE key=?', key);
  }
  openMails(now: string): MailRow[] {
    return this.all<MailRow>(
      `SELECT * FROM mails WHERE state IN ('queued','failed','sending') AND (next_try_at IS NULL OR next_try_at<=?)
       ORDER BY (kind='daily') DESC, created_at`,
      now
    );
  }
  updateMail(
    key: string,
    patch: Partial<Pick<MailRow, 'state' | 'sent_at' | 'draft_id' | 'tries' | 'next_try_at' | 'error'>>
  ): void {
    const entries = Object.entries(patch) as [string, Sql][];
    this.run(
      `UPDATE mails SET ${entries.map(([column]) => column + '=?').join(', ')} WHERE key=?`,
      ...entries.map(([, value]) => value),
      key
    );
  }

  startRun(now: string, gapMinutes: number): number {
    this.run('INSERT INTO runs(started_at,gap_minutes) VALUES(?,?)', now, gapMinutes);
    return this.get<{ id: number }>('SELECT last_insert_rowid() AS id')!.id;
  }
  finishRun(
    id: number,
    result: { now: string; fetched: number; fresh: number; events: number; offline: boolean; error: string }
  ): void {
    this.run(
      'UPDATE runs SET finished_at=?, fetched=?, fresh=?, events=?, offline=?, error=? WHERE id=?',
      result.now,
      result.fetched,
      result.fresh,
      result.events,
      result.offline ? 1 : 0,
      result.error.slice(0, 500),
      id
    );
  }
  recordCall(call: {
    at: string;
    day: string;
    role: ModelRole;
    ok: boolean;
    input: number;
    output: number;
    ms: number;
    error?: string;
  }): void {
    this.run(
      'INSERT INTO model_calls(at,day,role,ok,input_tokens,output_tokens,ms,error) VALUES(?,?,?,?,?,?,?,?)',
      call.at,
      call.day,
      call.role,
      call.ok ? 1 : 0,
      call.input,
      call.output,
      call.ms,
      (call.error ?? '').slice(0, 300)
    );
  }
  callsToday(day: string, role: ModelRole): number {
    return this.get<{ n: number }>('SELECT COUNT(*) AS n FROM model_calls WHERE day=? AND role=?', day, role)!.n;
  }
  takeRequests(kind: string): number {
    return this.run('DELETE FROM requests WHERE kind=?', kind);
  }
  /** Clears what no event uses after 90 days, so the file does not grow without end. */
  prune(before: string): void {
    this.tx(() => {
      this.run(
        `DELETE FROM article_revisions WHERE article_id IN
         (SELECT id FROM articles WHERE event_id IS NULL AND state<>'new' AND first_seen_at<?)`,
        before
      );
      this.run("DELETE FROM articles WHERE event_id IS NULL AND state<>'new' AND first_seen_at<?", before);
      this.run('DELETE FROM model_calls WHERE at<?', before);
      this.run('DELETE FROM runs WHERE started_at<? AND gap_minutes=0', before);
    });
  }
}

export type ReportRow = {
  date: string;
  visible_at: string;
  headline: string;
  delayed_minutes: number;
  written_by: 'model' | 'program';
  body: string;
};
export function reportOf(row: ReportRow | undefined): Omit<IntelReport, 'mail'> | null {
  if (!row) return null;
  return {
    date: row.date,
    visibleAt: row.visible_at,
    headline: row.headline,
    delayedMinutes: row.delayed_minutes,
    writtenBy: row.written_by,
    ...(JSON.parse(row.body) as Pick<
      IntelReport,
      'items' | 'links' | 'changes' | 'relevance' | 'tomorrow' | 'sources'
    >),
  };
}
