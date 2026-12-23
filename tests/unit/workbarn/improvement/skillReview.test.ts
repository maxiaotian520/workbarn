import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliUsage } from '@/common/platformTypes';
import type { ImprovementHandoff } from '@/process/services/workbarn/improvement/handoffs';
import {
  quotaLimit,
  SkillReviewService,
  usedPercent,
} from '@/process/services/workbarn/improvement/maintenance/SkillReviewService';

const DAY = 86_400_000;
let base: string;
let clock: Date;
let queued: Array<Omit<ImprovementHandoff, 'createdAt'>>;
let enabled: boolean;

const usage = (engine: 'claude' | 'codex', all: number, fable = 0, over: Partial<CliUsage> = {}): CliUsage => ({
  engine,
  loggedIn: true,
  email: null,
  plan: null,
  method: null,
  organization: null,
  windows: [
    { kind: 'week', label: '', usedPercent: all, resetsAt: null },
    ...(engine === 'claude'
      ? [{ kind: 'weekModel' as const, label: '', model: 'Fable', usedPercent: fable, resetsAt: null }]
      : []),
  ],
  credits: null,
  error: null,
  checkedAt: clock.toISOString(),
  ...over,
});
const logins = (rows: CliUsage[]): void =>
  fs.writeFileSync(
    path.join(base, 'usage.json'),
    JSON.stringify({ logins: Object.fromEntries(rows.map((row, index) => [String(index), { usage: row }])) })
  );
const stateFile = (): string => path.join(base, 'improvement', 'skill-review', 'state.json');
const ranDaysAgo = (days: number, folder = '2026-12-22'): void => {
  fs.mkdirSync(path.join(base, 'improvement', 'skill-review', folder), { recursive: true });
  fs.writeFileSync(
    stateFile(),
    JSON.stringify({ lastStarted: new Date(clock.getTime() - days * DAY).toISOString(), folder })
  );
};
/** A service that has been running long enough to act. */
const service = (): SkillReviewService => {
  const created = new SkillReviewService({
    root: base,
    directory: path.join(base, 'improvement'),
    usageFile: path.join(base, 'usage.json'),
    codexModel: () => 'gpt-6.3-astra',
    settings: () => ({ enabled }),
    queue: (handoff) => queued.push(handoff),
    now: () => clock,
  });
  clock = new Date(clock.getTime() + 10 * 60_000);
  return created;
};

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-skill-review-'));
  clock = new Date('2027-01-20T18:00:00Z');
  queued = [];
  enabled = true;
  fs.mkdirSync(path.join(base, 'data', 'knowledge'), { recursive: true });
  fs.writeFileSync(path.join(base, 'data', 'knowledge', 'skill-review.md'), '# procedure');
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe('monthly skill review', () => {
  it('starts one conversation on the strongest model, and not again the same month', () => {
    ranDaysAgo(28);
    logins([usage('claude', 91, 6), usage('claude', 9, 0), usage('codex', 7)]);
    const review = service();
    review.tick();
    review.tick();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ engine: 'claude', model: 'fable', effort: 'high' });
    expect(queued[0].request).toContain('data/improvement/skill-review/2027-01-20/');
    expect(review.state()).toMatchObject({ folder: '2027-01-20', engine: 'claude', model: 'fable' });
  });

  it('waits while the last review is less than a month old', () => {
    ranDaysAgo(20);
    logins([usage('claude', 0)]);
    service().tick();
    expect(queued).toEqual([]);
  });

  it('waits for a day with enough quota, and accepts less the longer it has waited', () => {
    ranDaysAgo(28);
    logins([usage('claude', 60), usage('codex', 55)]);
    service().tick();
    expect(queued).toEqual([]);
    ranDaysAgo(36);
    service().tick();
    expect(queued).toHaveLength(1);
    expect(
      [10, 27, 35, 45].map((days) => quotaLimit(new Date(clock.getTime() - days * DAY).toISOString(), clock))
    ).toEqual([undefined, 40, 65, 85]);
  });

  it('uses the strongest Codex model when the Fable limit is used up', () => {
    ranDaysAgo(28);
    logins([usage('claude', 10, 95), usage('codex', 7)]);
    service().tick();
    expect(queued[0]).toMatchObject({ engine: 'codex', model: 'gpt-6.3-astra' });
  });

  it('does not count limits that are old, unknown or of a signed-out login', () => {
    const fable = { engine: 'claude' as const, model: 'fable' };
    const old = new Date(clock.getTime() - 2 * DAY).toISOString();
    expect(usedPercent(usage('claude', 5, 0, { checkedAt: old }), fable, clock)).toBeUndefined();
    expect(usedPercent(usage('claude', 5, 0, { windows: [] }), fable, clock)).toBeUndefined();
    expect(usedPercent(usage('claude', 5, 0, { loggedIn: false }), fable, clock)).toBeUndefined();
    expect(usedPercent(usage('claude', 5, 30), fable, clock)).toBe(30);
    expect(usedPercent(usage('claude', 5, 30), { engine: 'claude', model: 'opus' }, clock)).toBe(5);
  });

  it('does nothing when weekly maintenance is off, right after a start, or without the procedure file', () => {
    logins([usage('claude', 0)]);
    enabled = false;
    service().tick();
    enabled = true;
    const fresh = new SkillReviewService({
      root: base,
      directory: path.join(base, 'improvement'),
      usageFile: path.join(base, 'usage.json'),
      codexModel: () => undefined,
      settings: () => ({ enabled }),
      queue: (handoff) => queued.push(handoff),
      now: () => clock,
    });
    fresh.tick();
    fs.rmSync(path.join(base, 'data', 'knowledge', 'skill-review.md'));
    service().tick();
    expect(queued).toEqual([]);
  });

  it('tells weekly maintenance when a review left no report', () => {
    ranDaysAgo(1);
    expect(service().weekly().findings).toEqual([]);
    ranDaysAgo(5);
    expect(service().weekly().findings).toMatchObject([{ kind: 'skills', severity: 'medium' }]);
    fs.writeFileSync(path.join(base, 'improvement', 'skill-review', '2026-12-22', 'report.md'), 'done');
    expect(service().weekly()).toEqual({ findings: [], notes: ['skill review: 2026-12-22'] });
  });
});
