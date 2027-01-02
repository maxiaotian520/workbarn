import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CODEX_EFFORT, DEFAULT_CODEX_MODEL, type MaintenanceFinding } from '@/common/platformTypes';
import { atomicWrite, readJson } from '../../memory/io';
import { findingId, findingsSchema, sanitizeFindings } from '../maintenance/steps';
import { collectDay, pickTurns, type AuditDay, type AuditTurn } from './collect';
import {
  dailyMarkdown,
  dailyPrompt,
  parseVerdict,
  VERDICT_SCHEMA,
  weeklyPrompt,
  type DailyReport,
  type RulesContext,
} from './prompts';
import type { ReplayChoice } from './replay';

/** A reviewed turn kept with the daily report so the monthly re-test can replay it. */
export type AuditSample = Pick<
  AuditTurn,
  'conversation' | 'at' | 'agent' | 'models' | 'efforts' | 'tokens' | 'complaint'
> & {
  user: string;
};
type SavedReport = DailyReport & { samples?: AuditSample[] };

/** Who reviews: a model other than the one doing most of the work (Codex by default). */
export type AuditReviewer = { engine: 'claude' | 'codex'; model: string; effort: string };

type AuditState = {
  /** First day the audit covers (local YYYY-MM-DD). */
  startedAt: string;
  /** Last day it covers: about six months after the start, checked at three months. */
  endsAt: string;
  reviewer: AuditReviewer;
  lastRetest?: string;
  checkpointNoted?: boolean;
  endNoted?: boolean;
};

export type RoutingAuditDeps = {
  /** `data` folder of the platform. */
  dataRoot: string;
  /** `data/improvement`; reports go to its `routing-audit` folder. */
  directory: string;
  database: string;
  sessionRoots: () => string[];
  rules: () => RulesContext;
  review: (
    reviewer: AuditReviewer,
    prompt: string,
    schema: unknown,
    workspace: string,
    output: string
  ) => Promise<unknown>;
  replay?: (text: string, current: string) => Promise<ReplayChoice>;
  now: () => Date;
  random?: () => number;
};

export const DEFAULT_REVIEWER: AuditReviewer = {
  engine: 'codex',
  model: DEFAULT_CODEX_MODEL,
  effort: DEFAULT_CODEX_EFFORT,
};
/** The audit runs for about half a year; the user reviews whether to keep it at three months. */
export const AUDIT_DAYS = 182;
export const CHECKPOINT_DAYS = 91;
/** Daily runs wait until this local hour, when the previous day is over and the machine is usually idle. */
const DAILY_HOUR = 4;
/** Missed days (machine off) are caught up this far back. */
const CATCH_UP_DAYS = 3;
const STARTUP_GRACE = 5 * 60_000;
const RETEST_EVERY_DAYS = 28;
const RETEST_DAYS = 3;
const RETEST_REPLAYS = 8;

export const localDate = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
export const addDays = (date: string, days: number): string => {
  const [year, month, day] = date.split('-').map(Number);
  return localDate(new Date(year, month - 1, day + days));
};
const message = (error: unknown): string => ((error as Error)?.message || String(error)).slice(0, 500);

/**
 * The model-allocation audit (user, 2026-12-06; temporary, about six months): every day an independent reviewer
 * model reads the previous day's conversations and judges whether the agent, model or effort was wrong (work not
 * done well, or tokens wasted), and writes a daily report with a self-review. The weekly maintenance turns a week of
 * reports into findings the user fixes there; once a month it also re-tests a few random earlier days against the
 * current rules.
 */
