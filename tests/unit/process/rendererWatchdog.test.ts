/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 *
 * The renderer watchdog: a renderer stuck in a long task (white window, nothing in the logs) is logged with a call
 * stack after WATCHDOG_STALL_MS, and after WATCHDOG_ASK_MS the user may reload just the interface.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '' } }));

import {
  createRendererWatchdog,
  describeAppMetrics,
  WATCHDOG_ASK_MS,
  WATCHDOG_SNOOZE_MS,
  WATCHDOG_STALL_MS,
  type RendererWatchdogDeps,
} from '@process/utils/rendererRecovery';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = (overrides: Partial<RendererWatchdogDeps> = {}) => {
  let clock = 0;
  let answer: (() => void) | null = null;
  const logs: string[] = [];
  const asked: number[] = [];
  let reply = true;
  const deps: RendererWatchdogDeps = {
    now: () => clock,
    probe: () =>
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
    isActive: () => true,
    collectStack: () => Promise.resolve('    at heavyLoop (index.js:1:2)'),
    metrics: () => 'Tab pid=1 cpu=99% mem=900MB',
    askReload: (seconds) => {
      asked.push(seconds);
      return Promise.resolve(reply);
    },
    reload: vi.fn(),
    log: (m) => logs.push(m),
    ...overrides,
  };
  const dog = createRendererWatchdog(deps);
  return {
    dog,
    deps,
    logs,
    asked,
    at: (ms: number) => (clock = ms),
    respond: async () => {
      answer?.();
      await flush();
    },
    reply: (value: boolean) => (reply = value),
  };
};

describe('renderer watchdog', () => {
  it('stays quiet while the renderer answers', async () => {
    const t = setup();
    for (let ms = 0; ms < 20000; ms += 2000) {
      t.at(ms);
      await t.dog.tick();
      await t.respond();
    }
    expect(t.logs).toEqual([]);
    expect(t.asked).toEqual([]);
  });

  it('logs a stall once with the call stack and process metrics, and its end', async () => {
    const t = setup({ askReload: undefined });
    t.at(0);
    await t.dog.tick(); // probe sent, never answered yet
    t.at(WATCHDOG_STALL_MS - 1);
    await t.dog.tick();
    expect(t.logs).toEqual([]);
    t.at(WATCHDOG_STALL_MS);
    await t.dog.tick();
    t.at(WATCHDOG_STALL_MS + 2000);
    await t.dog.tick();
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toContain('renderer stalled 5s');
    expect(t.logs[0]).toContain('heavyLoop');
    expect(t.logs[0]).toContain('cpu=99%');
    t.at(9000);
    await t.respond();
    expect(t.logs[1]).toContain('renderer responsive again after 9s');
  });

  it('says so when the renderer is not running JavaScript', async () => {
    const t = setup({ collectStack: () => Promise.resolve(''), askReload: undefined });
    await t.dog.tick();
    t.at(WATCHDOG_STALL_MS);
    await t.dog.tick();
    expect(t.logs[0]).toContain('not running JavaScript');
  });

  it('offers a reload after a long stall and reloads when the user agrees', async () => {
    const t = setup();
    await t.dog.tick();
    t.at(WATCHDOG_ASK_MS);
    await t.dog.tick();
    expect(t.asked).toEqual([15]);
    expect(t.deps.reload).toHaveBeenCalledTimes(1);
    // The fresh renderer gets a fresh probe.
    t.at(WATCHDOG_ASK_MS + 2000);
    await t.dog.tick();
    await t.respond();
    expect(t.logs.join('\n')).not.toContain('responsive again');
  });

  it('keeps waiting when asked to, and does not ask again during the snooze', async () => {
    const t = setup();
    t.reply(false);
    await t.dog.tick();
    t.at(WATCHDOG_ASK_MS);
    await t.dog.tick();
    t.at(WATCHDOG_ASK_MS + WATCHDOG_SNOOZE_MS - 1000);
    await t.dog.tick();
    expect(t.asked).toHaveLength(1);
    expect(t.deps.reload).not.toHaveBeenCalled();
    t.at(WATCHDOG_ASK_MS + WATCHDOG_SNOOZE_MS);
    await t.dog.tick();
    expect(t.asked).toHaveLength(2);
  });

  it('never asks in automated runs (no askReload) and does not probe a hidden window', async () => {
    const hidden = setup({ isActive: () => false });
    await hidden.dog.tick();
    hidden.at(60000);
    await hidden.dog.tick();
    expect(hidden.logs).toEqual([]);

    const automated = setup({ askReload: undefined });
    await automated.dog.tick();
    automated.at(60000);
    await automated.dog.tick();
    expect(automated.deps.reload).not.toHaveBeenCalled();
  });

  it('describes process metrics in one line', () => {
    const line = describeAppMetrics([
      { type: 'Browser', pid: 1, cpu: { percentCPUUsage: 3.4 }, memory: { workingSetSize: 204800 } },
      { type: 'Tab', name: 'Workbarn', pid: 2, cpu: { percentCPUUsage: 97.6 }, memory: { workingSetSize: 1048576 } },
    ] as unknown as Parameters<typeof describeAppMetrics>[0]);
    expect(line).toBe('Browser pid=1 cpu=3% mem=200MB; Tab(Workbarn) pid=2 cpu=98% mem=1024MB');
  });
});
