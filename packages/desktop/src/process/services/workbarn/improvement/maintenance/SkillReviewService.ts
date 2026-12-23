/**
 * Monthly skill review (user request 2026-12-22): models get stronger every month or two, and a skill written for an
 * older model then costs context and holds the new one back. Once a month, on a day with plenty of quota left, this
 * queues a 「改进 Workbarn」 conversation on the strongest model. That conversation follows the procedure in
 * `data/knowledge/skill-review.md` (editable without a build) and writes a report. Weekly maintenance shares the timer
 * and reports a review that left no report behind.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { CliEngine, CliUsage, MaintenanceFinding, UpdateSettings } from '@/common/platformTypes';
import { atomicWrite, readJson } from '../../memory/io';
import type { ImprovementHandoff } from '../handoffs';
import { findingId } from './steps';

/** `lastStarted` ISO time, `folder` report folder name (the local date of the start), and what ran. */
export type SkillReviewState = { lastStarted?: string; folder?: string; engine?: CliEngine; model?: string };

export type SkillReviewDeps = {
  /** Platform root: the procedure and the inventory script are read relative to it. */
  root: string;
  /** `data/improvement`; reports go to its `skill-review` folder. */
  directory: string;
  /** `usage-cache.json`: the last known limits of every login. */
  usageFile: string;
  /** The strongest Codex model of the Auto profiles, so the choice follows model upgrades. */
  codexModel: () => string | undefined;
  settings: () => Pick<UpdateSettings, 'enabled'>;
  queue: (handoff: Omit<ImprovementHandoff, 'createdAt'>) => void;
  now: () => Date;
};

type Candidate = { engine: CliEngine; model: string };

const DAY = 86_400_000;
/** Like weekly maintenance: let the app and its backend settle after a start. */
const STARTUP_GRACE = 5 * 60_000;
/** Limits read longer ago than this say nothing about today. */
const USAGE_MAX_AGE = DAY;
/** Days since the last review → the most of the weekly limit that may be used. Waits for a roomy day, but not forever. */
const QUOTA_BY_AGE: Array<[days: number, usedPercent: number]> = [
  [45, 85],
  [35, 65],
  [27, 40],
];
/** A review that has not written its report after this long is reported by weekly maintenance. */
const REPORT_DUE = 2 * DAY;

/** The most used percentage that is still fine today; undefined while the review is not due yet. */
export function quotaLimit(lastStarted: string | undefined, now: Date): number | undefined {
  const last = Date.parse(lastStarted ?? '');
  if (Number.isNaN(last)) return QUOTA_BY_AGE.at(-1)?.[1];
  const days = (now.getTime() - last) / DAY;
  return QUOTA_BY_AGE.find(([after]) => days >= after)?.[1];
}

/** How much of its tightest limit this login has used for `model`; undefined when it cannot be used or is unknown. */
export function usedPercent(usage: CliUsage | undefined, candidate: Candidate, now: Date): number | undefined {
  if (!usage?.loggedIn || usage.engine !== candidate.engine) return undefined;
  if (!(now.getTime() - Date.parse(usage.checkedAt) < USAGE_MAX_AGE)) return undefined;
  const windows = usage.windows.filter(
    (window) => window.kind !== 'weekModel' || window.model?.toLowerCase() === candidate.model.toLowerCase()
  );
  return windows.length ? Math.max(...windows.map((window) => window.usedPercent)) : undefined;
}

const dateName = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/** First message of the review conversation; the details live in the procedure file. */
export const reviewRequest = (folder: string): string =>
  [
    '做这个月的 Skills 综合检查（用户 2026-12-22 定的每月任务，由平台自动发起）。',
    '',
    `先完整读 data/knowledge/skill-review.md，按里面的流程做。报告文件夹：data/improvement/skill-review/${folder}/，最后必须写出 report.md。`,
    '上一次的报告在同级文件夹里，先看上次改了什么、哪些还没做、效果怎么样，不要重复劳动。',
    '自己写的 Skill 可以直接改（先备份）；别人的开源 Skill 或程序只列出来，由用户决定装不装。',
  ].join('\n');

export class SkillReviewService {
  readonly folder: string;
  private readonly started: number;
  constructor(private readonly deps: SkillReviewDeps) {
    this.folder = path.join(deps.directory, 'skill-review');
    this.started = deps.now().getTime();
  }
  private stateFile(): string {
    return path.join(this.folder, 'state.json');
  }
  state(): SkillReviewState {
    return readJson<SkillReviewState>(this.stateFile(), {});
  }
  /** The first of the strongest models whose brand has a login with enough quota left. */
  private choose(limit: number, now: Date): Candidate | undefined {
    const codex = this.deps.codexModel();
    // `fable` and `opus` are Claude Code aliases: they follow model upgrades by themselves.
    const candidates: Candidate[] = [
      { engine: 'claude', model: 'fable' },
      ...(codex ? [{ engine: 'codex' as const, model: codex }] : []),
      { engine: 'claude', model: 'opus' },
    ];
    const { logins } = readJson<{ logins?: Record<string, { usage?: CliUsage }> }>(this.deps.usageFile, {});
    return candidates.find((candidate) =>
      Object.values(logins ?? {}).some((login) => {
        const used = usedPercent(login?.usage, candidate, now);
        return used !== undefined && used <= limit;
      })
    );
  }
  /** Minute timer: queues the review when a month has passed and there is quota to spare. */
  tick(): void {
    const now = this.deps.now();
    if (!this.deps.settings().enabled || now.getTime() - this.started < STARTUP_GRACE) return;
    try {
      const limit = quotaLimit(this.state().lastStarted, now);
      if (limit === undefined || !fs.existsSync(path.join(this.deps.root, 'data', 'knowledge', 'skill-review.md')))
        return;
      const chosen = this.choose(limit, now);
      if (!chosen) return;
      const folder = dateName(now);
      fs.mkdirSync(path.join(this.folder, folder), { recursive: true });
      // Recorded first: a failure after this line costs one month's review, not a new conversation every minute.
      atomicWrite(this.stateFile(), { lastStarted: now.toISOString(), folder, ...chosen } satisfies SkillReviewState);
      this.deps.queue({
        request: reviewRequest(folder),
        title: `每月 Skills 检查 ${folder}`,
        engine: chosen.engine,
        model: chosen.model,
        effort: 'high',
        from: '每周维护',
      });
    } catch (error) {
      console.warn('[skill-review] Could not start the monthly review:', error);
    }
  }
  /** For the weekly maintenance report: when the last review ran, and a finding when it left no report. */
  weekly(): { findings: MaintenanceFinding[]; notes: string[] } {
    const { lastStarted, folder } = this.state();
    if (!lastStarted || !folder) return { findings: [], notes: ['skill review: not run yet'] };
    const report = fs.existsSync(path.join(this.folder, folder, 'report.md'));
    const notes = [`skill review: ${folder}${report ? '' : ' (no report)'}`];
    if (report || this.deps.now().getTime() - Date.parse(lastStarted) < REPORT_DUE) return { findings: [], notes };
    const title = '每月 Skills 检查没有写出报告';
    const detail = `${folder} 开始的检查没有写出 data/improvement/skill-review/${folder}/report.md。请打开「每月 Skills 检查 ${folder}」对话看停在哪里，接着做完；要重新开始就删掉 data/improvement/skill-review/state.json。`;
    return {
      findings: [{ id: findingId('skills', title, detail), kind: 'skills', severity: 'medium', title, detail }],
      notes,
    };
  }
}