export class RoutingAuditService {
  readonly folder: string;
  private running: Promise<unknown> | null = null;
  private readonly started: number;
  constructor(private readonly deps: RoutingAuditDeps) {
    this.folder = path.join(deps.directory, 'routing-audit');
    this.started = deps.now().getTime();
  }
  state(): AuditState {
    const file = path.join(this.folder, 'state.json');
    let stored: Partial<AuditState> = {};
    try {
      stored = readJson<Partial<AuditState>>(file, {});
    } catch {
      stored = {};
    }
    if (stored.startedAt && stored.endsAt && stored.reviewer) return stored as AuditState;
    const startedAt = stored.startedAt ?? addDays(localDate(this.deps.now()), -1);
    const fresh: AuditState = {
      ...stored,
      startedAt,
      endsAt: stored.endsAt ?? addDays(startedAt, AUDIT_DAYS),
      reviewer: stored.reviewer ?? DEFAULT_REVIEWER,
    };
    this.writeState(fresh);
    return fresh;
  }
  private writeState(state: Partial<AuditState>): void {
    fs.mkdirSync(this.folder, { recursive: true });
    const file = path.join(this.folder, 'state.json');
    let current: Partial<AuditState> = {};
    try {
      current = readJson<Partial<AuditState>>(file, {});
    } catch {
      current = {};
    }
    atomicWrite(file, { ...current, ...state });
  }
  private dailyFile(date: string, extension: 'json' | 'md'): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Invalid audit date.');
    return path.join(this.folder, 'daily', `${date}.${extension}`);
  }
  report(date: string): SavedReport | null {
    try {
      return readJson<SavedReport | null>(this.dailyFile(date, 'json'), null);
    } catch {
      return null;
    }
  }
  /** The day the next scheduled run should cover, or null when nothing is due. */
  due(now = this.deps.now()): string | null {
    const state = this.state();
    const today = localDate(now);
    if (now.getHours() < DAILY_HOUR) return null;
    for (let back = CATCH_UP_DAYS; back >= 1; back--) {
      const date = addDays(today, -back);
      if (date < state.startedAt || date > state.endsAt) continue;
      if (!fs.existsSync(this.dailyFile(date, 'json'))) return date;
    }
    return null;
  }
  /** Minute timer: one missing day per tick, never while another run is going or right after start-up. */
  tick(): void {
    if (this.running || this.deps.now().getTime() - this.started < STARTUP_GRACE) return;
    const date = this.due();
    if (!date) return;
    this.running = this.runDay(date)
      .catch((error: unknown): void => console.warn('[routing-audit] daily run failed:', message(error)))
      .finally(() => {
        this.running = null;
      });
  }
  async idle(): Promise<void> {
    await this.running?.catch((): undefined => undefined);
  }
  /** Audits one day and saves `daily/<date>.json` and `.md`. A day without conversations needs no reviewer. */
  async runDay(date: string): Promise<SavedReport> {
    const day: AuditDay = await collectDay({
      date,
      database: this.deps.database,
      sessionRoots: this.deps.sessionRoots(),
      turnsDirectory: path.join(this.deps.dataRoot, 'platform', 'turns'),
    });
    const reviewer = this.state().reviewer;
    const turns = pickTurns(day.turns, 60, this.deps.random);
    const base = {
      date,
      createdAt: this.deps.now().toISOString(),
      reviewer: `${reviewer.engine} ${reviewer.model} ${reviewer.effort}`,
      stats: day.stats,
      reviewed: turns.length,
    };
    let report: SavedReport;
    if (!turns.length) report = { ...base, summary: '这天没有对话。', issues: [], lessons: [], rules: [] };
    else {
      const scratch = path.join(this.folder, 'scratch');
      fs.mkdirSync(scratch, { recursive: true });
      const output = path.join(scratch, `${date}.json`);
      try {
        const raw = await this.deps.review(
          reviewer,
          dailyPrompt(day, turns, this.deps.rules()),
          VERDICT_SCHEMA,
          scratch,
          output
        );
        report = { ...base, ...parseVerdict(raw) };
      } finally {
        for (const file of fs.readdirSync(scratch))
          if (file.startsWith(date)) fs.rmSync(path.join(scratch, file), { force: true });
      }
      report.samples = turns.map((turn) => ({
        conversation: turn.conversation,
        at: turn.at,
        agent: turn.agent,
        models: turn.models,
        efforts: turn.efforts,
        ...(turn.tokens ? { tokens: turn.tokens } : {}),
        complaint: turn.complaint,
        user: turn.user.slice(0, 600),
      }));
    }
    fs.mkdirSync(path.dirname(this.dailyFile(date, 'json')), { recursive: true });
    atomicWrite(this.dailyFile(date, 'json'), report);
    fs.writeFileSync(this.dailyFile(date, 'md'), dailyMarkdown(report), 'utf8');
    return report;
  }
  /** Daily reports between two local dates (inclusive), oldest first. */
  reports(from: string, to: string): SavedReport[] {
    const list: SavedReport[] = [];
    for (let date = from; date <= to; date = addDays(date, 1)) {
      const report = this.report(date);
      if (report) list.push(report);
    }
    return list;
  }
  /**
   * Weekly maintenance step: the last seven daily reports (and, once a month, a re-test of a few random earlier days)
   * become `routing` findings; a weekly summary is saved next to the daily reports.
   */
  async weekly(scratch: string): Promise<{ findings: MaintenanceFinding[]; notes: string[] }> {
    const state = this.state();
    const today = localDate(this.deps.now());
    const findings: MaintenanceFinding[] = [];
    const notes: string[] = [];
    const note = (title: string, detail: string, severity: MaintenanceFinding['severity'] = 'low'): void => {
      findings.push({ id: findingId('routing', title, detail), kind: 'routing', severity, title, detail });
    };
    if (!state.checkpointNoted && today >= addDays(state.startedAt, CHECKPOINT_DAYS)) {
      note(
        '模型分配检验已满三个月：要不要继续到半年',
        `检验从 ${state.startedAt} 开始，计划到 ${state.endsAt} 结束。请看最近几周的小结，决定继续、提前结束，还是延长。改 data/improvement/routing-audit/state.json 里的 endsAt 即可。`,
        'medium'
      );
      this.writeState({ checkpointNoted: true });
    }
    if (today > state.endsAt) {
      if (!state.endNoted) {
        note(
          '模型分配检验已结束',
          `检验覆盖 ${state.startedAt} 到 ${state.endsAt}，每日报告在 data/improvement/routing-audit/daily/。要继续就把 state.json 里的 endsAt 往后改。`
        );
        this.writeState({ endNoted: true });
      }
      if (today > addDays(state.endsAt, 7)) return { findings, notes: ['audit ended ' + state.endsAt] };
    }
    const reports = this.reports(addDays(today, -7), addDays(today, -1));
    notes.push(`daily reports: ${reports.length}`);
    if (!reports.length) return { findings, notes };
    let retest: string | undefined;
    if (!state.lastRetest || state.lastRetest <= addDays(today, -RETEST_EVERY_DAYS)) {
      try {
        retest = await this.retest(today, reports);
        if (retest) {
          this.writeState({ lastRetest: today });
          notes.push('monthly re-test done');
        }
      } catch (error) {
        notes.push('re-test failed: ' + message(error));
      }
    }
    const raw = await this.deps.review(
      state.reviewer,
      weeklyPrompt(reports, this.deps.rules(), retest),
      findingsSchema(['routing']),
      scratch,
      path.join(scratch, 'routing.json')
    );
    const weekly = sanitizeFindings(raw, ['routing']);
    findings.push(...weekly);
    notes.push(`routing findings: ${weekly.length}`);
    const summary = weekly.find((finding) => finding.title.includes('小结'));
    fs.mkdirSync(path.join(this.folder, 'weekly'), { recursive: true });
    fs.writeFileSync(
      path.join(this.folder, 'weekly', `${today}.md`),
      [
        `# 模型分配每周小结 ${today}`,
        '',
        summary?.detail ?? '（没有小结）',
        '',
        '## 本周要改的',
        ...weekly
          .filter((finding) => finding !== summary)
          .map((finding) => `- 【${finding.severity}】${finding.title}\n  ${finding.detail.replace(/\n/g, '\n  ')}`),
        ...(retest ? ['', '## 月度复测', retest] : []),
        '',
      ].join('\n'),
      'utf8'
    );
    return { findings, notes };
  }
  /**
   * Monthly re-test: a few random days from 8–35 days ago are compared with the last week (tokens per answer,
   * complaints, problems found), and the messages where those days found a problem are routed again by the current
   * Auto brain (dry run) to see whether today's rules choose differently.
   */
  private async retest(today: string, recent: SavedReport[]): Promise<string | undefined> {
    const random = this.deps.random ?? Math.random;
    const pool = this.reports(addDays(today, -35), addDays(today, -8));
    if (!pool.length) return undefined;
    const days: SavedReport[] = [];
    while (days.length < RETEST_DAYS && pool.length) days.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
    const rate = (list: SavedReport[]): Record<string, number> => {
      const turns = list.reduce((sum, report) => sum + report.stats.turnsWithTokens, 0) || 1;
      const all = list.reduce((sum, report) => sum + report.stats.turns, 0) || 1;
      return {
        freshPerAnswer: Math.round(list.reduce((sum, report) => sum + report.stats.fresh, 0) / turns),
        outputPerAnswer: Math.round(list.reduce((sum, report) => sum + report.stats.output, 0) / turns),
        complaintRate: Number((list.reduce((sum, report) => sum + report.stats.complaints, 0) / all).toFixed(3)),
        issuesPerDay: Number((list.reduce((sum, report) => sum + report.issues.length, 0) / list.length).toFixed(1)),
        wastedPerDay: Math.round(
          list.reduce((sum, report) => sum + report.issues.reduce((total, issue) => total + issue.wastedTokens, 0), 0) /
            list.length
        ),
      };
    };
    const lines = [
      `Sampled days: ${days.map((report) => report.date).join(', ')}; compared with the last week ${recent[0].date}–${recent.at(-1)?.date}.`,
      'Then: ' + JSON.stringify(rate(days)),
      'Last week: ' + JSON.stringify(rate(recent)),
    ];
    if (this.deps.replay) {
      const flagged = days.flatMap((report) =>
        (report.samples ?? []).filter((sample) =>
          report.issues.some((issue) => issue.conversation === sample.conversation)
        )
      );
      const samples = (flagged.length ? flagged : days.flatMap((report) => report.samples ?? [])).slice(
        0,
        RETEST_REPLAYS
      );
      for (const sample of samples)
        try {
          const now = await this.deps.replay(sample.user, sample.agent);
          lines.push(
            JSON.stringify({
              at: sample.at,
              message: sample.user.slice(0, 200),
              before: {
                agent: sample.agent,
                models: sample.models,
                efforts: sample.efforts,
                tokens: sample.tokens,
                complaint: sample.complaint,
              },
              nowWouldChoose: now,
            })
          );
        } catch (error) {
          lines.push(`Replay of ${sample.at} failed: ${message(error)}`);
        }
    }
    return lines.join('\n');
  }
}
