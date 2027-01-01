import { useCallback } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import type {
  IntelBoard,
  IntelCategory,
  IntelEventDetail,
  IntelEventRow,
  IntelFeed,
  IntelFeedQuery,
  IntelReport,
  IntelReportRow,
  IntelStatusView,
} from '@/common/types/intelligence';
import { hasIntelApi, requestIntel } from './api';

/** The page and the sidebar number re-read the stored data this often; the collector works by itself. */
export const REFRESH_MS = 60_000;
export const FEED_PAGE = 50;
export const REPORTS_PAGE = 30;
/** Events of this importance and above count as important (filter and sidebar number). */
export const IMPORTANT = 4;

const LAST_SEEN_KEY = 'workbarn.intelligence.lastSeen';
const BADGE_KEY = 'workbarn.intelligence.badge';
const POLL = { refreshInterval: REFRESH_MS, refreshWhenHidden: false, revalidateOnFocus: true } as const;

export type IntelRange = 'today' | 'week' | 'month' | 'all';
export type FeedFilter = {
  category: IntelCategory | 'all';
  important: boolean;
  direct: boolean;
  text: string;
  range: IntelRange;
};
export const NO_FILTER: FeedFilter = { category: 'all', important: false, direct: false, text: '', range: 'all' };

const DAY_MS = 24 * 60 * 60_000;

/** Start of a time range as ISO; "today" begins at midnight of the user's own time zone. */
export function rangeStart(range: IntelRange, now = new Date()): string | undefined {
  if (range === 'all') return undefined;
  if (range === 'today') return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  return new Date(now.getTime() - (range === 'week' ? 7 : 30) * DAY_MS).toISOString();
}

export function feedQuery(filter: FeedFilter): IntelFeedQuery {
  const from = rangeStart(filter.range);
  return {
    category: filter.category,
    ...(filter.important ? { minImportance: IMPORTANT } : {}),
    ...(filter.direct ? { direct: true } : {}),
    ...(filter.text ? { text: filter.text } : {}),
    ...(from ? { from } : {}),
  };
}

const pageIndexes = (pages: number): number[] => Array.from({ length: pages }, (_, index) => index);

export type LoadedFeed = {
  /** The filter these rows answer, so rows of the previous filter are never taken for the current one. */
  filterKey: string;
  pages: number;
  /** When the request started (ISO): everything updated later has not been on screen yet. */
  fetchedAt: string;
  events: IntelEventRow[];
  total: number;
  /** Only without a filter: what is put away in folders. Absent when a filter is on. */
  board?: Omit<IntelBoard, 'events'>;
};

export const filterKeyOf = (filter: FeedFilter): string => JSON.stringify(filter);

/** Reads all loaded pages again, so a refresh keeps the rows that "load more" added. */
async function loadPages(
  pages: number,
  read: (page: { offset: number; limit: number }) => Promise<IntelFeed>
): Promise<IntelFeed> {
  const answers = await Promise.all(
    pageIndexes(pages).map((page) => read({ offset: page * FEED_PAGE, limit: FEED_PAGE }))
  );
  // A row that moved between two pages while they were read comes twice.
  const events = new Map<string, IntelEventRow>();
  for (const row of answers.flatMap((answer) => answer.events)) if (!events.has(row.id)) events.set(row.id, row);
  return { events: [...events.values()], total: answers[0].total };
}

/** Without a filter the newest events and the folders; with one everything that matches, wherever it is put away. */
async function loadFeed(filter: FeedFilter, pages: number): Promise<LoadedFeed> {
  const fetchedAt = new Date().toISOString();
  const filterKey = filterKeyOf(filter);
  if (filterKey === filterKeyOf(NO_FILTER)) {
    const { events, ...board } = await requestIntel('board', {});
    return { filterKey, pages, fetchedAt, events, total: events.length, board };
  }
  const query = feedQuery(filter);
  return {
    filterKey,
    pages,
    fetchedAt,
    ...(await loadPages(pages, (page) => requestIntel('feed', { ...query, ...page }))),
  };
}

/** One folder's events, read only while the folder is open. */
export const useIntelFolder = (category: IntelCategory, pages: number) =>
  useSWR<IntelFeed, Error>(
    ['workbarn.intelligence.folder', category, pages],
    () => loadPages(pages, (page) => requestIntel('folder', { category, ...page })),
    { ...POLL, keepPreviousData: true }
  );

export const useIntelFeed = (filter: FeedFilter, pages: number) =>
  useSWR<LoadedFeed, Error>(['workbarn.intelligence.feed', filterKeyOf(filter), pages], () => loadFeed(filter, pages), {
    ...POLL,
    keepPreviousData: true,
  });

export const useIntelEvent = (id: string) =>
  useSWR<IntelEventDetail | null, Error>(
    ['workbarn.intelligence.event', id],
    () => requestIntel('event', { id }),
    POLL
  );

export type LoadedReports = { rows: IntelReportRow[]; pages: number; more: boolean };

export const useIntelReports = (pages: number) =>
  useSWR<LoadedReports, Error>(
    ['workbarn.intelligence.reports', pages],
    async () => {
      const answers = await Promise.all(
        pageIndexes(pages).map((page) => requestIntel('reports', { offset: page * REPORTS_PAGE, limit: REPORTS_PAGE }))
      );
      const rows = new Map(answers.flat().map((row) => [row.date, row]));
      return { rows: [...rows.values()], pages, more: (answers.at(-1)?.length ?? 0) >= REPORTS_PAGE };
    },
    { ...POLL, keepPreviousData: true }
  );

export const useIntelReport = (date: string | null) =>
  useSWR<IntelReport | null, Error>(
    date ? ['workbarn.intelligence.report', date] : null,
    () => requestIntel('report', { date: date as string }),
    POLL
  );

export const useIntelStatus = () =>
  useSWR<IntelStatusView, Error>('workbarn.intelligence.status', () => requestIntel('status', {}), POLL);

function readLastSeen(): string | null {
  try {
    return localStorage.getItem(LAST_SEEN_KEY);
  } catch {
    return null;
  }
}

/** Remembers up to when the user has seen the events, and clears the sidebar number. */
export function useMarkIntelSeen(): (seenAt: string) => void {
  const { mutate } = useSWRConfig();
  return useCallback(
    (seenAt: string) => {
      const last = readLastSeen();
      if (last && last >= seenAt) return;
      try {
        localStorage.setItem(LAST_SEEN_KEY, seenAt);
      } catch {
        return; // Without storage there is no "last visit", and so no number to clear.
      }
      void mutate(BADGE_KEY, 0, { revalidate: false });
    },
    [mutate]
  );
}

/**
 * Important events that appeared or changed since the page was last open. Zero before the first visit; errors are
 * silent, because the page itself shows them.
 */
export function useIntelBadge(): number {
  const { data } = useSWR<number, Error>(
    hasIntelApi() ? BADGE_KEY : null,
    async () => {
      const from = readLastSeen();
      if (!from) return 0;
      const feed = await requestIntel('feed', { minImportance: IMPORTANT, from, offset: 0, limit: 1 });
      return feed?.total ?? 0;
    },
    { ...POLL, shouldRetryOnError: false, isPaused: () => document.visibilityState === 'hidden' }
  );
  return data ?? 0;
}
