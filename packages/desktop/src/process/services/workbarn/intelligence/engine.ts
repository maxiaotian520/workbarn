import { createHash } from 'node:crypto';
import type { IntelStatus } from '@/common/types/intelligence';
import { analyseEvent, searchEvidence, type Analysis, type OpenPage } from './analysis/deep';
import { isVerified, type Evidence } from './analysis/evidence';
import { plainReport, writeReport, type DailyEvent } from './analysis/daily';
import type { ModelAnswer, ModelCall } from './analysis/model';
import { OUTLOOK_BATCH, writeOutlooks } from './analysis/outlook';
import { BATCH, triage, type KnownEvent, type Sorted } from './analysis/triage';
import { dayOf, lastReport } from './clock';
import type { IntelConfig, ModelRole } from './config';
import { readPermission } from './mail/gate';
import { dailyMail, flashMail, type FlashEvent } from './mail/render';
import { deliver, FLASH_LIMIT, limitOf, type OpenMail } from './mail/sender';
import { sourceById } from './sources/catalog';
import type { CollectResult } from './sources/collect';
import { filingDocuments } from './sources/edgar';
import { urlKey } from './sources/keys';
import { isUrgent, type PushEvent } from './sources/push';
import type { ArticleRow, IntelStore, VersionInput, VersionRow } from './store/IntelStore';
import { versionOf, type IntelReader } from './store/reader';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** From this importance on an event is checked, analysed and mailed. */
const MAJOR = 4;
/** Batches sorted and events analysed in one round: a long absence is worked off over several rounds. */
const BATCHES_A_ROUND = 6;
const ANALYSES_A_ROUND = 5;
/** When an event that lacks a second source is looked at again. */
const CHECK_AGAIN = [20 * MINUTE, 60 * MINUTE, 3 * 60 * MINUTE];
/** After this many failed model calls in a row the model is left alone for an hour. */
const MODEL_FAILURES = 3;
/** The evening report is still sent until this long after its time (the computer was off at eight). */
const REPORT_LATE_MS = 16 * 60 * MINUTE;
/** Outlooks are written for events this young; ordinary ones are collected for a while, so one call serves several. */
const OUTLOOK_AGE_MS = 2 * DAY;
const OUTLOOK_EVERY_MS = 45 * MINUTE;
const OUTLOOK_SOON_MS = 5 * MINUTE;
/** One event is analysed anew at most this often; what comes in between is judged together. */
const SAME_EVENT_MS = 40 * MINUTE;

export type EngineDeps = {
  store: IntelStore;
  /** The same database, opened read-only. */
  reader: () => IntelReader;
  config: () => IntelConfig;
  collect: (clock: () => Date) => Promise<CollectResult>;
  model: ModelCall;
  /** Reads one outside page: guarded address, readable text only. */
  open: OpenPage;
  /** Raw HTML of a filing's index page on sec.gov. */
  openFiling: (url: string) => Promise<string>;
  openMail: OpenMail;
  platformData: string;
  now: () => Date;
  log: (line: string) => void;
};

class BudgetSpent extends Error {}
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * An article that retells what happened days before it was written is no flash report: it is shown, not mailed.
 * Measured against the article and not against now, so what an absence delayed still goes out.
 */
function isOldStory(latestOn: string, articles: ArticleRow[]): boolean {
  const happened = Date.parse(latestOn + 'T23:59:59Z');
  const written = Math.max(...articles.map((article) => Date.parse(article.published_at ?? article.first_seen_at)));
  return written - happened > DAY;
}

/** Collects, sorts, checks, writes and mails. One step runs at a time; every step continues after a restart. */
export class IntelEngine {
  private busy = false;
  private urgentAt: number | null = null;
  /** After an absence everything goes into one mail at the end of the round. */
  private merging = false;
  constructor(private readonly deps: EngineDeps) {}
  private get store(): IntelStore {
    return this.deps.store;
  }
  private iso(): string {
    return this.deps.now().toISOString();
  }

