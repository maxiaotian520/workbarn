/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOGIN_TEXT, isQuotaReply } from '@/common/platformTypes';
import { runCommand } from '../processTools';
import { cliEnv } from '../updates/UsageService';
import { grokModel } from '../updates/routing/autoProfiles';
import type { AutoTask } from './types';
import type { WorkerTurn } from './workerSession';

/**
 * Runs Grok chores of the Auto queue as single headless calls of Cursor's CLI instead of conversations. Measured
 * 2026-12-25: over the conversation protocol Cursor offers Grok only at high effort, silently runs its default model
 * when asked for another strength, and waits for a click before every tool call; headless it takes the exact model
 * and works through. Nothing of the user's memory, mail or project rules is attached.
 */

/** Most subagents one Grok chore may run at once. */
export const GROK_SUBAGENTS = 8;
/** A chore still running after this long is stopped: it is meant to be small. */
export const GROK_LIMIT_MS = 10 * 60_000;
const PREFIX = 'grok:';
const OUTPUT_CHARS = 4_000_000;

export const isGrokRun = (id: string): boolean => id.startsWith(PREFIX);

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Cursor's privacy modes that keep code off its servers or out of training (`aiserver.v1.PrivacyMode` 1 and 2). */
const PRIVATE_MODES: readonly unknown[] = [1, 2];

/**
 * Whether Cursor's Privacy Mode is on, from the setting its CLI keeps next to the launcher (refreshed by the CLI at
 * every start). Anything unclear counts as off: then a chore gets no project folder.
 */
export function cursorPrivacyOn(launcher: string | null): boolean {
  if (!launcher) return false;
  try {
    const file = path.join(path.dirname(launcher), 'cli-config.json');
    const cache = object(object(JSON.parse(fs.readFileSync(file, 'utf8'))).privacyCache);
    return cache.ghostMode === true || PRIVATE_MODES.includes(cache.privacyMode);
  } catch {
    return false;
  }
}

/** The message of a chore: the dispatcher's prompt plus the rules that answer what users report Grok gets wrong. */
export function grokMessage(task: Pick<AutoTask, 'prompt' | 'title' | 'outputDir'>, project?: string): string {
  return [
    task.prompt,
    '',
    '---',
    `Rules of Workbarn for this background chore ("${task.title}"):`,
    '- Do exactly what is asked above, every point of it, and nothing more.',
    `- When it has several independent items, split them over parallel subagents (at most ${GROK_SUBAGENTS}).`,
    `- Create or change files only in ${task.outputDir ?? 'the current folder'}.`,
    project
      ? `- You may read the project ${project}, never change it.`
      : '- Do not read other folders of this computer.',
    '- Nobody reads along: do not ask questions. Before you finish, check your result against every point above.',
    '- End with the result itself, then one line per item you could not do or are unsure about. Never call something done that is not.',
  ].join('\n');
}

/** What a headless run printed (one JSON object per line): the model that ran, its last answer, and any error. */
export function readGrokOutput(output: string): { model: string; reply: string; error: string; finished: boolean } {
  let model = '';
  let reply = '';
  let error = '';
  let finished = false;
  for (const line of output.split('\n')) {
    let row: Json;
    try {
      row = object(JSON.parse(line));
    } catch {
      continue;
    }
    if (row.type === 'system') model = text(row.model) || model;
    // Text before a tool call only announces it; the answer is what follows the last one.
    else if (row.type === 'tool_call') reply = '';
    else if (row.type === 'assistant') {
      const content = object(row.message).content;
      for (const part of Array.isArray(content) ? content.map(object) : []) reply += text(part.text);
    } else if (row.type === 'result') {
      finished = true;
      if (row.is_error === true) error = text(row.result) || 'Grok reported an error.';
      else reply = reply.trim() || text(row.result);
    }
  }
  return { model, reply: reply.trim(), error, finished };
}

type Run = { child: ChildProcess; output: string; stderr: string; turn: WorkerTurn; timer: NodeJS.Timeout };
type Deps = {
  /** Workbarn's launcher of Cursor's CLI, or null when it is not set up. */
  launcher: () => string | null;
  /** A run ended by itself (or was stopped by its time limit). */
  ended: (id: string) => void;
  spawn?: typeof spawn;
  /** Ends a process with everything it started. */
  kill?: (pid: number) => Promise<unknown>;
};

