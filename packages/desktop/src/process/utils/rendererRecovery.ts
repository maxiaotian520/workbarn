/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ProcessMetric, WebContents } from 'electron';
import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

// 持久化文件：userData/renderer-recovery.json
const STATE_FILE = 'renderer-recovery.json';

// 同一崩溃窗口内的重载退避序列；超出后升级为整个应用重启。
export const RENDERER_RELOAD_BACKOFF_MS = [0, 1000, 3000];

// 距上次崩溃超过此时间后视作新一轮故障，重置重载计数。
export const RENDERER_CRASH_RESET_MS = 60 * 1000;

// 应用级自动重启的最小间隔；窗口内再次触发则放弃自动恢复，避免重启死循环。
export const RENDERER_RELAUNCH_THROTTLE_MS = 5 * 60 * 1000;

export type RendererCrashAction = { kind: 'reload'; delayMs: number } | { kind: 'relaunch' } | { kind: 'give-up' };

export interface RendererRecoveryPolicy {
  onCrash(reason: string): RendererCrashAction;
}

interface RecoveryState {
  lastRelaunchAt?: number;
}

function getStatePath(): string {
  return path.join(app.getPath('userData'), STATE_FILE);
}

function readState(): RecoveryState {
  try {
    const p = getStatePath();
    if (!fs.existsSync(p)) return {};
    const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
    return parsed && typeof parsed === 'object' ? (parsed as RecoveryState) : {};
  } catch {
    return {};
  }
}