  /** Called every half minute by the worker: does whatever is due. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      this.store.setMeta('heartbeat', this.iso());
      if (this.store.meta('paused') === '1') return;
      const now = this.deps.now().getTime();
      const asked = this.store.takeRequests('refresh') > 0;
      const next = Date.parse(this.store.meta('next_run') ?? '') || 0;
      if (asked || now >= next) await this.round();
      else if (this.urgentAt !== null && now >= this.urgentAt) {
        this.urgentAt = null;
        await this.sortWaiting();
      }
      await this.reportWhenDue();
      await this.sendMail();
      await this.addOutlooks();
    } finally {
      this.busy = false;
    }
  }

  /** A post from the push stream. Urgent ones are sorted within a minute or two, the rest with the next round. */
  receive(event: PushEvent): void {
    const now = this.deps.now();
    const age = now.getTime() - Date.parse(event.item.publishedAt ?? this.iso());
    const added = this.store.addArticle(
      'wire-push',
      { ...event.item, title: event.item.title },
      {
        now: now.toISOString(),
        via: 'push',
        state: this.store.source('wire-push').started_at ? 'new' : 'history',
        delayedMinutes: age > 45 * MINUTE ? Math.round(age / MINUTE) : 0,
      }
    );
    this.store.setCursor('wire-push', String(event.cursor));
    this.store.sourceOk('wire-push', now.toISOString(), { fresh: added === 'new' });
    if (added === 'new' && isUrgent(event.item) && this.urgentAt === null) {
      const last = Date.parse(this.store.meta('last_sort') ?? '') || 0;
      this.urgentAt = Math.max(now.getTime() + MINUTE, last + 4 * MINUTE);
    }
  }

  async round(): Promise<void> {
    const { now, config, log } = this.deps;
    const started = now();
    const every = config().intervalMinutes * MINUTE;
    const lastGood = Date.parse(this.store.meta('last_good_round') ?? '');
    const away = Number.isFinite(lastGood) ? started.getTime() - lastGood : 0;
    const gapMinutes = away > Math.max(2 * every, 45 * MINUTE) ? Math.round(away / MINUTE) : 0;
    const run = this.store.startRun(started.toISOString(), gapMinutes);
    this.store.setMeta('next_run', new Date(started.getTime() + every).toISOString());
    let collected: CollectResult = { fetched: 0, fresh: 0, failed: 0, offline: false };
    let events = 0;
    let error = '';
    try {
      collected = await this.deps.collect(now);
      if (collected.offline) {
        error = 'offline';
        // Without a connection a quick look every few minutes finds the moment it returns.
        this.store.setMeta('next_run', new Date(now().getTime() + 3 * MINUTE).toISOString());
      } else {
        this.store.setMeta('last_good_round', now().toISOString());
        if (!this.store.meta('collecting_since')) this.store.setMeta('collecting_since', now().toISOString());
        this.merging = gapMinutes > 0;
        events = await this.sortWaiting();
        events += await this.checkAgain();
      }
      const day = dayOf(now(), 'UTC');
      if (this.store.meta('pruned') !== day) {
        this.store.prune(new Date(now().getTime() - 90 * DAY).toISOString());
        this.store.setMeta('pruned', day);
      }
    } catch (failure) {
      error = message(failure);
      log('round failed: ' + error);
    } finally {
      this.merging = false;
    }
    this.store.finishRun(run, {
      now: now().toISOString(),
      fetched: collected.fetched,
      fresh: collected.fresh,
      events,
      offline: collected.offline,
      error,
    });
    log(
      `round: ${collected.fetched} sources, ${collected.fresh} new, ${events} event versions` +
        (error ? `, ${error}` : '')
    );
  }

