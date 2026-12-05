import { describe, expect, it } from 'vitest';
import type { DeskTaskItem } from '@/common/platformTypes';
import { usageTone, whenText } from '@renderer/pages/deskAssistant/deskFormat';
import type { DeskApp, DeskCronJob, DeskUsageBar } from '@renderer/pages/deskAssistant/deskModulesApi';
import {
  appLine,
  commandStatusLine,
  cronLine,
  isFailedCommand,
  opStatusLine,
  panelTasks,
  usageBarLine,
} from '@renderer/pages/deskAssistant/panels/statusText';

const t = (key: string, options?: Record<string, unknown>): string =>
  options ? `${key}:${JSON.stringify(options)}` : key;

/** Noon on a fixed day, in the local time zone (the texts are about local days). */
const NOW = new Date(2026, 10, 30, 12, 0, 0).getTime();
const at = (day: number, hour: number): number => new Date(2026, 10, day, hour, 0, 0).getTime();

const task = (conversationId: string, state: DeskTaskItem['state'], since = NOW): DeskTaskItem => ({
  conversationId,
  title: conversationId,
  project: '',
  state,
  since,
  snippet: '',
});
const job = (patch: Partial<DeskCronJob> = {}): DeskCronJob => ({
  id: 'j1',
  name: 'Backup',
  enabled: true,
  schedule: 'daily',
  conversationId: 'c1',
  conversationTitle: '',
  ...patch,
});
const app = (patch: Partial<DeskApp> = {}): DeskApp => ({
  id: 'shop',
  name: 'Shop',
  canStart: true,
  online: false,
  ...patch,
});

describe('a point in time in words', () => {
  it('names today, tomorrow and yesterday', () => {
    expect([whenText(at(30, 18), NOW, t), whenText(at(31, 8), NOW, t), whenText(at(29, 21), NOW, t)]).toEqual([
      expect.stringMatching(/^desk\.when\.today:/),
      expect.stringMatching(/^desk\.when\.tomorrow:/),
      expect.stringMatching(/^desk\.when\.yesterday:/),
    ]);
  });

  it('counts by calendar day, not by 24 hours: late tonight is still today, early tomorrow is tomorrow', () => {
    expect([whenText(at(30, 23), NOW, t), whenText(at(31, 1), NOW, t)]).toEqual([
      expect.stringMatching(/^desk\.when\.today:/),
      expect.stringMatching(/^desk\.when\.tomorrow:/),
    ]);
  });

  it('gives any other day as a date, and nothing for a time that cannot be read', () => {
    expect(whenText(at(23, 9), NOW, t)).not.toMatch(/desk\.when/);
    expect(whenText(at(23, 9), NOW, t)).not.toBe('');
    expect(whenText(Number.NaN, NOW, t)).toBe('');
  });
});

describe('how full a usage bar looks', () => {
  it('warns from 75 % and is in danger from 90 %', () => {
    expect([0, 74, 75, 89, 90, 100].map(usageTone)).toEqual([
      'normal',
      'normal',
      'warning',
      'warning',
      'danger',
      'danger',
    ]);
  });
});

describe('the second line of a scheduled task', () => {
  it('says when it runs next and that the last run succeeded, with a green dot', () => {
    const line = cronLine(job({ nextRunAt: at(30, 18), lastRunAt: at(29, 18), lastStatus: 'ok' }), NOW, t);
    expect(line.dot).toBe('ok');
    expect(line.text).toMatch(/^desk\.cron\.next:.* · desk\.cron\.lastOk$/);
  });

  it('gives the reason of a failed last run, with a warning dot', () => {
    const line = cronLine(
      job({ nextRunAt: at(31, 8), lastRunAt: at(30, 8), lastStatus: 'error', lastError: 'connection timed out' }),
      NOW,
      t
    );
    expect(line.dot).toBe('warn');
    expect(line.text).toContain('desk.cron.lastErrorReason:{"reason":"connection timed out"}');
  });

  it('says a failed run failed even when no reason was recorded', () => {
    expect(cronLine(job({ lastRunAt: at(30, 8), lastStatus: 'error' }), NOW, t).text).toBe('desk.cron.lastError');
  });

  it('says "off" instead of a next run for a switched-off task, with a grey dot', () => {
    const line = cronLine(
      job({ enabled: false, nextRunAt: at(31, 8), lastRunAt: at(23, 8), lastStatus: 'ok' }),
      NOW,
      t
    );
    expect(line).toEqual({ dot: 'idle', text: 'desk.cron.off · desk.cron.lastOk' });
  });

  it('says a task has not run yet', () => {
    expect(cronLine(job(), NOW, t)).toEqual({ dot: 'ok', text: 'desk.cron.never' });
  });

  it.each([
    ['skipped', 'desk.cron.lastSkipped'],
    ['missed', 'desk.cron.lastMissed'],
  ] as const)('says a %s last run in words', (lastStatus, text) => {
    expect(cronLine(job({ lastRunAt: at(29, 8), lastStatus }), NOW, t).text).toBe(text);
  });
});