function writeState(state: RecoveryState): void {
  try {
    fs.writeFileSync(getStatePath(), JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[RendererRecovery] Failed to write recovery state:', err);
  }
}

/**
 * Decides how to recover from a renderer `render-process-gone` event.
 *
 * Ordinary crashes get an in-place reload with backoff. A `launch-failed`
 * renderer can never be recovered by reloading (the process fails before it
 * starts — e.g. app files were replaced by an update while running), so it
 * escalates straight to an app relaunch. Relaunches are throttled through a
 * timestamp persisted in userData so a fresh process that still cannot launch
 * its renderer gives up instead of relaunch-looping.
 */
export function createRendererRecoveryPolicy(now: () => number = Date.now): RendererRecoveryPolicy {
  let attempts = 0;
  let lastCrashAt = 0;

  const escalate = (t: number): RendererCrashAction => {
    const state = readState();
    if (state.lastRelaunchAt && t - state.lastRelaunchAt < RENDERER_RELAUNCH_THROTTLE_MS) {
      return { kind: 'give-up' };
    }
    writeState({ ...state, lastRelaunchAt: t });
    return { kind: 'relaunch' };
  };

  return {
    onCrash(reason: string): RendererCrashAction {
      const t = now();
      if (t - lastCrashAt > RENDERER_CRASH_RESET_MS) attempts = 0;
      lastCrashAt = t;

      // Reloading spawns another renderer launch attempt, which hits the same
      // failure — retrying in-place would recreate the crash storm.
      if (reason === 'launch-failed') return escalate(t);

      if (attempts >= RENDERER_RELOAD_BACKOFF_MS.length) return escalate(t);
      const delayMs = RENDERER_RELOAD_BACKOFF_MS[attempts];
      attempts++;
      return { kind: 'reload', delayMs };
    },
  };
}

// ---------------------------------------------------------------------------
// Renderer watchdog: a renderer stuck in a long task turns the window white with nothing in the logs (it has not
// crashed, and `unresponsive` only fires much later). The main process probes it every few seconds; a stall is
// logged with the JavaScript call stack and process metrics, and a long one offers to reload just the interface.

/** How often the main process probes the renderer. */
export const WATCHDOG_INTERVAL_MS = 2000;
/** A probe unanswered this long is a stall: it gets logged with a call stack. */
export const WATCHDOG_STALL_MS = 5000;
/** A stall this long offers to reload the interface. */
export const WATCHDOG_ASK_MS = 15000;
/** After the user chooses to keep waiting, do not ask again for this long. */
export const WATCHDOG_SNOOZE_MS = 60000;

export type RendererWatchdogDeps = {
  now: () => number;
  /** Runs a trivial script in the renderer; resolves once its main thread runs it. */
  probe: () => Promise<unknown>;
  /** False while the window is hidden, minimized or destroyed: nothing to watch then. */
  isActive: () => boolean;
  /** The JavaScript call stack of the renderer right now, as text ('' when it cannot be taken). */
  collectStack: () => Promise<string>;
  /** CPU and memory of every process of the app, as text. */
  metrics: () => string;
  /** Asks the user; resolves true to reload the interface. Undefined: never ask (automated runs). */
  askReload?: (stalledSeconds: number) => Promise<boolean>;
  /** Replaces the stuck renderer with a fresh one (background work is not affected). */
  reload: () => void;
  log: (message: string) => void;
};

export type RendererWatchdog = {
  /** One check; run every WATCHDOG_INTERVAL_MS. Exposed for tests. */
  tick: () => Promise<void>;
  start: () => void;
  stop: () => void;
};

export function createRendererWatchdog(deps: RendererWatchdogDeps): RendererWatchdog {
  let probeStartedAt = 0;
  let pending = false;
  let stallLogged = false;
  let asking = false;
  let snoozedUntil = 0;
  let timer: ReturnType<typeof setInterval> | null = null;

  const tick = async (): Promise<void> => {
    const t = deps.now();
    if (!pending) {
      if (!deps.isActive()) return;
      pending = true;
      probeStartedAt = t;
      const started = t;
      deps.probe().then(
        () => {
          if (probeStartedAt !== started) return;
          if (stallLogged)
            deps.log(`[Workbarn] renderer responsive again after ${Math.round((deps.now() - started) / 1000)}s`);
          pending = false;
          stallLogged = false;
        },
        () => {
          // The page was replaced or reloaded: start over with a new probe.
          if (probeStartedAt !== started) return;
          pending = false;
          stallLogged = false;
        }
      );
      return;
    }
    const stalled = t - probeStartedAt;
    if (stalled >= WATCHDOG_STALL_MS && !stallLogged) {
      stallLogged = true;
      const stack = await deps.collectStack().catch((error: unknown) => `(no stack: ${String(error)})`);
      deps.log(
        `[Workbarn] renderer stalled ${Math.round(stalled / 1000)}s (window cannot repaint)\n` +
          `  stack:\n${stack || '  (renderer not running JavaScript: busy in layout, paint or waiting)'}\n` +
          `  processes: ${deps.metrics()}`
      );
    }
    if (stalled >= WATCHDOG_ASK_MS && deps.askReload && !asking && t >= snoozedUntil) {
      asking = true;
      const seconds = Math.round(stalled / 1000);
      const reload = await deps.askReload(seconds).catch(() => false);
      asking = false;
      deps.log(`[Workbarn] renderer stall prompt after ${seconds}s: ${reload ? 'reload' : 'keep waiting'}`);
      if (reload) {
        // Forget this probe: the fresh renderer gets a new one.
        probeStartedAt = 0;
        pending = false;
        stallLogged = false;
        deps.reload();
      } else {
        snoozedUntil = deps.now() + WATCHDOG_SNOOZE_MS;
      }
    }
  };

  return {
    tick,
    start: () => {
      if (!timer) timer = setInterval(() => void tick(), WATCHDOG_INTERVAL_MS);
    },
    stop: () => {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

type PausedEvent = {
  callFrames: { functionName: string; url: string; location: { lineNumber: number; columnNumber: number } }[];
};

const withTimeout = <T>(work: Promise<T>, ms: number, fallback: T): Promise<T> =>
  Promise.race([work, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);

/**
 * The renderer's JavaScript call stack right now, taken through the DevTools protocol (it can interrupt a page
 * stuck in a long task). '' when the renderer is not running JavaScript or the debugger is in use (DevTools open).
 */
export async function collectRendererStack(contents: WebContents, timeoutMs = 3000): Promise<string> {
  const debug = contents.debugger;
  if (debug.isAttached()) return '';
  debug.attach('1.3');
  const onMessage = { handler: (_event: unknown, _method: string, _params: unknown): void => undefined };
  try {
    const paused = new Promise<PausedEvent | null>((resolve) => {
      onMessage.handler = (_event, method, params) => {
        if (method === 'Debugger.paused') resolve(params as PausedEvent);
      };
      debug.on('message', onMessage.handler);
    });
    await withTimeout(debug.sendCommand('Debugger.enable'), timeoutMs, null);
    await withTimeout(debug.sendCommand('Debugger.pause'), timeoutMs, null);
    const event = await withTimeout(paused, timeoutMs, null);
    if (!event) return '';
    await withTimeout(
      debug.sendCommand('Debugger.resume').catch((): null => null),
      timeoutMs,
      null
    );
    return event.callFrames
      .slice(0, 20)
      .map(
        (frame) =>
          `    at ${frame.functionName || '(anonymous)'} (${frame.url.split('/').pop() || '?'}:${frame.location.lineNumber + 1}:${frame.location.columnNumber + 1})`
      )
      .join('\n');
  } finally {
    debug.removeListener('message', onMessage.handler);
    // Detaching also resumes a pause that was still pending.
    try {
      debug.detach();
    } catch {
      /* already detached */
    }
  }
}

/** One line per process: type, pid, CPU and memory (working set). */
export const describeAppMetrics = (metrics: ProcessMetric[]): string =>
  metrics
    .map(
      (m) =>
        `${m.type}${m.name ? '(' + m.name + ')' : ''} pid=${m.pid} cpu=${Math.round(m.cpu.percentCPUUsage)}% mem=${Math.round(m.memory.workingSetSize / 1024)}MB`
    )
    .join('; ');