  /** One model call within the day's budget, recorded with what it used. */
  private readonly model: ModelCall = async (role, instructions, input, schema): Promise<ModelAnswer> => {
    const { now, config } = this.deps;
    const day = dayOf(now(), config().timeZone);
    if (!this.modelFree(role))
      throw new BudgetSpent(`The daily number of ${role} calls is used up, or the model is resting.`);
    const at = now();
    try {
      const answer = await this.deps.model(role, instructions, input, schema);
      this.store.recordCall({
        at: at.toISOString(),
        day,
        role,
        ok: true,
        input: answer.input,
        output: answer.output,
        ms: now().getTime() - at.getTime(),
      });
      this.store.setMeta('model_failures', '0');
      this.store.setMeta('model_error', '');
      return answer;
    } catch (error) {
      this.store.recordCall({
        at: at.toISOString(),
        day,
        role,
        ok: false,
        input: 0,
        output: 0,
        ms: now().getTime() - at.getTime(),
        error: message(error),
      });
      this.store.setMeta('model_error', message(error).slice(0, 300));
      // The outlook is an extra: when it fails, sorting and checking news must not pause for it.
      if (role === 'outlook') throw error;
      const failures = Number(this.store.meta('model_failures') ?? 0) + 1;
      this.store.setMeta('model_failures', String(failures));
      if (failures >= MODEL_FAILURES)
        this.store.setMeta('model_rest_until', new Date(now().getTime() + 60 * MINUTE).toISOString());
      throw error;
    }
  };
  private modelFree(role: ModelRole): boolean {
    const { now, config } = this.deps;
    if ((this.store.meta('model_rest_until') ?? '') > now().toISOString()) return false;
    return this.store.callsToday(dayOf(now(), config().timeZone), role) < config().limits[role];
  }

  /** Sorts what waits. Returns how many event versions came out of it. */
  async sortWaiting(): Promise<number> {
    this.store.setMeta('last_sort', this.iso());
    let versions = 0;
    let analyses = 0;
    for (let batch = 0; batch < BATCHES_A_ROUND; batch++) {
      const waiting = this.store.waiting(BATCH).filter((article) => !this.attachCopy(article));
      if (!waiting.length) {
        if (this.store.waitingCount()) continue;
        break;
      }
      if (!this.modelFree('triage')) break;
      const known = this.store
        .recentEvents(new Date(this.deps.now().getTime() - 14 * DAY).toISOString(), 80)
        .map((event): KnownEvent => ({ id: event.event_id, title: event.title, summary: event.summary }));
      let sorted: Sorted[];
      try {
        ({ sorted } = await triage(this.model, waiting, known, this.deps.config().profile));
      } catch (error) {
        // The articles keep waiting; nothing is lost.
        this.deps.log('sorting failed: ' + message(error));
        break;
      }
      const groups = new Map<string, Sorted[]>();
      for (const item of sorted) groups.set(item.event, [...(groups.get(item.event) ?? []), item]);
      const kept = new Set(sorted.map((item) => item.article.id));
      for (const article of waiting) if (!kept.has(article.id)) this.store.setArticle(article.id, 'minor');
      const weight = (group: Sorted[]): number =>
        Math.max(...group.map((item) => item.importance + (item.direct ? 1 : 0)));
      for (const group of [...groups.values()].toSorted((a, b) => weight(b) - weight(a))) {
        const outcome = await this.take(group, analyses < ANALYSES_A_ROUND);
        if (outcome.analysed) analyses++;
        if (!outcome.version) continue;
        versions++;
        if (!this.merging) await this.sendMail();
      }
    }
    return versions;
  }

