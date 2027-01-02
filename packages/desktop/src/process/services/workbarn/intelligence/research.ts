import { IntelReader } from './store/reader';

/**
 * Read-only data for other programs (the trading research room). Contract 1: every answer says what could be known at
 * `asOf`. `visibleAt` / `firstSeenAt` are when something could first be read here; a backtest may use it from that
 * moment on, never from `publishedAt`. Nothing here can change the collector, and nothing here is trading advice.
 */
export const CONTRACT = 1;

export const USAGE = {
  contract: CONTRACT,
  usage:
    'node runtime/intelligence-worker.cjs --root <Workbarn folder> --read <events|event|articles|reports|gaps|help> [options]',
  options: {
    '--as-of': 'ISO time; the state as it could be read then (default: now)',
    '--since': 'ISO time; only what became visible after it',
    '--symbol': 'stock symbol; share classes of one company are listed together (GOOG and GOOGL)',
    '--category': 'ai, tech, science, dental, economy, world, business, cyber',
    '--min-importance': '1 to 5',
    '--id': 'event id, for `event`',
    '--limit': 'rows, at most 500 (articles: 2000)',
  },
  fields: {
    visibleAt: 'when this version could first be read here; use this, not publishedAt',
    beforeCollection:
      'the article was already there when its source was first read; its firstSeenAt says nothing about when it became public',
    delayedMinutes: 'reached us late because the computer slept or was offline',
    outlook: 'a judgement of the model about industries and markets, not data; null when it was not written by then',
    gaps: 'times without collection: no news in them does not mean nothing happened',
    collectingSince: 'nothing before this moment was collected live',
  },
};

export function research(directory: string, args: string[], now = new Date()): object {
  const what = args[0] ?? 'help';
  const option = (name: string): string => (args.includes(name) ? (args[args.indexOf(name) + 1] ?? '') : '');
  const time = (name: string): string | undefined => {
    const value = option(name);
    if (!value) return undefined;
    const at = Date.parse(value);
    if (!Number.isFinite(at)) throw new Error(`${name} is not a time: ${value}`);
    return new Date(at).toISOString();
  };
  if (what === 'help') return USAGE;
  const asOf = time('--as-of') ?? now.toISOString();
  const since = time('--since');
  const limit = option('--limit') ? Number(option('--limit')) : undefined;
  const symbol = option('--symbol').toUpperCase();
  const reader = IntelReader.open(directory);
  const head = { contract: CONTRACT, asOf, collectingSince: reader?.meta('collecting_since') ?? null };
  if (!reader) return { ...head, items: [], note: 'The collector has not run yet.' };
  try {
    switch (what) {
      case 'events': {
        const feed = reader.feed(
          {
            from: since,
            category: (option('--category') || 'all') as 'all',
            minImportance: Number(option('--min-importance')) || undefined,
            limit: limit ?? 100,
          },
          asOf,
          symbol
        );
        const items = feed.events
          // Whether a mail went out belongs to now, not to `asOf`.
          .map(({ mailedAt: _mailedAt, updatedAt, ...event }) => ({ ...event, visibleAt: updatedAt }));
        return { ...head, gaps: reader.gaps(since, asOf), items };
      }
      case 'event': {
        const event = reader.event(option('--id'), asOf);
        if (!event) return { ...head, items: [] };
        const { mailedAt: _mailedAt, ...rest } = event;
        return { ...head, items: [rest] };
      }
      case 'articles':
        return { ...head, gaps: reader.gaps(since, asOf), items: reader.articles({ asOf, since, symbol, limit }) };
      case 'reports':
        return {
          ...head,
          items: reader
            .reports(0, limit ?? 30)
            .filter((row) => row.visibleAt <= asOf && row.visibleAt >= (since ?? ''))
            .map((row) => {
              const { mail: _mail, ...report } = reader.report(row.date, asOf)!;
              return report;
            }),
        };
      case 'gaps':
        return { ...head, items: reader.gaps(since, asOf) };
      default:
        throw new Error('Unknown request: ' + what);
    }
  } finally {
    reader.close();
  }
}