const killTree = (pid: number): Promise<unknown> =>
  process.platform === 'win32'
    ? runCommand('taskkill.exe', ['/PID', String(pid), '/T', '/F'], os.tmpdir(), { timeout: 15_000 })
    : Promise.resolve(process.kill(pid));

export class GrokRunner {
  private readonly runs = new Map<string, Run>();

  constructor(private readonly deps: Deps) {}

  /** Starts a chore in `workspace` and returns the id the queue knows it by. */
  start(task: AutoTask, workspace: string, message: string): string {
    const launcher = this.deps.launcher();
    if (!launcher) throw new Error('Grok is not available: the Cursor CLI is not set up.');
    const id = PREFIX + task.id;
    const asked = grokModel(task.model);
    const args = ['-p', '--output-format', 'stream-json', '--model', asked, '--force', '--workspace', workspace];
    const batch = process.platform === 'win32';
    // The message goes through standard input: a command line is too short for it.
    const child = (this.deps.spawn ?? spawn)(
      batch ? process.env.ComSpec || 'cmd.exe' : launcher,
      batch ? ['/d', '/c', launcher, ...args] : args,
      {
        cwd: workspace,
        env: cliEnv({ CURSOR_CONFIG_DIR: path.dirname(launcher) }),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );
    const run: Run = {
      child,
      output: '',
      stderr: '',
      turn: { processing: true, reply: '', quota: false },
      timer: setTimeout(() => {
        this.settle(id, `Stopped after ${GROK_LIMIT_MS / 60_000} minutes: too big for a chore.`);
        void this.kill(run);
      }, GROK_LIMIT_MS),
    };
    run.timer.unref?.();
    this.runs.set(id, run);
    child.stdout?.on('data', (chunk: Buffer) => {
      run.output = (run.output + chunk.toString()).slice(-OUTPUT_CHARS);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      run.stderr = (run.stderr + chunk.toString()).slice(-4000);
    });
    child.on('error', (error) => this.settle(id, error.message));
    child.on('close', () => this.settle(id));
    child.stdin?.on('error', (): undefined => undefined);
    child.stdin?.end(message);
    return id;
  }

  private settle(id: string, problem?: string): void {
    const run = this.runs.get(id);
    if (!run || !run.turn.processing) return;
    clearTimeout(run.timer);
    const { model, reply, error, finished } = readGrokOutput(run.output);
    // Cursor may run another model than the asked one; such an answer is not passed off as Grok's.
    const wrong = model && !/grok/i.test(model) ? `Cursor ran "${model}" instead of Grok.` : '';
    const failure =
      problem ?? (wrong || error || (finished && reply ? '' : run.stderr.trim().slice(-500) || 'Grok gave no answer.'));
    const notice = failure || reply;
    // A chore whose login is gone or used up goes to its fallback brand, like one that is out of usage.
    const quota = isQuotaReply(notice) || (Boolean(failure) && LOGIN_TEXT.test(failure));
    run.turn = { processing: false, reply: failure ? '' : reply, quota, ...(failure ? { error: failure } : {}) };
    run.output = '';
    this.deps.ended(id);
  }

  /** The state of a run; null when it is not known (Workbarn restarted meanwhile). */
  read(id: string): WorkerTurn | null {
    return this.runs.get(id)?.turn ?? null;
  }

  private async kill(run: Run): Promise<void> {
    if (run.child.pid && run.child.exitCode === null)
      await (this.deps.kill ?? killTree)(run.child.pid).catch((): undefined => undefined);
  }

  /** Stops a run (nothing is reported for it) with every subagent it started. */
  async cancel(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (!run) return;
    clearTimeout(run.timer);
    this.runs.delete(id);
    await this.kill(run);
  }

  forget(id: string): void {
    const run = this.runs.get(id);
    if (run && !run.turn.processing) this.runs.delete(id);
  }

  /** Workbarn is closing: no chore outlives it. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.runs.keys()].map((id) => this.cancel(id)));
  }
}