  /** A syndicated copy of an article already sorted needs no model. */
  private attachCopy(article: ArticleRow): boolean {
    const since = new Date(this.deps.now().getTime() - 5 * DAY).toISOString();
    const same = this.store.sameTitle(article, since);
    if (!same) return false;
    if (same.state !== 'event' || !same.event_id) {
      this.store.setArticle(article.id, 'minor');
      return true;
    }
    this.attach(same.event_id, [article]);
    return true;
  }
  private attach(eventId: string, articles: ArticleRow[]): void {
    const version = this.store.latest(eventId)?.version ?? 1;
    for (const article of articles) {
      const { text: _text, ...source } = evidenceOf(article);
      this.store.addSource(eventId, version, { ...source, quote: article.title }, this.iso());
      this.store.setArticle(article.id, 'event', eventId);
    }
  }

  /** Turns the articles about one event into a new event, a new version, or just further sources. */
  private async take(group: Sorted[], mayAnalyse: boolean): Promise<{ version: boolean; analysed: boolean }> {
    const lead = group.toSorted((a, b) => b.importance - a.importance)[0];
    const articles = group.map((item) => item.article);
    const known = this.store.event(lead.event) ? this.store.latest(lead.event) : undefined;
    const importance = lead.importance;
    const direct = group.some((item) => item.direct);
    if (known && !group.some((item) => item.addsFact) && importance <= known.importance) {
      this.attach(known.event_id, articles);
      return { version: false, analysed: false };
    }
    const eventId = known?.event_id ?? this.store.newEventId(this.iso());
    const major = importance >= MAJOR || direct || (known?.importance ?? 0) >= MAJOR;
    if (known?.analysed_at && known.importance >= MAJOR) {
      const again = Date.parse(known.analysed_at) + SAME_EVENT_MS;
      if (this.deps.now().getTime() < again) {
        this.attach(eventId, articles);
        this.store.setCheck(eventId, this.store.event(eventId)!.checks, new Date(again).toISOString());
        return { version: false, analysed: false };
      }
    }
    if (major && mayAnalyse && this.modelFree('analysis')) {
      try {
        return { version: await this.analyse(eventId, lead, articles, known), analysed: true };
      } catch (error) {
        this.deps.log(`analysis of ${eventId} failed: ${message(error)}`);
      }
    }
    // Listed with what the source itself says; major ones wait for their check.
    const status: IntelStatus = major ? 'pending' : isVerified(articles.map(evidenceOf)) ? 'verified' : 'single';
    this.store.addVersion(
      eventId,
      lead.category,
      {
        kind: known ? 'update' : 'new',
        analysedAt: null,
        title: lead.title,
        summary: lead.summary,
        whatChanged: known ? lead.summary : '',
        facts: lead.summary ? [{ text: lead.summary, sources: [articles.indexOf(lead.article)] }] : [],
        analysis: lead.take,
        projection: '',
        impact: lead.impact,
        counterEvidence: '',
        relevance: '',
        watch: [],
        confidence: null,
        importance,
        status,
        direct,
        symbols: symbolsOf(articles),
        industries: [],
        mail: false,
        delayedMinutes: Math.max(...articles.map((article) => article.delayed_minutes)),
      },
      articles.map((article) => {
        const { text: _text, ...source } = evidenceOf(article);
        return { ...source, quote: (article.excerpt || article.title).slice(0, 300) };
      }),
      this.iso()
    );
    for (const article of articles) this.store.setArticle(article.id, 'event', eventId);
    if (major) this.store.setCheck(eventId, 0, new Date(this.deps.now().getTime() + CHECK_AGAIN[0]).toISOString());
    return { version: true, analysed: false };
  }

