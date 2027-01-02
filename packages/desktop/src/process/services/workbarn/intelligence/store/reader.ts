import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  INTEL_CATEGORIES,
  type IntelBoard,
  type IntelCategory,
  type IntelEventDetail,
  type IntelEventRow,
  type IntelFeed,
  type IntelFeedQuery,
  type IntelFolder,
  type IntelMail,
  type IntelOutlook,
  type IntelReport,
  type IntelReportRow,
  type IntelRun,
  type IntelSource,
  type IntelSourceRow,
  type IntelStatusView,
  type IntelVersion,
} from '@/common/types/intelligence';
import { dayOf, nextReport } from '../clock';
import type { IntelConfig, ModelRole } from '../config';
import { readPermission } from '../mail/gate';
import { CATALOG } from '../sources/catalog';
import { databaseFile, reportOf, type MailRow, type ReportRow, type SourceRow, type VersionRow } from './IntelStore';

type SourceDbRow = {
  id: number;
  version: number;
  url: string;
  publisher: string;
  title: string;
  quote: string;
  lang: string;
  official: number;
  published_at: string | null;
  first_seen_at: string;
};
type Listed = VersionRow & { category: IntelCategory; first_visible_at: string; mailed_at: string | null };
/** Later than any time that is ever stored. */
const EVER = '9999';

const DAY_MS = 24 * 60 * 60_000;
/** The page without a filter: this many of the newest events are always in the open, however old they are. */
const OPEN_ALWAYS = 10;
/** Of the last two days this many are; important ones of these days all are. */
const OPEN_FRESH = 30;
const FRESH_MS = 2 * DAY_MS;
const IMPORTANT = 4;
const MAILED_AT = `(SELECT m.sent_at FROM mail_events x JOIN mails m ON m.key=x.mail_key
        WHERE x.event_id=v.event_id AND x.version=v.version AND m.state='sent') AS mailed_at`;
/**
 * Where the unfiltered page shows each event: 'open', in the 'folder' of its category, or 'gone' once its time is up.
 * Worked out from what is stored, so an event with a new version comes back into the open by itself and nothing has
 * to be moved or deleted (programs that ask what was known at some moment need the old events). Takes the times:
 * fresh since, important kept since, ordinary kept since.
 */
const PLACED = `WITH newest AS (
  SELECT v.event_id, v.version, v.visible_at, v.importance, e.category,
    ROW_NUMBER() OVER (ORDER BY v.visible_at DESC, v.event_id) AS place,
    (v.importance>=${IMPORTANT} OR v.direct=1 OR EXISTS(SELECT 1 FROM mail_events x JOIN mails m ON m.key=x.mail_key
      WHERE x.event_id=v.event_id AND m.state='sent')) AS matters
  FROM event_versions v JOIN events e ON e.id=v.event_id
  WHERE v.version=(SELECT MAX(version) FROM event_versions WHERE event_id=v.event_id)
), placed AS (
  SELECT *, CASE
    WHEN place<=${OPEN_ALWAYS} OR (visible_at>=? AND (place<=${OPEN_FRESH} OR importance>=${IMPORTANT})) THEN 'open'
    WHEN visible_at>=CASE WHEN matters THEN ? ELSE ? END THEN 'folder'
    ELSE 'gone' END AS spot
  FROM newest
) `;
type Keep = Pick<IntelConfig, 'keepDays' | 'keepImportantDays'>;
const placedTimes = (keep: Keep, now: Date): string[] =>
  [FRESH_MS, keep.keepImportantDays * DAY_MS, keep.keepDays * DAY_MS].map((age) =>
    new Date(now.getTime() - age).toISOString()
  );

