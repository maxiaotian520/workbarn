/**
 * One database file, written by the collector only (the page adds rows to `requests` and sets `paused`).
 * What was once visible never changes: event versions, their sources, article revisions and reports are append-only,
 * enforced by triggers, so a reader can ask what was known at any moment. Only articles that never became part of an
 * event are cleared, after 90 days.
 */
export const SCHEMA_VERSION = 1;

const appendOnly = (table: string): string =>
  ['UPDATE', 'DELETE']
    .map(
      (action) =>
        `CREATE TRIGGER IF NOT EXISTS ${table}_no_${action.toLowerCase()} BEFORE ${action} ON ${table} ` +
        `BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;`
    )
    .join('\n');

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources(
  id TEXT PRIMARY KEY, etag TEXT NOT NULL DEFAULT '', last_modified TEXT NOT NULL DEFAULT '',
  last_attempt_at TEXT, last_ok_at TEXT, last_new_at TEXT, fails INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '', started_at TEXT, cursor TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS articles(
  id INTEGER PRIMARY KEY, source_id TEXT NOT NULL, url TEXT NOT NULL, url_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL, title_key TEXT NOT NULL, excerpt TEXT NOT NULL, published_at TEXT,
  first_seen_at TEXT NOT NULL, hash TEXT NOT NULL, via TEXT NOT NULL, delayed_minutes INTEGER NOT NULL DEFAULT 0,
  symbols TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL, event_id TEXT);
CREATE INDEX IF NOT EXISTS articles_state ON articles(state, first_seen_at);
CREATE INDEX IF NOT EXISTS articles_title ON articles(title_key, first_seen_at);
CREATE INDEX IF NOT EXISTS articles_source ON articles(source_id);
CREATE INDEX IF NOT EXISTS articles_event ON articles(event_id);
CREATE TABLE IF NOT EXISTS article_revisions(
  id INTEGER PRIMARY KEY, article_id INTEGER NOT NULL, title TEXT NOT NULL, excerpt TEXT NOT NULL,
  hash TEXT NOT NULL, seen_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS revisions_article ON article_revisions(article_id, seen_at);
CREATE TABLE IF NOT EXISTS events(
  id TEXT PRIMARY KEY, category TEXT NOT NULL, first_visible_at TEXT NOT NULL,
  checks INTEGER NOT NULL DEFAULT 0, check_at TEXT);
CREATE TABLE IF NOT EXISTS event_versions(
  event_id TEXT NOT NULL, version INTEGER NOT NULL, kind TEXT NOT NULL, visible_at TEXT NOT NULL,
  analysed_at TEXT, title TEXT NOT NULL, summary TEXT NOT NULL, importance INTEGER NOT NULL, status TEXT NOT NULL,
  direct INTEGER NOT NULL, symbols TEXT NOT NULL, industries TEXT NOT NULL, delayed_minutes INTEGER NOT NULL,
  mail INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(event_id, version));
CREATE INDEX IF NOT EXISTS versions_visible ON event_versions(visible_at);
CREATE TABLE IF NOT EXISTS event_sources(
  id INTEGER PRIMARY KEY, event_id TEXT NOT NULL, version INTEGER NOT NULL, article_id INTEGER, url TEXT NOT NULL,
  url_key TEXT NOT NULL, publisher TEXT NOT NULL, title TEXT NOT NULL, quote TEXT NOT NULL, lang TEXT NOT NULL,
  official INTEGER NOT NULL, published_at TEXT, first_seen_at TEXT NOT NULL, UNIQUE(event_id, url_key));
CREATE TABLE IF NOT EXISTS outlooks(
  event_id TEXT NOT NULL, version INTEGER NOT NULL, written_at TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY(event_id, version));
CREATE TABLE IF NOT EXISTS reports(
  date TEXT PRIMARY KEY, visible_at TEXT NOT NULL, headline TEXT NOT NULL, delayed_minutes INTEGER NOT NULL,
  written_by TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mails(
  key TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT NOT NULL, subject TEXT NOT NULL, html TEXT NOT NULL,
  text TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL, sent_at TEXT, draft_id TEXT NOT NULL DEFAULT '',
  tries INTEGER NOT NULL DEFAULT 0, next_try_at TEXT, error TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS mail_events(
  event_id TEXT NOT NULL, version INTEGER NOT NULL, mail_key TEXT NOT NULL, PRIMARY KEY(event_id, version));
CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT, fetched INTEGER NOT NULL DEFAULT 0,
  fresh INTEGER NOT NULL DEFAULT 0, events INTEGER NOT NULL DEFAULT 0, gap_minutes INTEGER NOT NULL DEFAULT 0,
  offline INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS model_calls(
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, day TEXT NOT NULL, role TEXT NOT NULL, ok INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, ms INTEGER NOT NULL, error TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS calls_day ON model_calls(day, role);
CREATE TABLE IF NOT EXISTS requests(id INTEGER PRIMARY KEY, kind TEXT NOT NULL, at TEXT NOT NULL);
${['event_versions', 'event_sources', 'outlooks', 'reports'].map(appendOnly).join('\n')}
CREATE TRIGGER IF NOT EXISTS article_revisions_no_update BEFORE UPDATE ON article_revisions
  BEGIN SELECT RAISE(ABORT, 'article_revisions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS article_revisions_no_delete BEFORE DELETE ON article_revisions
  WHEN (SELECT event_id FROM articles WHERE id = OLD.article_id) IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'revisions of an event are kept'); END;
`;