  /** Reads the sources in full, looks for independent ones, judges, and stores a version when there is news in it. */
  private async analyse(
    eventId: string,
    lead: Pick<Sorted, 'category' | 'title' | 'importance' | 'direct'>,
    articles: ArticleRow[],
    known: VersionRow | undefined
  ): Promise<boolean> {
    const { now, config, log } = this.deps;
    const evidence = await Promise.all(
      articles
        .toSorted((a, b) => Number(evidenceOf(b).official) - Number(evidenceOf(a).official))
        .slice(0, 5)
        .map((article) => this.read(article))
    );
    if (this.modelFree('search')) {
      try {
        const found = await searchEvidence(
          this.model,
          {
            title: articles[0].title,
            originals: articles.slice(0, 3).map((article) => article.title + '\n' + article.excerpt.slice(0, 300)),
          },
          new Set(evidence.map((item) => urlKey(item.url))),
          this.deps.open,
          this.iso()
        );
        const have = new Set(evidence.map((item) => urlKey(item.url)));
        for (const item of found.evidence)
          if (!have.has(urlKey(item.url)) && evidence.length < 9) {
            have.add(urlKey(item.url));
            evidence.push(item);
          }
      } catch (error) {
        // Judged on what is there; without a second source it stays marked as such.
        log(`search for ${eventId} failed: ${message(error)}`);
      }
    }
    const { analysis } = await analyseEvent(this.model, evidence, earlierText(known), config().profile);
    const worthIt = !known || analysis.newFacts || analysis.corrects || confirms(known, analysis);
    if (!worthIt) {
      this.attach(eventId, articles);
      this.recheck(eventId, analysis.status, analysis.importance);
      return false;
    }
    const used = [...analysis.quotes.keys()];
    const position = new Map(used.map((index, at) => [index, at]));
    const direct = analysis.direct;
    const kind: VersionInput['kind'] = !known ? 'new' : analysis.corrects ? 'correction' : 'update';
    this.store.addVersion(
      eventId,
      lead.category,
      {
        ...analysis,
        // Parts of the longer form that older versions still have.
        projection: '',
        counterEvidence: '',
        watch: [],
        kind,
        analysedAt: this.iso(),
        whatChanged:
          known && !analysis.whatChanged && confirms(known, analysis)
            ? '已经由更多独立来源证实。'
            : analysis.whatChanged,
        facts: analysis.facts.map((fact) => ({
          text: fact.text,
          sources: fact.sources.map((index) => position.get(index)!),
        })),
        symbols: [...new Set([...symbolsOf(articles), ...analysis.symbols])],
        status: kind === 'correction' && analysis.status === 'verified' ? 'corrected' : analysis.status,
        delayedMinutes: Math.max(...articles.map((article) => article.delayed_minutes)),
        direct,
        mail:
          analysis.status === 'verified' &&
          (!known || confirms(known, analysis) || analysis.changeVerified) &&
          (analysis.importance >= MAJOR || (direct && analysis.importance >= 3)) &&
          !isOldStory(analysis.latestOn, articles),
      },
      used.map((index) => {
        const { text: _text, ...source } = evidence[index];
        return { ...source, quote: analysis.quotes.get(index)! };
      }),
      this.iso()
    );
    for (const article of articles) this.store.setArticle(article.id, 'event', eventId);
    this.recheck(eventId, analysis.status, analysis.importance);
    return true;
  }
  private recheck(eventId: string, status: Analysis['status'], importance: number): void {
    const checks = this.store.event(eventId)?.checks ?? 0;
    const open = status !== 'verified' && importance >= MAJOR && checks < CHECK_AGAIN.length;
    this.store.setCheck(
      eventId,
      open ? checks : CHECK_AGAIN.length,
      open ? new Date(this.deps.now().getTime() + CHECK_AGAIN[checks]).toISOString() : null
    );
  }

