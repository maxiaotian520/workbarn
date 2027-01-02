/** Shared shapes of the Intelligence (情报) module: what the resident collector stores and the page shows. */

export const INTEL_CATEGORIES = ['ai', 'tech', 'science', 'dental', 'economy', 'world', 'business', 'cyber'] as const;

/** The points of a text a model wrote in lines, or as "- one. - two." run together; running text is one point. */
export function pointsOf(text: string): string[] {
  const body = text.trim();
  const bullets = /^[-•] /.test(body);
  return body
    .split(bullets ? /\s*\n\s*|(?<=[。！？；.!?;）)”"])\s+(?=[-•] )/ : /\s*\n\s*/)
    .map((point) => point.replace(/^[-•] /, '').trim())
    .filter(Boolean);
}

/** Most characters of one part of an item: an item is a brief, the rest is in the original. */
export const BRIEF = { summary: 140, take: 110, impact: 90, relevance: 90, change: 90 } as const;

/** The first whole sentences of a text that fit; a first sentence that is too long by itself is cut. */
export function briefOf(text: string, limit: number): string {
  const line = pointsOf(text).join(' ');
  if (line.length <= limit) return line;
  let brief = '';
  for (const sentence of line.split(/(?<=[。！？；!?][”"’」』）)]*)(?![”"’」』）)])|(?<=\.\s)/)) {
    if ((brief + sentence).length > limit) break;
    brief += sentence;
  }
  return brief.trim().replace(/；$/, '。') || line.slice(0, limit - 1) + '…';
}
export type IntelCategory = (typeof INTEL_CATEGORIES)[number];

/**
 * `verified`: a primary source, or two independent publishers, support it. `single`: one publisher so far.
 * `pending`: important, waiting for the check. `corrected`: a later version took something back.
 */
export type IntelStatus = 'verified' | 'single' | 'pending' | 'corrected';
export type IntelConfidence = 'high' | 'medium' | 'low';

/** One sentence that is in a source, with the sources (`IntelSource.id`) that say it. */
export type IntelFact = { text: string; sources: number[] };

/** One source of an event. `quote` is original text, never a translation. */
export type IntelSource = {
  id: number;
  url: string;
  publisher: string;
  title: string;
  quote: string;
  lang: string;
  official: boolean;
  /** ISO times; `publishedAt` is null when the source gives none. */
  publishedAt: string | null;
  firstSeenAt: string;
  /** The event version this source was added with. */
  version: number;
};

/** The deeper judgement behind an item, written after it: not facts, and no advice. */
export type IntelOutlook = { industry: string; market: string; future: string };

/** One immutable version of an event. A later version never changes an earlier one. */
export type IntelVersion = {
  version: number;
  /** `new`: first report; `update`: new facts; `correction`: an earlier statement was wrong. */
  kind: 'new' | 'update' | 'correction';
  /** When this version could first be read here (ISO). */
  visibleAt: string;
  /** When the analysis behind it was made; null when it was not analysed. */
  analysedAt: string | null;
  title: string;
  summary: string;
  whatChanged: string;
  facts: IntelFact[];
  /** Judgement about the facts, kept apart from them. */
  analysis: string;
  /** What may follow; a projection, not a fact. */
  projection: string;
  impact: string;
  counterEvidence: string;
  relevance: string;
  watch: string[];
  importance: number;
  status: IntelStatus;
  confidence: IntelConfidence | null;
  /** Null until it is written. */
  outlook: IntelOutlook | null;
  /** Minutes this reached us late because the computer slept or was offline; 0 when on time. */
  delayedMinutes: number;
};

/** A row of the live list: the newest version of one event. */
export type IntelEventRow = {
  id: string;
  category: IntelCategory;
  title: string;
  summary: string;
  importance: number;
  status: IntelStatus;
  direct: boolean;
  symbols: string[];
  industries: string[];
  firstVisibleAt: string;
  updatedAt: string;
  version: number;
  sourceCount: number;
  publishers: string[];
  delayedMinutes: number;
  /** When a mail about its newest version went out. */
  mailedAt: string | null;
};
export type IntelEventDetail = IntelEventRow & { versions: IntelVersion[]; sources: IntelSource[] };

export type IntelFeedQuery = {
  category?: IntelCategory | 'all';
  minImportance?: number;
  /** Words to find in titles, summaries and symbols. */
  text?: string;
  /** Only events that concern the user directly. */
  direct?: boolean;
  /** ISO bounds on the last update. */
  from?: string;
  to?: string;
  offset?: number;
  limit?: number;
};
export type IntelFeed = { events: IntelEventRow[]; total: number };

/** What the unfiltered page has put away under one category: older, or pushed down by newer events. */
export type IntelFolder = {
  category: IntelCategory;
  total: number;
  /** Events of importance 4 and above among them. */
  important: number;
  newestAt: string;
};
/** The page without a filter: the newest events in the open, the rest in folders until their time is up. */
export type IntelBoard = {
  events: IntelEventRow[];
  folders: IntelFolder[];
  /** Days an ordinary event stays on the page. */
  keepDays: number;
  /** The same for important events, those that concern the user, and those that were mailed. */
  keepImportantDays: number;
};

export type IntelReportItem = { eventId: string; title: string; what: string; why: string };
export type IntelReportSource = { publisher: string; title: string; url: string; publishedAt: string | null };
export type IntelReport = {
  /** Los Angeles calendar day, YYYY-MM-DD. */
  date: string;
  visibleAt: string;
  headline: string;
  items: IntelReportItem[];
  links: string;
  changes: string;
  relevance: string;
  tomorrow: string[];
  sources: IntelReportSource[];
  /** `model`: written by the model; `program`: put together by the program because no model answered. */
  writtenBy: 'model' | 'program';
  delayedMinutes: number;
  mail: IntelMail | null;
};
export type IntelReportRow = { date: string; headline: string; visibleAt: string; mailState: IntelMailState | null };

/**
 * `queued`: waits to be sent; `sending`: handed to Gmail, answer not known yet; `sent`; `failed`: tried again later;
 * `held`: stays on the page only (daily limit reached, or no permission).
 */
export type IntelMailState = 'queued' | 'sending' | 'sent' | 'failed' | 'held';
export type IntelMail = {
  key: string;
  kind: 'flash' | 'daily';
  subject: string;
  state: IntelMailState;
  createdAt: string;
  sentAt: string | null;
  error: string;
};

export type IntelSourceState = 'ok' | 'failing' | 'waiting' | 'off';
export type IntelSourceRow = {
  id: string;
  name: string;
  url: string;
  category: IntelCategory;
  official: boolean;
  /** `poll`: read every round; `push`: the source delivers by itself. */
  via: 'poll' | 'push';
  state: IntelSourceState;
  lastOkAt: string | null;
  lastNewAt: string | null;
  lastAttemptAt: string | null;
  fails: number;
  error: string;
  articles: number;
};
export type IntelRun = {
  startedAt: string;
  finishedAt: string | null;
  fetched: number;
  fresh: number;
  events: number;
  /** Minutes without collection before this round (sleep, no network, not running); 0 when on time. */
  gapMinutes: number;
  error: string;
};
/** The user's permission to mail without the confirmation dialog, as the mail gate reads it. */
export type IntelMailPermission = {
  account: string;
  from: string | null;
  expires: string;
  dailyLimit: number;
  sentToday: number;
  /** Mails without confirmation still possible for flash reports today. */
  flashLeft: number;
  active: boolean;
};
export type IntelStatusView = {
  /** `running`: the collector reported within the last minutes; `stopped`: it did not; `paused`: by the user. */
  collector: 'running' | 'stopped' | 'paused' | 'never';
  /** The user's switch, also while the collector itself is not running. */
  paused: boolean;
  heartbeatAt: string | null;
  /** The collector could not reach the network in the last round. */
  offline: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  nextReportAt: string;
  intervalMinutes: number;
  waitingArticles: number;
  events: number;
  articles: number;
  model: { role: 'triage' | 'search' | 'analysis' | 'outlook' | 'report'; used: number; limit: number }[];
  modelError: string;
  permission: IntelMailPermission | null;
  mails: IntelMail[];
  sources: IntelSourceRow[];
  runs: IntelRun[];
};

/** Requests of the page (`window.workbarnAPI.request('intelligence', { op, … })`) and their answers. */
export type IntelRequests = {
  feed: { payload: IntelFeedQuery; answer: IntelFeed };
  board: { payload: Record<string, never>; answer: IntelBoard };
  /** The events in one folder of the board. */
  folder: { payload: { category: IntelCategory; offset?: number; limit?: number }; answer: IntelFeed };
  event: { payload: { id: string }; answer: IntelEventDetail | null };
  reports: { payload: { offset?: number; limit?: number }; answer: IntelReportRow[] };
  report: { payload: { date: string }; answer: IntelReport | null };
  status: { payload: Record<string, never>; answer: IntelStatusView };
  /** Asks the collector for a round now. */
  refresh: { payload: Record<string, never>; answer: { ok: boolean } };
  pause: { payload: { paused: boolean }; answer: { ok: boolean } };
};
export type IntelOp = keyof IntelRequests;