export const versionOf = (row: VersionRow, outlook: IntelOutlook | null = null): IntelVersion => ({
  version: row.version,
  kind: row.kind,
  visibleAt: row.visible_at,
  analysedAt: row.analysed_at,
  title: row.title,
  summary: row.summary,
  importance: row.importance,
  status: row.status,
  delayedMinutes: row.delayed_minutes,
  outlook,
  ...(JSON.parse(row.body) as Pick<
    IntelVersion,
    | 'whatChanged'
    | 'facts'
    | 'analysis'
    | 'projection'
    | 'impact'
    | 'counterEvidence'
    | 'relevance'
    | 'watch'
    | 'confidence'
  >),
});
const sourceOf = (row: SourceDbRow): IntelSource => ({
  id: row.id,
  url: row.url,
  publisher: row.publisher,
  title: row.title,
  quote: row.quote,
  lang: row.lang,
  official: row.official === 1,
  publishedAt: row.published_at,
  firstSeenAt: row.first_seen_at,
  version: row.version,
});
const mailOf = (row: MailRow | undefined): IntelMail | null =>
  row
    ? {
        key: row.key,
        kind: row.kind,
        subject: row.subject,
        state: row.state,
        createdAt: row.created_at,
        sentAt: row.sent_at,
        error: row.error,
      }
    : null;
const bounded = (value: unknown, fallback: number, most: number): number => {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number >= 0 ? Math.min(number, most) : fallback;
};

/** Read-only access for the page and for other programs. Opens the file read-only, so it cannot change anything. */
export class IntelReader {
  private constructor(private readonly db: DatabaseSync) {}
  /** Null when the collector has never run. */
  static open(directory: string): IntelReader | null {
    const file = databaseFile(directory);
    if (!fs.existsSync(file)) return null;
    const db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout=3000');
    return new IntelReader(db);
  }
  close(): void {
    this.db.close();
  }
  private all<T>(sql: string, ...values: (string | number | null)[]): T[] {
    return this.db.prepare(sql).all(...values) as T[];
  }
  meta(key: string): string | null {
    return this.all<{ v: string }>('SELECT v FROM meta WHERE k=?', key)[0]?.v ?? null;
  }

