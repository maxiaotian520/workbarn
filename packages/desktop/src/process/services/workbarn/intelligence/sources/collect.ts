import path from 'node:path';
import fs from 'node:fs';
import type { IntelConfig } from '../config';
import type { IntelStore } from '../store/IntelStore';
import { CATALOG, type CatalogSource } from './catalog';
import {
  cyberSearchUrl,
  filingItem,
  parseCompanies,
  parseCurrentFilings,
  parseCyberSearch,
  parseSubmissions,
  wantedFiling,
  type Companies,
  type Filing,
} from './edgar';
import { fetchSource, isNetworkFailure, type Fetched } from './fetch';
import { parseKev, parseNewsLinks, parsePapers } from './other';
import { parseFeed, type RawItem } from './parse';

const HOUR = 3600_000;
/** An item this old when it first shows up is history, unless we were away when it came out. */
const FRESH_MS = 72 * HOUR;
const COMPANIES_MAX_AGE = 7 * 24 * HOUR;
const PARALLEL = 8;

export type Fetcher = (
  url: string,
  marks?: { etag?: string; lastModified?: string },
  limit?: number
) => Promise<Fetched>;
export type CollectResult = { fetched: number; fresh: number; failed: number; offline: boolean };

/** What an item becomes when it is stored, from the state of its source. */
export function placeItem(
  item: RawItem,
  context: { now: Date; startedAt: string | null; lastOkAt: string | null; intervalMinutes: number }
): { state: 'new' | 'history'; delayedMinutes: number } {
  // The first read of a source only fills the archive: nothing in it is news to report.
  if (!context.startedAt || !context.lastOkAt) return { state: 'history', delayedMinutes: 0 };
  const now = context.now.getTime();
  const lastOk = Date.parse(context.lastOkAt);
  const published = item.publishedAt ? Date.parse(item.publishedAt) : null;
  if (published !== null && published < Math.min(now - FRESH_MS, lastOk - 6 * HOUR))
    return { state: 'history', delayedMinutes: 0 };
  const away = now - lastOk > Math.max(2 * context.intervalMinutes, 45) * 60_000;
  if (!away) return { state: 'new', delayedMinutes: 0 };
  // We were away: late by the time since it came out, or, without a date, by the longest it can have waited.
  const since = published === null ? lastOk : Math.max(published, lastOk);
  return { state: 'new', delayedMinutes: Math.max(0, Math.round((now - since) / 60_000)) };
}

export class Collector {
  private companies: Companies | null = null;
  private companiesAt = 0;
  constructor(
    private readonly store: IntelStore,
    private readonly directory: string,
    private readonly config: () => IntelConfig,
    private readonly fetcher: Fetcher = fetchSource,
    private readonly catalog: CatalogSource[] = CATALOG
  ) {}

