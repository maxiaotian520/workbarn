import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliUsageState } from '@/common/platformTypes';
import { brandQuota } from '@process/services/workbarn/auto';
import { handleAutoRequest } from '@process/services/workbarn/auto/api';
import { AutoWorkers, type AutoWorkersDeps, type DispatchInput } from '@process/services/workbarn/auto/AutoWorkers';
import {
  GROK_LIMIT_MS,
  GrokRunner,
  cursorPrivacyOn,
  grokMessage,
  isGrokRun,
  readGrokOutput,
} from '@process/services/workbarn/auto/grokRunner';
import { DEFAULT_SETTINGS, taskView, workerSettings, type AutoTask } from '@process/services/workbarn/auto/types';
import type { WorkerTurn } from '@process/services/workbarn/auto/workerSession';

const lines = (...rows: unknown[]): string => rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
const said = (text: string) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const init = (model = 'Grok 4.7 256K Low Fast') => ({ type: 'system', subtype: 'init', model });
const done = (result: string, is_error = false) => ({ type: 'result', is_error, result });

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-grok-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the output of a Grok run', () => {
  it('keeps the answer after the last tool call, not the announcements before it', () => {
    const output = lines(init(), said('I will count.'), { type: 'tool_call' }, said('{"n":'), said('7}'), done('all'));
    expect(readGrokOutput('boot noise\n' + output)).toEqual({
      model: 'Grok 4.7 256K Low Fast',
      reply: '{"n":7}',
      error: '',
      finished: true,
    });
    expect(readGrokOutput(lines(init(), done('only here'))).reply).toBe('only here');
    expect(readGrokOutput(lines(init(), done('boom', true))).error).toBe('boom');
  });
});

describe('Cursor’s Privacy Mode', () => {
  const launcher = (): string => path.join(dir, 'launcher.cmd');
  const mode = (privacyCache: unknown): boolean => {
    fs.writeFileSync(path.join(dir, 'cli-config.json'), JSON.stringify({ privacyCache }));
    return cursorPrivacyOn(launcher());
  };
  it('is on only for the modes that keep code out of storage or training; anything unclear is off', () => {
    expect(cursorPrivacyOn(null)).toBe(false);
    expect(cursorPrivacyOn(launcher())).toBe(false);
    expect([1, 2, 3, 4, 0].map((privacyMode) => mode({ ghostMode: false, privacyMode }))).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(mode({ ghostMode: true, privacyMode: 4 })).toBe(true);
    expect(mode(undefined)).toBe(false);
  });
  it('decides whether the chore is told about the project', () => {
    const task = { prompt: 'Sort these', title: 'Sort', outputDir: 'C:/out' };
    expect(grokMessage(task)).toContain('Do not read other folders');
    expect(grokMessage(task)).not.toContain('D:/p');
    expect(grokMessage(task, 'D:/p')).toContain('may read the project D:/p, never change it');
    expect(grokMessage(task)).toMatch(/^Sort these\n/);
  });
});

describe('GrokRunner', () => {
  class FakeChild extends EventEmitter {
    pid = 42;
    exitCode: number | null = null;
    stdout = new EventEmitter();
    stderr = new EventEmitter();
    stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  }
  const setup = () => {
    const child = new FakeChild();
    const spawn = vi.fn(() => child);
    const ended = vi.fn();
    const kill = vi.fn(async () => {});
    const runner = new GrokRunner({ launcher: () => 'C:/c/launcher.cmd', ended, spawn: spawn as never, kill });
    const start = (model = '') => runner.start({ id: 't1', model } as AutoTask, dir, 'the message');
    const close = (output: string, stderr = ''): void => {
      child.stdout.emit('data', Buffer.from(output));
      child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', 0);
    };
    return { child, spawn, ended, kill, runner, start, close };
  };

  it('runs the exact model headless in the given folder, with the message on standard input', () => {
    const h = setup();
    const id = h.start('grok-4.7-xhigh');
    expect(isGrokRun(id)).toBe(true);
    const [, args, options] = h.spawn.mock.calls[0] as unknown as [string, string[], { cwd: string }];
    expect(args.join(' ')).toContain(`--model grok-4.7-low-fast --force --workspace ${dir}`);
    expect(options.cwd).toBe(dir);
    expect(h.child.stdin.end).toHaveBeenCalledWith('the message');
    expect(h.runner.read(id)).toMatchObject({ processing: true });
    h.close(lines(init(), said('42'), done('42')));
    expect(h.runner.read(id)).toEqual({ processing: false, reply: '42', quota: false });
    expect(h.ended).toHaveBeenCalledExactlyOnceWith(id);
    h.runner.forget(id);
    expect(h.runner.read(id)).toBeNull();
  });

  it('refuses an answer of another model, and reports an empty run', () => {
    const wrong = setup();
    const id = wrong.start();
    wrong.close(lines(init('Composer 2.5 Fast'), said('42'), done('42')));
    expect(wrong.runner.read(id)).toMatchObject({
      reply: '',
      error: 'Cursor ran "Composer 2.5 Fast" instead of Grok.',
    });
    const empty = setup();
    empty.start();
    empty.close('', 'unknown option');
    expect(empty.runner.read(id)).toMatchObject({ quota: false, error: 'unknown option' });
  });

  it('treats a used-up or signed-out login as out of usage, so the fallback brand takes over', () => {
    for (const stderr of ['You have hit your usage limit', 'Error: Authentication required']) {
      const h = setup();
      const id = h.start();
      h.close('', stderr);
      expect(h.runner.read(id)).toMatchObject({ quota: true });
    }
  });

  it('stops a run that takes too long, and one that is cancelled', async () => {
    vi.useFakeTimers();
    const slow = setup();
    const id = slow.start();
    await vi.advanceTimersByTimeAsync(GROK_LIMIT_MS);
    expect(slow.kill).toHaveBeenCalledWith(42);
    expect(slow.runner.read(id)?.error).toMatch(/too big for a chore/);
    const cancelled = setup();
    cancelled.start();
    await cancelled.runner.stopAll();
    expect(cancelled.kill).toHaveBeenCalledWith(42);
    cancelled.child.emit('close', 1);
    expect(cancelled.ended).not.toHaveBeenCalled();
  });

  it('says so when Cursor is not set up', () => {
    const runner = new GrokRunner({ launcher: () => null, ended: () => {} });
    expect(() => runner.start({ id: 't', model: '' } as AutoTask, dir, 'x')).toThrow(/not set up/);
  });
});