describe('an application row', () => {
  it('offers to open a running application', () => {
    expect(appLine(app({ online: true }), undefined, t)).toEqual({
      dot: 'ok',
      text: 'desk.apps.online',
      tone: 'normal',
      action: 'open',
    });
  });

  it('offers to start a stopped application that has a start program', () => {
    expect(appLine(app(), undefined, t)).toMatchObject({ dot: 'idle', text: 'desk.apps.offline', action: 'start' });
  });

  it('only offers to open a stopped application Workbarn cannot start, and says why', () => {
    expect(appLine(app({ canStart: false }), undefined, t)).toMatchObject({
      text: 'desk.apps.offline · desk.apps.noLauncher',
      action: 'open',
    });
  });

  it('says "checking" until the service has answered', () => {
    expect(appLine(app({ online: null }), undefined, t)).toMatchObject({ text: 'desk.apps.checking', action: 'open' });
  });

  it('shows a start that is under way, with nothing to press', () => {
    expect(appLine(app(), { phase: 'running' }, t)).toEqual({
      dot: 'warn',
      text: 'desk.apps.starting',
      tone: 'normal',
      action: 'starting',
    });
  });

  it('gives the reason of a start that failed and offers to start again', () => {
    expect(appLine(app(), { phase: 'failed', reason: 'executable is missing' }, t)).toEqual({
      dot: 'danger',
      text: 'desk.apps.startFailed:{"reason":"executable is missing"}',
      tone: 'error',
      action: 'start',
    });
  });

  it('forgets an old failure once the service runs', () => {
    expect(appLine(app({ online: true }), { phase: 'failed', reason: 'x' }, t).text).toBe('desk.apps.online');
  });
});

describe('the line under a usage bar', () => {
  const bar = (patch: Partial<DeskUsageBar>): DeskUsageBar => ({
    kind: 'week',
    label: '',
    usedPercent: 50,
    resetsAt: null,
    ...patch,
  });

  it('names the limit and when it resets', () => {
    expect(usageBarLine(bar({ resetsAt: new Date(at(30, 18)).toISOString() }), NOW, t)).toMatch(
      /^settings\.usage\.week · settings\.usage\.resets:\{"time":"desk\.when\.today:/
    );
  });

  it('uses the CLI’s own reset text when it gives no time, and its own name for a limit Workbarn has none for', () => {
    expect(usageBarLine(bar({ kind: 'window', label: 'Daily cap', resetsText: 'Mon 9am' }), NOW, t)).toBe(
      'Daily cap · settings.usage.resets:{"time":"Mon 9am"}'
    );
  });

  it('names only the limit when no reset is known', () => {
    expect(usageBarLine(bar({ kind: 'weekModel', model: 'Opus' }), NOW, t)).toBe(
      'settings.usage.weekModel:{"model":"Opus"}'
    );
  });
});

describe('the conversations of the panels', () => {
  it('sorts them into waiting, finished and running', () => {
    const groups = panelTasks([task('w', 'waiting_user'), task('d', 'done'), task('r', 'running')], {});
    expect(
      Object.fromEntries(Object.entries(groups).map(([name, rows]) => [name, rows.map((row) => row.conversationId)]))
    ).toEqual({ working: [], waiting: ['w'], done: ['d'], running: ['r'] });
  });

  it('keeps a running conversation the user just instructed in sight as "working"', () => {
    const groups = panelTasks([task('r1', 'running'), task('r2', 'running')], {
      'task:r1': { phase: 'sent', at: NOW },
    });
    expect([groups.working.map((row) => row.conversationId), groups.running.length]).toEqual([['r1'], 2]);
  });

  it('keeps the running conversation that is open in the conversation window in sight as "working"', () => {
    const groups = panelTasks([task('r1', 'running'), task('r2', 'running'), task('w', 'waiting_user')], {}, 'r2');
    expect([groups.working.map((row) => row.conversationId), groups.running.length]).toEqual([['r2'], 2]);
  });

  it('does not list an open conversation twice when it waits or is finished', () => {
    const groups = panelTasks([task('w', 'waiting_user'), task('d', 'done')], {}, 'w');
    expect([groups.working, groups.waiting.length, groups.done.length]).toEqual([[], 1, 1]);
  });
});

describe('the status of an instruction', () => {
  it('says nothing before anything was sent', () => {
    expect(commandStatusLine(undefined, t)).toBeUndefined();
  });

  it('follows the conversation once the instruction is delivered', () => {
    const sent = { phase: 'sent', at: NOW } as const;
    expect([
      commandStatusLine(sent, t, task('c', 'waiting_user', NOW - 1000))?.text,
      commandStatusLine(sent, t, task('c', 'running'))?.text,
      commandStatusLine(sent, t, task('c', 'waiting_user', NOW + 1000))?.text,
      commandStatusLine(sent, t, task('c', 'done', NOW + 1000))?.text,
    ]).toEqual(['desk.status.sent', 'desk.status.working', 'desk.status.waiting', 'desk.status.done']);
  });

  it('counts busy, no agent and failed as failures the row can retry, and nothing else', () => {
    expect(
      [
        { phase: 'failed', reason: 'x' },
        { phase: 'busy' },
        { phase: 'noAgent' },
        { phase: 'sending' },
        { phase: 'sent', at: 1 },
        { phase: 'notSent', reason: 'declined' },
        undefined,
      ].map((status) => isFailedCommand(status as never))
    ).toEqual([true, true, true, false, false, false, false]);
  });

  it('gives the reason of a failure as an error', () => {
    expect(commandStatusLine({ phase: 'failed', reason: 'offline' }, t)).toEqual({
      text: 'desk.status.failed:{"reason":"offline"}',
      tone: 'error',
    });
  });
});

describe('the status of an operation', () => {
  it('goes from under way to done, in the words asked for', () => {
    expect([
      opStatusLine(undefined, t),
      opStatusLine({ phase: 'running' }, t)?.text,
      opStatusLine({ phase: 'done', at: 1 }, t)?.text,
      opStatusLine({ phase: 'done', at: 1 }, t, 'desk.running.stopped')?.text,
    ]).toEqual([undefined, 'desk.op.running', 'desk.op.done', 'desk.running.stopped']);
  });

  it('gives the reason when it failed', () => {
    expect(opStatusLine({ phase: 'failed', reason: 'no backend' }, t)).toEqual({
      text: 'desk.op.failed:{"reason":"no backend"}',
      tone: 'error',
    });
  });
});