  /** The deeper analysis of what is on the page already. It comes last: neither the item nor its mail waits for it. */
  private async addOutlooks(): Promise<void> {
    const now = this.deps.now().getTime();
    const since = now - (Date.parse(this.store.meta('last_outlook') ?? '') || 0);
    if (since < OUTLOOK_SOON_MS || !this.modelFree('outlook')) return;
    const ago = (ms: number): string => new Date(now - ms).toISOString();
    const waiting = this.store.withoutOutlook(ago(OUTLOOK_AGE_MS), ago(60 * MINUTE));
    const soon = waiting.length >= OUTLOOK_BATCH || waiting.some((row) => row.importance >= MAJOR);
    if (!waiting.length || (!soon && since < OUTLOOK_EVERY_MS)) return;
    // Set before the call, so a call that fails is not repeated at once.
    this.store.setMeta('last_outlook', this.iso());
    const rows = waiting.slice(0, OUTLOOK_BATCH);
    try {
      const outlooks = await writeOutlooks(
        this.model,
        rows.map((row) => {
          const { facts, analysis, impact } = versionOf(row);
          return {
            category: row.category,
            title: row.title,
            summary: row.summary,
            status: row.status === 'verified' || row.status === 'corrected' ? 'verified' : 'one source only',
            facts: facts.map((fact) => fact.text).filter((fact) => fact !== row.summary),
            take: analysis,
            impact,
            symbols: JSON.parse(row.symbols) as string[],
          };
        })
      );
      rows.forEach((row, index) => this.store.addOutlook(row.event_id, row.version, outlooks[index], this.iso()));
    } catch (error) {
      this.deps.log('outlook failed: ' + message(error));
    }
  }

  /** Major events still waiting for a check or a second source. */
  private async checkAgain(): Promise<number> {
    let versions = 0;
    const due = this.store.all<{ id: string; checks: number }>(
      'SELECT id, checks FROM events WHERE check_at IS NOT NULL AND check_at<=? ORDER BY check_at LIMIT 3',
      this.iso()
    );
    for (const { id, checks } of due) {
      if (!this.modelFree('analysis') || !this.modelFree('search')) break;
      this.store.setCheck(id, checks + 1, null);
      const known = this.store.latest(id)!;
      const articles = this.store.all<ArticleRow>(
        'SELECT * FROM articles WHERE event_id=? ORDER BY id DESC LIMIT 5',
        id
      );
      const { category } = this.store.event(id)!;
      if (!articles.length) continue;
      try {
        // A version that only waited for its check is replaced by the full one, as if it were the first look.
        const lead = { category, title: known.title, importance: known.importance, direct: known.direct === 1 };
        if (await this.analyse(id, lead, articles, known)) versions++;
      } catch (error) {
        this.deps.log(`check of ${id} failed: ${message(error)}`);
        if (checks + 1 < CHECK_AGAIN.length)
          this.store.setCheck(
            id,
            checks + 1,
            new Date(this.deps.now().getTime() + CHECK_AGAIN[checks + 1]).toISOString()
          );
      }
    }
    return versions;
  }

  /** The article with the full text of its page; what cannot be opened keeps the text the feed gave. */
  private async read(article: ArticleRow): Promise<Evidence> {
    const base = evidenceOf(article);
    try {
      if (article.source_id === 'sec-8k') {
        const documents = filingDocuments(await this.deps.openFiling(article.url));
        const texts = await Promise.all(documents.map((url) => this.deps.open(url)));
        const text = texts
          .map((page) => page?.text ?? '')
          .join('\n\n')
          .trim();
        return text ? { ...base, text: article.excerpt + '\n' + text } : base;
      }
      const page = await this.deps.open(article.url);
      return page && page.text.length > base.text.length ? { ...base, text: page.text + '\n' + article.excerpt } : base;
    } catch {
      return base;
    }
  }