describe('Grok and the second login in the worker queue', () => {
  const origin = { rootId: 'root', scope: 'p', project: 'D:/p' };
  const harness = (otherLogin?: AutoWorkersDeps['otherLogin']) => {
    const started: AutoTask[] = [];
    const turns = new Map<string, WorkerTurn>();
    const quotas: Record<string, number | null> = {};
    const workers = new AutoWorkers({
      now: () => 1000,
      freeMemory: () => 32 * 1024 ** 3,
      quota: async (brand) => quotas[brand] ?? null,
      ...(otherLogin ? { otherLogin } : {}),
      settings: () => DEFAULT_SETTINGS,
      start: async (task) => {
        if (task.brand === 'claude') task.agentId = task.triedLogins?.length ? 'two' : 'one';
        started.push({ ...task });
        return `conv-${started.length}`;
      },
      continueIn: async () => {},
      read: async (id) => turns.get(id),
      cancel: async () => {},
      dispose: async () => {},
      merge: async () => ({ status: 'merged', message: '' }),
      reviewDiff: async () => '',
      save: () => {},
      changed: () => {},
    });
    const dispatch = async (more: Partial<DispatchInput>): Promise<AutoTask> => {
      const input = { title: 'a', model: '', prompt: 'do', kind: 'other' as const, brand: 'cursor' as const, ...more };
      const task = workers.dispatch(origin, input);
      await workers.pump();
      return task;
    };
    const outOfUsage = async (id: string): Promise<void> => {
      turns.set(id, { processing: false, reply: 'usage limit reached', quota: true });
      await workers.turnEnded(id);
    };
    return { workers, started, quotas, dispatch, outOfUsage };
  };

  it('takes only chores for Grok: no code, a known model, no effort, Claude as stand-in', async () => {
    const h = harness();
    await expect(h.dispatch({ kind: 'code' })).rejects.toThrow(/takes no code/);
    const task = await h.dispatch({ model: 'grok-9-max', effort: 'high' });
    expect(task).toMatchObject({ model: 'grok-4.7-low-fast', fallbackBrand: 'claude' });
    expect(task.effort).toBeUndefined();
    expect((await h.dispatch({ model: 'grok-4.7-medium-fast' })).model).toBe('grok-4.7-medium-fast');
    // Grok never stands in for a part meant for another brand.
    expect((await h.dispatch({ brand: 'claude', fallbackBrand: 'cursor' })).fallbackBrand).toBeUndefined();
  });

  it('gives a chore Grok cannot take to the light setting of the stand-in', async () => {
    const h = harness();
    h.quotas.cursor = 100;
    const task = await h.dispatch({});
    expect(h.started[0]).toMatchObject({ brand: 'claude', switchedFrom: 'cursor' });
    expect(workerSettings(task)).toEqual({ model: 'sonnet', effort: 'low' });
    expect(workerSettings({ ...task, brand: 'codex' })).toEqual({ model: 'gpt-6.3-astra', effort: 'high' });
    expect(taskView(task)).toMatchObject({ brand: 'claude', switchedFrom: 'cursor' });
  });

  it('moves a worker to the second login first, and to the other brand when both are used up', async () => {
    const h = harness((_brand, tried) => !tried.includes('two'));
    const task = await h.dispatch({ brand: 'claude', model: 'opus', effort: 'high', fallbackBrand: 'codex' });
    await h.outOfUsage('conv-1');
    expect(h.started[1]).toMatchObject({ brand: 'claude', agentId: 'two', model: 'opus', triedLogins: ['one'] });
    expect(task.switchedFrom).toBeUndefined();
    await h.outOfUsage('conv-2');
    expect(h.started[2]).toMatchObject({ brand: 'codex', switchedFrom: 'claude' });
    expect(task.triedLogins).toBeUndefined();
  });

  it('counts Grok as available only while Cursor is signed in', async () => {
    const quota = (state: object) => brandQuota({ read: async () => state as CliUsageState }, 'cursor');
    expect(await quota({ cursor: { loggedIn: true, windows: [] } })).toBeNull();
    expect(await quota({ cursor: { loggedIn: false, windows: [] } })).toBe(100);
    expect(await quota({})).toBe(100);
  });

  it('tells the dispatcher when Grok cannot see the project', async () => {
    const h = harness();
    const ask = async (reads: boolean, brand: string) =>
      (
        await handleAutoRequest(
          {
            workers: h.workers,
            grokReadsProject: () => reads,
            resolveCaller: () => 'c',
            conversation: async () => ({ rootId: 'root', worker: false }),
            diff: async () => '',
          },
          '/auto/dispatch',
          { caller: 'k', title: 't', brand, model: '', prompt: 'p', kind: 'other' }
        )
      ).body as { note?: string; error?: string };
    expect((await ask(false, 'cursor')).note).toMatch(/no project files/);
    expect((await ask(true, 'cursor')).note).toBeUndefined();
    expect((await ask(false, 'claude')).note).toBeUndefined();
    expect((await ask(false, 'nobody')).error).toContain('cursor');
  });
});