  /** Reads every source once. One source failing never stops the others. */
  async round(clock: () => Date): Promise<CollectResult> {
    const off = new Set(this.config().disabledSources);
    const queue = this.catalog.filter((source) => source.kind !== 'push' && !off.has(source.id));
    const total = queue.length;
    const result = { fetched: 0, fresh: 0, failed: 0, offline: false };
    let unreachable = 0;
    const failures: { id: string; error: unknown }[] = [];
    const next = async (): Promise<void> => {
      for (let source = queue.shift(); source; source = queue.shift()) {
        try {
          const { items, etag, lastModified } = await this.read(source, clock());
          result.fetched++;
          result.fresh += this.keep(source, items, clock(), { etag, lastModified });
        } catch (error) {
          result.failed++;
          if (isNetworkFailure(error)) unreachable++;
          failures.push({ id: source.id, error });
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, next));
    result.offline = total > 0 && result.fetched === 0 && unreachable >= Math.ceil(total / 2);
    // Without a connection no source is at fault: their state stays, and the next good round knows how long we were away.
    if (!result.offline)
      for (const { id, error } of failures)
        this.store.sourceFailed(id, clock().toISOString(), error instanceof Error ? describe(error) : String(error));
    return result;
  }

  private async read(
    source: CatalogSource,
    now: Date
  ): Promise<{ items: RawItem[]; etag?: string; lastModified?: string }> {
    const state = this.store.source(source.id);
    if (source.kind === 'sec') return { items: await this.filings(state.last_ok_at, now) };
    const answer = await this.fetcher(source.url, { etag: state.etag, lastModified: state.last_modified });
    if (answer.status === 'same') return { items: [] };
    const items =
      source.kind === 'kev'
        ? parseKev(answer.body)
        : source.kind === 'papers'
          ? parsePapers(answer.body)
          : source.kind === 'links'
            ? parseNewsLinks(answer.body, source.url)
            : parseFeed(answer.body, source.url);
    return { items, etag: answer.etag, lastModified: answer.lastModified };
  }

  private keep(
    source: CatalogSource,
    items: RawItem[],
    now: Date,
    marks: { etag?: string; lastModified?: string }
  ): number {
    const state = this.store.source(source.id);
    let fresh = 0;
    for (const item of items) {
      const place = placeItem(item, {
        now,
        startedAt: state.started_at,
        lastOkAt: state.last_ok_at,
        intervalMinutes: this.config().intervalMinutes,
      });
      const skip = place.state === 'new' && source.only && !source.only.test(item.title + ' ' + item.excerpt);
      const added = this.store.addArticle(source.id, item, {
        now: now.toISOString(),
        via: 'poll',
        state: skip ? 'skipped' : place.state,
        delayedMinutes: place.delayedMinutes,
      });
      if (added === 'new' && place.state === 'new' && !skip) fresh++;
    }
    this.store.sourceOk(source.id, now.toISOString(), { ...marks, fresh: fresh > 0 });
    return fresh;
  }

  private async text(url: string, limit?: number): Promise<string> {
    const answer = await this.fetcher(url, {}, limit);
    if (answer.status !== 'ok') throw new Error('No answer.');
    return answer.body;
  }

  private async companyList(now: Date): Promise<Companies> {
    if (this.companies && now.getTime() - this.companiesAt < COMPANIES_MAX_AGE) return this.companies;
    const file = path.join(this.directory, 'sec-companies.json');
    const cached = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
    if (now.getTime() - cached > COMPANIES_MAX_AGE) {
      try {
        const body = await this.text('https://www.sec.gov/files/company_tickers.json');
        parseCompanies(body);
        fs.writeFileSync(file, body);
      } catch (error) {
        // An old list still names nearly every company.
        if (!cached) throw error;
      }
    }
    this.companiesAt = now.getTime();
    this.companies = parseCompanies(fs.readFileSync(file, 'utf8'));
    return this.companies;
  }

  /**
   * New 8-K filings. The current list holds a few hundred; when it does not reach back to the last good read, the
   * followed companies' own lists and the search for cyber incidents fill the gap.
   */
  private async filings(lastOkAt: string | null, now: Date): Promise<RawItem[]> {
    const companies = await this.companyList(now);
    const followed = new Set(
      this.config()
        .symbols.map((symbol) => companies.cikOf.get(symbol))
        .filter((cik): cik is number => cik !== undefined)
    );
    const url = CATALOG.find((source) => source.kind === 'sec')!.url;
    const found = new Map<string, Filing>();
    const since = lastOkAt ? Date.parse(lastOkAt) - HOUR : now.getTime();
    let reached = !lastOkAt;
    for (let start = 0; start < 500; start += 100) {
      const page = parseCurrentFilings(await this.text(start ? `${url}&start=${start}` : url));
      for (const filing of page) if (wantedFiling(filing, followed)) found.set(filing.accession, filing);
      const oldest = page.at(-1)?.filedAt;
      if (oldest && Date.parse(oldest) < since) reached = true;
      if (reached || page.length < 100) break;
    }
    if (!reached) {
      const from = new Date(since).toISOString();
      const day = (date: Date): string => date.toISOString().slice(0, 10);
      const search = parseCyberSearch(
        await this.text(cyberSearchUrl(from.slice(0, 10), day(new Date(now.getTime() + 24 * HOUR))))
      );
      for (const filing of search) found.set(filing.accession, filing);
      for (const cik of followed) {
        const id = String(cik).padStart(10, '0');
        const list = parseSubmissions(await this.text(`https://data.sec.gov/submissions/CIK${id}.json`), from);
        for (const filing of list) found.set(filing.accession, filing);
        // The SEC asks for at most ten requests a second.
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    }
    return [...found.values()].map((filing) => filingItem(filing, companies.symbolsOf));
  }
}

const describe = (error: Error): string => {
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  return error.message + (cause ? ` (${cause.code ?? cause.message ?? ''})` : '');
};
