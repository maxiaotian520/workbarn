/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { restartDelayMs } from './geometry';

/**
 * The Alt key watcher: a tiny Windows program (`native/screen-ask/alt-hold.rs`, packaged as
 * `resources/workbarn/screen-ask-alt-hold.exe`) that polls the keyboard and prints `arm` when Alt alone has been
 * held a moment, `hold` when it has been held long enough, and `cancel` when Escape is pressed before Alt is let go
 * after that (Windows takes Alt+Escape for itself, so the overlay never sees that key). It also takes commands on its input: `hold-ms <n>`
 * and `focus <hwnd>` (Windows lets a background process bring a window to the front only through tricks; the
 * watcher does them). This file starts it, reads it, and starts it again when it ends by itself.
 */

/** File name of the packaged watcher (in `resources/workbarn`). */
export const ALT_HOLD_EXE = 'screen-ask-alt-hold.exe';

export type AltHoldSignal = 'arm' | 'hold' | 'cancel';

/** One line of the watcher's output as a signal, or null for anything else. */
export function parseAltHoldLine(line: string): AltHoldSignal | null {
  const value = line.trim();
  return value === 'arm' || value === 'hold' || value === 'cancel' ? value : null;
}

/** Where the packaged watcher is; null when it is not there (a development run). */
export function findAltHoldExe(resourcesPath: string | undefined = process.resourcesPath): string | null {
  if (!resourcesPath) return null;
  const candidate = path.join(resourcesPath, 'workbarn', ALT_HOLD_EXE);
  return fs.existsSync(candidate) ? candidate : null;
}

type SpawnWatcher = (exe: string, args: string[]) => ChildProcessWithoutNullStreams;

export type AltHoldOptions = {
  exe: string;
  holdMs: number;
  onSignal: (signal: AltHoldSignal) => void;
  /** Replaced in tests. */
  spawn?: SpawnWatcher;
  now?: () => number;
};

const spawnHidden: SpawnWatcher = (exe, args) =>
  spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

export class AltHoldWatcher {
  private child: ChildProcessWithoutNullStreams | null = null;
  private stopped = true;
  private restartTimer: NodeJS.Timeout | null = null;
  /** When the watcher ended by itself, newest last (only the last minute matters). */
  private exits: number[] = [];
  private holdMs: number;
  private readonly spawnWatcher: SpawnWatcher;
  private readonly now: () => number;

  constructor(private readonly options: AltHoldOptions) {
    this.holdMs = options.holdMs;
    this.spawnWatcher = options.spawn ?? spawnHidden;
    this.now = options.now ?? Date.now;
  }

  /** Whether the watcher is meant to run (it may be waiting to be started again). */
  get running(): boolean {
    return !this.stopped;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.launch();
  }

  /** Ends the watcher for good (until `start`). Closing its input makes it exit; it is killed as well. */
  stop(): void {
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // Already closed.
    }
    if (child.exitCode === null && !child.killed) child.kill();
  }

  setHoldMs(holdMs: number): void {
    this.holdMs = holdMs;
    this.send(`hold-ms ${holdMs}`);
  }

  /** Asks the watcher to bring this window (its handle as a decimal number) to the front. */
  focus(hwnd: string): void {
    if (/^\d+$/.test(hwnd) && hwnd !== '0') this.send(`focus ${hwnd}`);
  }

  private send(line: string): void {
    const child = this.child;
    if (!child || !child.stdin.writable) return;
    child.stdin.write(line + '\n');
  }

  private launch(): void {
    if (this.stopped || this.child) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.spawnWatcher(this.options.exe, ['--hold-ms', String(this.holdMs)]);
    } catch (error) {
      console.warn('[ScreenAsk] The Alt key watcher did not start:', error);
      this.ended(null);
      return;
    }
    this.child = child;
    // A closed pipe (the watcher exited) must not take Workbarn down.
    child.stdin.on('error', () => {});
    child.stderr.on('data', () => {});
    let buffered = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const signal = parseAltHoldLine(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        if (signal && this.child === child) this.options.onSignal(signal);
        newline = buffered.indexOf('\n');
      }
    });
    let done = false;
    const finish = (detail: unknown): void => {
      if (done) return;
      done = true;
      if (this.child !== child) return;
      this.child = null;
      this.ended(detail);
    };
    child.on('error', (error) => finish(error));
    child.on('exit', (code) => finish(code));
  }

  /** The watcher ended without being asked to: it is started again after a pause that grows with repeated exits. */
  private ended(detail: unknown): void {
    if (this.stopped) return;
    const now = this.now();
    this.exits = [...this.exits.filter((at) => now - at < 60_000), now];
    const delay = restartDelayMs(this.exits, now);
    console.warn(`[ScreenAsk] The Alt key watcher ended (${String(detail)}); starting it again in ${delay} ms.`);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.launch();
    }, delay);
    this.restartTimer.unref?.();
  }
}