  /** The newest version of each event as it stood at `asOf`; newest first. */
  feed(query: IntelFeedQuery, asOf = EVER, symbol = ''): IntelFeed {
    const where = ['v.version=(SELECT MAX(version) FROM event_versions WHERE event_id=v.event_id AND visible_at<=?)'];
    const values: (string | number)[] = [asOf];
    const add = (sql: string, ...more: (string | number)[]): void => {
      where.push(sql);
      values.push(...more);
    };
    if (query.category && query.category !== 'all') add('e.category=?', query.category);
    if (query.minImportance) add('v.importance>=?', Number(query.minImportance));
    if (query.direct) add('v.direct=1');
    if (symbol) add('EXISTS(SELECT 1 FROM json_each(v.symbols) WHERE value=?)', symbol);
    if (query.from) add('v.visible_at>=?', String(query.from));
    if (query.to) add('v.visible_at<=?', String(query.to));
    for (const word of String(query.text ?? '')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 6)) {
      const like = '%' + word.replace(/[\\%_]/g, '\\$&') + '%';
      add(
        "(v.title LIKE ? ESCAPE '\\' OR v.summary LIKE ? ESCAPE '\\' OR v.symbols LIKE ? ESCAPE '\\' OR v.body LIKE ? ESCAPE '\\')",
        like,
        like,
        like,
        like
      );
    }
    const from = `FROM event_versions v JOIN events e ON e.id=v.event_id WHERE ${where.join(' AND ')}`;
    const total = this.all<{ n: number }>('SELECT COUNT(*) AS n ' + from, ...values)[0].n;
    const rows = this.all<Listed>(
      `SELECT v.*, e.category, e.first_visible_at,
       (SELECT m.sent_at FROM mail_events x JOIN mails m ON m.key=x.mail_key
        WHERE x.event_id=v.event_id AND x.version=v.version AND m.state='sent') AS mailed_at
       ${from} ORDER BY v.visible_at DESC, v.event_id LIMIT ? OFFSET ?`,
      ...values,
      bounded(query.limit, 50, 500),
      bounded(query.offset, 0, 1_000_000)
    );
    return { total, events: rows.map((row) => this.listed(row, asOf)) };
  }
  /** The page without a filter: the newest events, and what the folders hold. */
  board(keep: Keep, now: Date): IntelBoard {
    const times = placedTimes(keep, now);
    const open = this.all<Listed>(
      `${PLACED}SELECT v.*, p.category, e.first_visible_at, ${MAILED_AT}
       FROM placed p JOIN event_versions v ON v.event_id=p.event_id AND v.version=p.version
       JOIN events e ON e.id=p.event_id WHERE p.spot='open' ORDER BY p.place`,
      ...times
    );
    const folders = new Map(
      this.all<{ category: IntelCategory; total: number; important: number; newest: string }>(
        `${PLACED}SELECT category, COUNT(*) AS total, SUM(importance>=${IMPORTANT}) AS important,
         MAX(visible_at) AS newest FROM placed WHERE spot='folder' GROUP BY category`,
        ...times
      ).map((row): [IntelCategory, IntelFolder] => [
        row.category,
        { category: row.category, total: row.total, important: row.important, newestAt: row.newest },
      ])
    );
    return {
      events: open.map((row) => this.listed(row, EVER)),
      // Always in the same order, so a folder stays where the user last saw it.
      folders: INTEL_CATEGORIES.flatMap((category): IntelFolder | IntelFolder[] => folders.get(category) ?? []),
      keepDays: keep.keepDays,
      keepImportantDays: keep.keepImportantDays,
    };
  }
  /** The events in one folder of the board, newest first. */
  folder(keep: Keep, now: Date, category: string, offset?: number, limit?: number): IntelFeed {
    const values = [...placedTimes(keep, now), category];
    const total = this.all<{ n: number }>(
      `${PLACED}SELECT COUNT(*) AS n FROM placed WHERE spot='folder' AND category=?`,
      ...values
    )[0].n;
    const rows = this.all<Listed>(
      `${PLACED}SELECT v.*, p.category, e.first_visible_at, ${MAILED_AT}
       FROM placed p JOIN event_versions v ON v.event_id=p.event_id AND v.version=p.version
       JOIN events e ON e.id=p.event_id WHERE p.spot='folder' AND p.category=? ORDER BY p.place LIMIT ? OFFSET ?`,
      ...values,
      bounded(limit, 50, 500),
      bounded(offset, 0, 1_000_000)
    );
    return { total, events: rows.map((row) => this.listed(row, EVER)) };
  }
  private sources(eventId: string, asOf: string): IntelSource[] {
    return this.all<SourceDbRow>(
      `SELECT * FROM event_sources WHERE event_id=? AND first_seen_at<=? AND version<=
       (SELECT MAX(version) FROM event_versions WHERE event_id=? AND visible_at<=?) ORDER BY id`,
      eventId,
      asOf,
      eventId,
      asOf
    ).map(sourceOf);
  }
  private listed(row: Listed, asOf: string, sources = this.sources(row.event_id, asOf)): IntelEventRow {
    return {
      id: row.event_id,
      category: row.category,
      title: row.title,
      summary: row.summary,
      importance: row.importance,
      status: row.status,
      direct: row.direct === 1,
      symbols: JSON.parse(row.symbols) as string[],
      industries: JSON.parse(row.industries) as string[],
      firstVisibleAt: row.first_visible_at,
      updatedAt: row.visible_at,
      version: row.version,
      sourceCount: sources.length,
      publishers: [...new Set(sources.map((source) => source.publisher))].slice(0, 5),
      delayedMinutes: row.delayed_minutes,
      mailedAt: row.mailed_at,
    };
  }
  event(id: string, asOf = EVER): IntelEventDetail | null {
    const versions = this.all<Listed>(
      `SELECT v.*, e.category, e.first_visible_at,
       (SELECT m.sent_at FROM mail_events x JOIN mails m ON m.key=x.mail_key
        WHERE x.event_id=v.event_id AND x.version=v.version AND m.state='sent') AS mailed_at
       FROM event_versions v JOIN events e ON e.id=v.event_id WHERE v.event_id=? AND v.visible_at<=? ORDER BY v.version`,
      id,
      asOf
    );
    const newest = versions.at(-1);
    if (!newest) return null;
    const sources = this.sources(id, asOf);
    const outlooks = this.outlooks(id, asOf);
    return {
      ...this.listed(newest, asOf, sources),
      versions: versions.map((row) => versionOf(row, outlooks.get(row.version))),
      sources,
    };
  }
  /** By version. None while the file is still the one of a collector that did not write any. */
  private outlooks(eventId: string, asOf: string): Map<number, IntelOutlook | null> {
    if (!this.all("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outlooks'").length) return new Map();
    return new Map(
      this.all<{ version: number; body: string }>(
        'SELECT version, body FROM outlooks WHERE event_id=? AND written_at<=?',
        eventId,
        asOf
      ).map((row) => [row.version, JSON.parse(row.body) as IntelOutlook | null])
    );
  }
  reports(offset = 0, limit = 60): IntelReportRow[] {
    return this.all<{ date: string; headline: string; visible_at: string; state: IntelReportRow['mailState'] }>(
      `SELECT r.date, r.headline, r.visible_at, (SELECT state FROM mails WHERE key='daily:'||r.date) AS state
       FROM reports r ORDER BY r.date DESC LIMIT ? OFFSET ?`,
      bounded(limit, 60, 500),
      bounded(offset, 0, 100_000)
    ).map((row) => ({ date: row.date, headline: row.headline, visibleAt: row.visible_at, mailState: row.state }));
  }
  report(date: string, asOf = EVER): IntelReport | null {
    const report = reportOf(this.all<ReportRow>('SELECT * FROM reports WHERE date=? AND visible_at<=?', date, asOf)[0]);
    if (!report) return null;
    return { ...report, mail: mailOf(this.all<MailRow>("SELECT * FROM mails WHERE key='daily:'||?", date)[0]) };
  }

  /** What an article said at a moment, with when it was first seen: the raw side of the same history. */
  articles(options: { asOf?: string; since?: string; symbol?: string; source?: string; limit?: number }): object[] {
    const asOf = options.asOf ?? EVER;
    const rows = this.all<Record<string, string | number | null>>(
      `SELECT a.id, a.source_id, a.url, r.title, r.excerpt, a.published_at, a.first_seen_at, r.seen_at AS text_seen_at,
       a.delayed_minutes, a.symbols, a.via, a.state, a.event_id FROM articles a
       JOIN article_revisions r ON r.id=(SELECT id FROM article_revisions WHERE article_id=a.id AND seen_at<=? ORDER BY id DESC LIMIT 1)
       WHERE a.first_seen_at<=? AND a.first_seen_at>=? AND (?='' OR a.source_id=?)
       AND (?='' OR EXISTS(SELECT 1 FROM json_each(a.symbols) WHERE value=?))
       ORDER BY a.first_seen_at DESC, a.id DESC LIMIT ?`,
      asOf,
      asOf,
      options.since ?? '',
      options.source ?? '',
      options.source ?? '',
      options.symbol ?? '',
      options.symbol ?? '',
      bounded(options.limit, 100, 2000)
    );
    return rows.map((row) => ({
      id: row.id,
      source: row.source_id,
      url: row.url,
      title: row.title,
      excerpt: row.excerpt,
      publishedAt: row.published_at,
      firstSeenAt: row.first_seen_at,
      textSeenAt: row.text_seen_at,
      delayedMinutes: row.delayed_minutes,
      symbols: JSON.parse(String(row.symbols)) as string[],
      via: row.via,
      // In the archive when collection began: `firstSeenAt` is then not when it became public.
      beforeCollection: row.state === 'history',
      eventId: row.event_id,
    }));
  }
  /** Times without collection: no news in them does not mean nothing happened. */
  gaps(since = '', asOf = EVER): { from: string; to: string; minutes: number }[] {
    return this.all<{ started_at: string; gap_minutes: number }>(
      'SELECT started_at, gap_minutes FROM runs WHERE gap_minutes>0 AND started_at>=? AND started_at<=? ORDER BY id',
      since,
      asOf
    ).map((row) => ({
      from: new Date(Date.parse(row.started_at) - row.gap_minutes * 60_000).toISOString(),
      to: row.started_at,
      minutes: row.gap_minutes,
    }));
  }

  status(config: IntelConfig, platformData: string, now: Date): IntelStatusView {
    const heartbeat = this.meta('heartbeat');
    const alive = heartbeat !== null && now.getTime() - Date.parse(heartbeat) < 5 * 60_000;
    const paused = this.meta('paused') === '1';
    const runs = this.all<{
      started_at: string;
      finished_at: string | null;
      fetched: number;
      fresh: number;
      events: number;
      gap_minutes: number;
      offline: number;
      error: string;
    }>('SELECT * FROM runs ORDER BY id DESC LIMIT 20');
    const counts = new Map(
      this.all<{ source_id: string; n: number }>(
        'SELECT source_id, COUNT(*) AS n FROM articles GROUP BY source_id'
      ).map((row) => [row.source_id, row.n])
    );
    const states = new Map(this.all<SourceRow>('SELECT * FROM sources').map((row) => [row.id, row]));
    const off = new Set(config.disabledSources);
    const day = dayOf(now, config.timeZone);
    const used = new Map(
      this.all<{ role: ModelRole; n: number }>(
        'SELECT role, COUNT(*) AS n FROM model_calls WHERE day=? GROUP BY role',
        day
      ).map((row) => [row.role, row.n])
    );
    const one = (sql: string): number => this.all<{ n: number }>(sql)[0].n;
    const lastRun = runs.find((run) => run.finished_at);
    return {
      paused,
      collector: paused && alive ? 'paused' : alive ? 'running' : heartbeat ? 'stopped' : 'never',
      heartbeatAt: heartbeat,
      offline: runs[0]?.offline === 1,
      lastRunAt: lastRun?.finished_at ?? null,
      nextRunAt: alive && !paused ? this.meta('next_run') : null,
      nextReportAt: nextReport(now, config.reportTime, config.timeZone).toISOString(),
      intervalMinutes: config.intervalMinutes,
      waitingArticles: one("SELECT COUNT(*) AS n FROM articles WHERE state='new'"),
      events: one('SELECT COUNT(*) AS n FROM events'),
      articles: one('SELECT COUNT(*) AS n FROM articles'),
      model: (Object.keys(config.limits) as ModelRole[]).map((role) => ({
        role,
        used: used.get(role) ?? 0,
        limit: config.limits[role],
      })),
      modelError: this.meta('model_error') ?? '',
      permission: readPermission(platformData, config.mailAccount, now),
      mails: this.all<MailRow>('SELECT * FROM mails ORDER BY created_at DESC LIMIT 30').map((row) => mailOf(row)!),
      sources: CATALOG.map((source): IntelSourceRow => {
        const state = states.get(source.id);
        return {
          id: source.id,
          name: source.name,
          url: source.kind === 'push' ? 'https://bsky.app' : source.url,
          category: source.category,
          official: source.official,
          via: source.kind === 'push' ? 'push' : 'poll',
          state: off.has(source.id) ? 'off' : state?.fails ? 'failing' : state?.last_ok_at ? 'ok' : 'waiting',
          lastOkAt: state?.last_ok_at ?? null,
          lastNewAt: state?.last_new_at ?? null,
          lastAttemptAt: state?.last_attempt_at ?? null,
          fails: state?.fails ?? 0,
          error: state?.error ?? '',
          articles: counts.get(source.id) ?? 0,
        };
      }),
      runs: runs.map(
        (run): IntelRun => ({
          startedAt: run.started_at,
          finishedAt: run.finished_at,
          fetched: run.fetched,
          fresh: run.fresh,
          events: run.events,
          gapMinutes: run.gap_minutes,
          error: run.error,
        })
      ),
    };
  }
}
