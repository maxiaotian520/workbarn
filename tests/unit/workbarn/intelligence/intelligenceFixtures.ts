import { vi } from 'vitest';
import type {
  IntelBoard,
  IntelEventDetail,
  IntelEventRow,
  IntelFeedQuery,
  IntelReport,
  IntelReportRow,
  IntelStatusView,
  IntelVersion,
} from '@/common/types/intelligence';

export const row = (id: string, patch: Partial<IntelEventRow> = {}): IntelEventRow => ({
  id,
  category: 'tech',
  title: `Title ${id}`,
  summary: `Summary ${id}`,
  importance: 3,
  status: 'verified',
  direct: false,
  symbols: ['ACME'],
  industries: [],
  firstVisibleAt: '2026-12-29T10:00:00.000Z',
  updatedAt: '2026-12-29T12:00:00.000Z',
  version: 1,
  sourceCount: 2,
  publishers: ['Agency', 'Paper'],
  delayedMinutes: 0,
  mailedAt: null,
  ...patch,
});

export const version = (number: number, patch: Partial<IntelVersion> = {}): IntelVersion => ({
  version: number,
  kind: number === 1 ? 'new' : 'update',
  visibleAt: `2026-12-29T1${number}:00:00.000Z`,
  analysedAt: `2026-12-29T1${number}:00:00.000Z`,
  title: `Title of version ${number}`,
  summary: `Summary of version ${number}`,
  whatChanged: number === 1 ? '' : `Change of version ${number}`,
  facts: [{ text: `Fact of version ${number}`, sources: [71] }],
  analysis: `Analysis of version ${number}`,
  projection: `Projection of version ${number}`,
  impact: '',
  counterEvidence: '',
  relevance: '',
  watch: [],
  importance: 4,
  status: 'verified',
  confidence: 'medium',
  outlook: { industry: `Industry ${number}`, market: `Market ${number}`, future: `Future ${number}` },
  delayedMinutes: 0,
  ...patch,
});

export const detail = (id: string, patch: Partial<IntelEventDetail> = {}): IntelEventDetail => ({
  ...row(id),
  versions: [version(1), version(2)],
  sources: [
    {
      id: 71,
      url: 'https://agency.example/a',
      publisher: 'Agency',
      title: '<b>Original</b> title',
      quote: '<img src=x onerror=alert(1)> **quoted**',
      lang: 'en',
      official: true,
      publishedAt: '2026-12-29T09:00:00.000Z',
      firstSeenAt: '2026-12-29T10:00:00.000Z',
      version: 1,
    },
    {
      id: 72,
      url: 'javascript:alert(1)',
      publisher: 'Trap',
      title: 'Bad link',
      quote: '',
      lang: 'en',
      official: false,
      publishedAt: null,
      firstSeenAt: '2026-12-29T11:00:00.000Z',
      version: 2,
    },
  ],
  ...patch,
});

export const status = (patch: Partial<IntelStatusView> = {}): IntelStatusView => ({
  collector: 'running',
  paused: false,
  heartbeatAt: '2026-12-30T10:00:00.000Z',
  offline: false,
  lastRunAt: '2026-12-30T10:00:00.000Z',
  nextRunAt: '2026-12-30T10:15:00.000Z',
  nextReportAt: '2026-12-31T05:00:00.000Z',
  intervalMinutes: 15,
  waitingArticles: 7,
  events: 2,
  articles: 1200,
  model: [{ role: 'triage', used: 10, limit: 10 }],
  modelError: '',
  permission: null,
  mails: [],
  sources: [],
  runs: [],
  ...patch,
});

export const report = (patch: Partial<IntelReport> = {}): IntelReport => ({
  date: '2026-12-29',
  visibleAt: '2026-12-30T05:00:00.000Z',
  headline: 'Headline of the day',
  items: [{ eventId: 'b', title: 'Item one', what: 'What happened', why: 'Because' }],
  links: 'Trend text',
  changes: '',
  relevance: '',
  tomorrow: ['Watch this'],
  sources: [{ publisher: 'Agency', title: 'Origin', url: 'https://agency.example/a', publishedAt: null }],
  writtenBy: 'model',
  delayedMinutes: 0,
  mail: null,
  ...patch,
});

export type Backend = {
  /** Answers a filter, and gives the open events of the board. */
  feed: (query: IntelFeedQuery) => { events: IntelEventRow[]; total: number };
  folders: IntelBoard['folders'];
  folder: (query: IntelFeedQuery) => { events: IntelEventRow[]; total: number };
  event: (id: string) => IntelEventDetail | null;
  reports: IntelReportRow[];
  report: IntelReport | null;
  status: IntelStatusView;
  answerOk: boolean;
};

type Payload = { op: string; id?: string } & IntelFeedQuery;

/** Installs a desktop API that answers like the Intelligence module; `calls(op)` lists what was asked. */
export function installBackend(patch: Partial<Backend> = {}) {
  const backend: Backend = {
    feed: () => ({ events: [row('a'), row('b')], total: 2 }),
    folders: [],
    folder: () => ({ events: [], total: 0 }),
    event: (id) => detail(id),
    reports: [{ date: '2026-12-29', headline: 'Headline of the day', visibleAt: '', mailState: 'sent' }],
    report: report(),
    status: status(),
    answerOk: true,
    ...patch,
  };
  const request = vi.fn(async (_action: string, payload?: Record<string, unknown>): Promise<unknown> => {
    const { op, ...query } = payload as Payload;
    if (op === 'feed') return backend.feed(query);
    if (op === 'board')
      return { events: backend.feed({}).events, folders: backend.folders, keepDays: 30, keepImportantDays: 180 };
    if (op === 'folder') return backend.folder(query);
    if (op === 'event') return backend.event(query.id ?? '');
    if (op === 'reports') return backend.reports;
    if (op === 'report') return backend.report;
    if (op === 'status') return backend.status;
    return { ok: backend.answerOk };
  });
  window.workbarnAPI = { request } as unknown as typeof window.workbarnAPI;
  const calls = (op: string): Payload[] =>
    request.mock.calls.map(([, payload]) => payload as Payload).filter((payload) => payload.op === op);
  return { backend, request, calls };
}