  /** Writes the evening report once a day, also late, and queues its mail. */
  async reportWhenDue(): Promise<void> {
    const { now, config, log } = this.deps;
    const { reportTime, timeZone, profile } = config();
    const since = this.store.meta('collecting_since');
    const due = lastReport(now(), reportTime, timeZone);
    const late = now().getTime() - due.at.getTime();
    if (!since || since > due.at.toISOString() || late > REPORT_LATE_MS) return;
    if (!this.store.report(due.day)) {
      // Everything since the report before this one, so an event of the late evening is not lost between two days.
      const before = this.store.get<{ visible_at: string }>(
        'SELECT visible_at FROM reports ORDER BY date DESC LIMIT 1'
      );
      const from =
        before && before.visible_at > new Date(due.at.getTime() - 3 * DAY).toISOString()
          ? before.visible_at
          : new Date(due.at.getTime() - DAY).toISOString();
      const events = this.dayEvents(from);
      const tries = this.store.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM model_calls WHERE role='report' AND at>=?",
        due.at.toISOString()
      )!.n;
      let body = plainReport(events);
      try {
        ({ body } = await writeReport(this.model, events, profile));
      } catch (error) {
        log('evening report: ' + message(error));
        // Two more tries within a quarter of an hour, then it goes out without the model.
        if (!(error instanceof BudgetSpent) && tries < 2 && late < 15 * MINUTE) return;
      }
      this.store.addReport({
        date: due.day,
        visibleAt: this.iso(),
        delayedMinutes: late > 30 * MINUTE ? Math.round(late / MINUTE) : 0,
        ...body,
      });
      log(`evening report ${due.day}: ${events.length} events, by ${body.writtenBy}`);
    }
    const key = 'daily:' + due.day;
    const report = this.store.report(due.day);
    if (!report || this.store.mail(key) || !config().mailAccount) return;
    const ref = refOf(key);
    this.store.queueMail({ key, kind: 'daily', ref, ...dailyMail(report, ref, timeZone) }, [], this.iso());
  }
  private dayEvents(from: string): DailyEvent[] {
    const reader = this.deps.reader();
    try {
      return reader.feed({ from, limit: 200 }).events.flatMap((row): DailyEvent[] => {
        const detail = reader.event(row.id);
        const version = detail?.versions.at(-1);
        if (!detail || !version) return [];
        return [
          { id: row.id, category: row.category, version, known: row.firstVisibleAt < from, sources: detail.sources },
        ];
      });
    } finally {
      reader.close();
    }
  }

  /** Queues flash mails for what deserves one, then sends what is queued. */
  async sendMail(): Promise<void> {
    const { config, now, platformData, log } = this.deps;
    const account = config().mailAccount;
    if (!account) return;
    this.queueFlash(account);
    for (const mail of this.store.openMails(this.iso()))
      if (mail.state !== 'sending' && now().getTime() - Date.parse(mail.created_at) > limitOf(mail.kind))
        this.hold(mail.key, mail.error || 'too old to send');
    const open = this.store.openMails(this.iso());
    const permission = readPermission(platformData, account, now());
    if (!open.length || !permission?.active) return;
    let tools: Awaited<ReturnType<OpenMail>> | null = null;
    try {
      for (const mail of open) {
        // Checked again before each: another conversation may have used the day's last place in the meantime.
        const left = readPermission(platformData, account, now());
        const room = mail.kind === 'daily' ? left && left.sentToday < left.dailyLimit : left && left.flashLeft > 0;
        if (!room && mail.state !== 'sending') {
          if (mail.kind === 'flash') this.hold(mail.key, 'daily limit');
          continue;
        }
        tools ??= await this.deps.openMail();
        await deliver(this.store, mail, account, tools, now);
        log(`mail ${mail.key}: ${this.store.mail(mail.key)?.state}`);
      }
    } catch (error) {
      log('mail: ' + message(error));
      for (const mail of open)
        if (this.store.mail(mail.key)?.state === 'queued')
          this.store.updateMail(mail.key, {
            state: 'failed',
            tries: mail.tries + 1,
            error: message(error).slice(0, 300),
            next_try_at: new Date(now().getTime() + 5 * MINUTE).toISOString(),
          });
    } finally {
      await tools?.close().catch((): void => undefined);
    }
  }
  private hold(key: string, reason: string): void {
    this.store.updateMail(key, { state: 'held', next_try_at: null, error: reason });
  }
  private queueFlash(account: string): void {
    const due = this.store.mailDue(new Date(this.deps.now().getTime() - FLASH_LIMIT).toISOString());
    if (!due.length) return;
    const { now, platformData, config } = this.deps;
    const reader = this.deps.reader();
    try {
      const events = due.flatMap((row): (FlashEvent & { row: VersionRow })[] => {
        const detail = reader.event(row.event_id);
        const version = detail?.versions.find((item) => item.version === row.version);
        if (!detail || !version) return [];
        return [
          {
            row,
            category: detail.category,
            symbols: detail.symbols,
            firstVisibleAt: detail.firstVisibleAt,
            version,
            sources: detail.sources,
            firstMail: !this.store.get('SELECT 1 FROM mail_events WHERE event_id=? LIMIT 1', row.event_id),
          },
        ];
      });
      // A version overtaken by a newer one before it could be mailed is covered by the newer one.
      const newest = events.filter(
        ({ row }) => !events.some((other) => other.row.event_id === row.event_id && other.row.version > row.version)
      );
      if (!newest.length) return;
      const key =
        'flash:' +
        createHash('sha256')
          .update(due.map((row) => row.event_id + ':' + row.version).join('|'))
          .digest('hex')
          .slice(0, 20);
      const permission = readPermission(platformData, account, now());
      const reason = !permission
        ? 'no permission'
        : !permission.active
          ? 'permission ended'
          : permission.flashLeft <= 0
            ? 'daily limit'
            : '';
      const ref = refOf(key);
      this.store.queueMail(
        {
          key,
          kind: 'flash',
          ref,
          ...flashMail(newest, ref, config().timeZone),
          // Kept on the page and in the evening report; not sent later, when it is no news any more.
          ...(reason ? { state: 'held' as const, error: reason } : {}),
        },
        due,
        now().toISOString()
      );
    } finally {
      reader.close();
    }
  }
}

