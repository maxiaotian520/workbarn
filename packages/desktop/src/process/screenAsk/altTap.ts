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
 * The Alt key watcher: a tiny Windows program (`native/screen-ask/alt-tap.rs`, packaged as
 * `resources/workbarn/screen-ask-alt-tap.exe`) that polls the keyboard and prints `arm` when Alt alone was tapped
 * once and `fire` when it was tapped a second time right after. It takes one command on its input: `focus <hwnd>`
 * (Windows lets a background process bring a window to the front only through tricks; the watcher does them). This
 * file starts it, reads it, and starts it again when it ends by itself.
 */

/** File name of the packaged watcher (in `resources/workbarn`). */
export const ALT_TAP_EXE = 'screen-ask-alt-tap.exe';

export type AltTapSignal = 'arm' | 'fire';

/** One line of the watcher's output as a signal, or null for anything else. */
export function parseAltTapLine(line: string): AltTapSignal | null {
  const value = line.trim();
  return value === 'arm' || value === 'fire' ? value : null;
}

/** Where the packaged watcher is; null when it is not there (a development run). */
export function findAltTapExe(resourcesPath: string | undefined = process.resourcesPath): string | null {
  if (!resourcesPath) return null;
  const candidate = path.join(resourcesPath, 'workbarn', ALT_TAP_EXE);
  return fs.existsSync(candidate) ? candidate : null;
}

type SpawnWatcher = (exe: string) => ChildProcessWithoutNullStreams;

export type AltTapOptions = {
  exe: string;
  onSignal: (signal: AltTapSignal) => void;
  /** Replaced in tests. */
  spawn?: SpawnWatcher;
  now?: () => number;
};

const spawnHidden: SpawnWatcher = (exe) => spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

export class AltTapWatcher {
  private child: ChildProcessWithoutNullStreams | null = null;
  private stopped = true;
  private restartTimer: NodeJS.Timeout | null = null;
  /** When the watcher ended by itself, newest last (only the last minute matters). */
  private exits: number[] = [];
  private readonly spawnWatcher: SpawnWatcher;
  private readonly now: () => number;

  constructor(private readonly options: AltTapOptions) {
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
      child = this.spawnWatcher(this.options.exe);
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
        const signal = parseAltTapLine(buffered.slice(0, newline));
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