const refOf = (key: string): string => 'IN' + createHash('sha256').update(key).digest('hex').slice(0, 10);
const symbolsOf = (articles: ArticleRow[]): string[] => [
  ...new Set(articles.flatMap((article) => JSON.parse(article.symbols) as string[])),
];
/** A first check, or a second source, turned a waiting or single-source event into a verified one. */
const confirms = (known: VersionRow, analysis: Analysis): boolean =>
  known.status === 'pending' || (known.status === 'single' && analysis.status === 'verified');

function earlierText(known: VersionRow | undefined): string {
  if (!known) return '';
  const { facts, whatChanged } = JSON.parse(known.body) as { facts: { text: string }[]; whatChanged: string };
  // A major change that was only shown on the page: it is mailed once somebody else confirms it.
  const open = known.kind !== 'new' && !known.mail && known.importance >= MAJOR && whatChanged;
  return [
    known.title,
    known.summary,
    ...facts.map((fact) => '- ' + fact.text),
    ...(open ? ['UNCONFIRMED so far: ' + whatChanged] : []),
  ].join('\n');
}

/** An article as evidence, with the text its feed gave. */
export function evidenceOf(article: ArticleRow): Evidence {
  const source = sourceById(article.source_id);
  return {
    url: article.url,
    publisher: article.source_id === 'wire-push' ? wireName(article.url) : (source?.name ?? article.source_id),
    title: article.title,
    lang: source?.lang ?? 'en',
    official: source?.official ?? false,
    publishedAt: article.published_at,
    firstSeenAt: article.first_seen_at,
    articleId: article.id,
    text: [article.title, article.excerpt].join('\n'),
  };
}
const wireName = (url: string): string => {
  const site = /^https?:\/\/(?:www\.)?([^/]+)/i.exec(url)?.[1] ?? '';
  return (
    {
      'reuters.com': 'Reuters',
      'apnews.com': 'Associated Press',
      'bloomberg.com': 'Bloomberg',
      'axios.com': 'Axios',
      'politico.com': 'Politico',
    }[site] ?? site
  );
};
