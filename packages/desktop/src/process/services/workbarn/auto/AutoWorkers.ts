import { randomUUID } from 'node:crypto';
import type { AutoTasksView } from '@/common/platformTypes';
import {
  DEFAULT_SETTINGS,
  FINAL_STATES,
  READY_STATES,
  taskView,
  type AutoBrand,
  type AutoSettings,
  type AutoTask,
  type AutoWaitReason,
  type MergeResult,
} from './types';
import { AUTO_BRANDS } from '@/common/platformTypes';
import { AUTO_NEVER_EFFORTS, GEMINI_STANDARD_MODEL, grokModel } from '../updates/routing/autoProfiles';
import { enforceCodexModel } from '../updates/routing/codexPolicy';
import { otherBrand, parseVerdict, reviewPrompt } from './review';
import type { MergeOptions } from './worktrees';
import type { WorkerTurn } from './workerSession';

const GB = 1024 ** 3;
/** A worker started this recently has not used its memory yet: RAMP_RESERVE_GB of free memory counts as taken. */
const RAMP_MS = 60_000;
const RAMP_RESERVE_GB = 1;
/** Most review findings kept on the reviewed task (and shown on the card). */
const FINDINGS_CHARS = 8000;
/** A running worker without a turn end for this long is checked by reading its conversation (missed events). */
const POLL_AFTER_MS = 60_000;

/** What a dispatcher asks for (`auto_dispatch`). */
export type DispatchInput = {
  title: string;
  brand: AutoBrand;
  model: string;
  effort?: string;
  prompt: string;
  kind: 'code' | 'other';
  dependsOn?: string[];
  fallbackBrand?: AutoBrand;
};

/** Who dispatches: the dispatcher's thread root, memory scope and project folder. */
export type DispatchOrigin = { rootId: string; scope: string; project?: string };

/** Everything outside the queue: time, memory, quotas, the backend, git, storage and the renderer. */
export type AutoWorkersDeps = {
  now: () => number;
  /** Free memory in bytes (`os.freemem()`). */
  freeMemory: () => number;
  /** Highest usage percent of a brand's limit windows; null when unknown. */
  quota: (brand: AutoBrand) => Promise<number | null>;
  /** Whether another login of the brand, not one of `tried`, still has room. */
  otherLogin?: (brand: AutoBrand, tried: readonly string[]) => boolean;
  settings: () => AutoSettings;
  /** Prepares the task's place (worktree or output folder) and opens its worker conversation; returns its id. */
  start: (task: AutoTask) => Promise<string>;
  /** Sends the next task of a chain into the conversation of the task before it. */
  continueIn: (task: AutoTask, conversationId: string) => Promise<void>;
  read: (conversationId: string) => Promise<WorkerTurn | null | undefined>;
  cancel: (conversationId: string) => Promise<unknown>;
  /** Deletes a finished task's worker conversation, worktree and branch (after `keepDays`). */
  dispose: (task: AutoTask) => Promise<void>;
  merge: (task: AutoTask, options: MergeOptions) => Promise<MergeResult>;
  /** The change of a code task for its cross-brand review prompt (worktrees.ts `reviewDiff`). */
  reviewDiff: (task: AutoTask) => Promise<string>;
  save: (tasks: AutoTask[]) => void;
  /** The tasks of one root changed. */
  changed: (view: AutoTasksView) => void;
};

/**
 * The queue of Auto worker tasks (design §4.3). `pump()` starts queued tasks while
 *  - fewer than `maxWorkers` (4) run;
 *  - free memory is at least `memoryFloorGb` (6 GB) — but one worker may always start when none runs; every worker
 *    started in the last 60 s counts as 1 GB taken (it has not used its memory yet), so several cannot start at once;
 *  - their brand's usage is below `quotaLimit` (90 %), else they switch to their `fallbackBrand` or wait;
 *  - every task in `dependsOn` is finished; a task that depends on exactly one task of the same brand and model
 *    continues in that task's worker conversation (and worktree) instead of a new one.
 * The owner calls `pump()` every 5 s and `turnEnded()` on every finished turn.
 *
 * Merging (`merge`, see worktrees.ts `mergeTask`): a risky change gets a review task on the other brand, dispatched
 * here, never self-reported by the dispatcher; a change the review rejects or that needs the user waits as
 * `waiting_user` until the user clicks "Allow merge" / "Don't merge" on the progress card (`decide`). Reviews and
 * approvals hold only for the branch HEAD they were given for.
 */
export class AutoWorkers {
  private readonly tasks = new Map<string, AutoTask>();
  private pumpRun: Promise<void> | null = null;
  private pumpAgain = false;
  /** Merges in flight per task: a second call (the user's click and the dispatcher's auto_merge) joins the first. */
  private readonly merging = new Map<string, Promise<MergeResult>>();

  constructor(
    private readonly deps: AutoWorkersDeps,
    stored: AutoTask[] = []
  ) {
    const now = deps.now();
    for (const task of stored) {
      // A worker cut off by a restart lost its turn; the dispatcher decides whether to dispatch it again.
      if (task.state === 'running')
        Object.assign(task, { state: 'failed', endedAt: now, error: 'Interrupted: Workbarn restarted.' });
      this.tasks.set(task.id, task);
    }
  }

  private settings(): AutoSettings {
    return { ...DEFAULT_SETTINGS, ...this.deps.settings() };
  }

  list(rootId?: string): AutoTask[] {
    return [...this.tasks.values()]
      .filter((task) => !rootId || task.rootId === rootId)
      .toSorted((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): AutoTask | undefined {
    return this.tasks.get(id);
  }

  view(rootId: string): AutoTasksView {
    return { rootId, tasks: this.list(rootId).map(taskView) };
  }

  /** Queues a task; returns it. Dependencies must be tasks of the same dispatcher. */
  dispatch(
    origin: DispatchOrigin,
    input: DispatchInput,
    extra: Pick<AutoTask, 'reviewOf' | 'startedBy'> = {}
  ): AutoTask {
    const title = input.title.trim().slice(0, 120);
    const prompt = input.prompt.trim();
    if (!title || !prompt) throw new Error('A task needs a title and a prompt.');
    if (!AUTO_BRANDS.includes(input.brand)) throw new Error(`brand must be one of: ${AUTO_BRANDS.join(', ')}.`);
    if (input.kind !== 'code' && input.kind !== 'other') throw new Error('kind must be "code" or "other".');
    const gemini = input.brand === 'antigravity';
    if (gemini && input.kind === 'code')
      throw new Error('antigravity (Gemini) takes no code parts; use claude or codex for them.');
    const grok = input.brand === 'cursor';
    if (grok && input.kind === 'code')
      throw new Error('cursor (Grok) takes no code parts, only small chores; use claude or codex for them.');
    // A dispatcher that names no stand-in for Gemini or Grok gets Claude: they may be signed out or out of usage.
    const asked = input.fallbackBrand ?? ((gemini || grok) && extra.startedBy !== 'user' ? 'claude' : undefined);
    // Grok never stands in for the brand a part was meant for.
    const fallbackBrand = asked === 'cursor' ? undefined : asked;
    const dependsOn = [...new Set(input.dependsOn ?? [])];
    for (const id of dependsOn)
      if (this.tasks.get(id)?.rootId !== origin.rootId) throw new Error(`Unknown task in dependsOn: ${id}`);
    const task: AutoTask = {
      id: `t${this.deps.now().toString(36)}${randomUUID().slice(0, 6)}`,
      rootId: origin.rootId,
      scope: origin.scope,
      ...(origin.project ? { project: origin.project } : {}),
      title,
      brand: input.brand,
      // Temporary Codex rule: a worker part is never trivial, so a blocked or pre-6.1 Codex model becomes the main one.
      model:
        input.brand === 'codex'
          ? (enforceCodexModel(input.model.trim(), 'moderate', []) ?? input.model.trim())
          : grok
            ? grokModel(input.model)
            : input.model.trim() || (gemini ? GEMINI_STANDARD_MODEL : ''),
      // Auto never runs a worker above high effort (user decision 2026-12-11); a message the user sent while the agent
      // was busy keeps the effort the user picked.
      // Gemini and Grok have no separate effort (it is part of the model id).
      ...(input.effort && !gemini && !grok
        ? {
            effort:
              extra.startedBy !== 'user' && AUTO_NEVER_EFFORTS.includes(input.effort.trim())
                ? 'high'
                : input.effort.trim(),
          }
        : {}),
      prompt,
      kind: input.kind,
      dependsOn,
      // A review must stay on the other brand: it never falls back to the reviewed task's brand.
      // Code never falls back to Gemini.
      ...(fallbackBrand &&
      fallbackBrand !== input.brand &&
      !extra.reviewOf &&
      !(fallbackBrand === 'antigravity' && input.kind === 'code')
        ? { fallbackBrand }
        : {}),
      ...(extra.reviewOf ? { reviewOf: extra.reviewOf } : {}),
      ...(extra.startedBy ? { startedBy: extra.startedBy } : {}),
      state: 'queued',
      createdAt: this.deps.now(),
    };
    this.tasks.set(task.id, task);
    this.changed(task.rootId);
    void this.pump();
    return task;
  }

  /** Stops a task (queued or running); tasks that depend on it fail when the queue reaches them. */
  async cancel(id: string, by: 'dispatcher' | 'user' = 'dispatcher'): Promise<AutoTask> {
    await this.cancelAll([id], by);
    return this.require(id);
  }

  /**
   * Cancels several tasks at once: all are taken off the queue before anything is waited for, so ending one never
   * starts the next. Returns how many workers could not be ended (they may still run).
   */
  async cancelAll(ids: string[], by: 'dispatcher' | 'user'): Promise<number> {
    const live = ids.map((id) => this.require(id)).filter((task) => !FINAL_STATES.has(task.state));
    const conversations = live.flatMap((task) =>
      task.state === 'running' && task.conversationId ? [task.conversationId] : []
    );
    for (const task of live) this.finish(task, { state: 'cancelled', error: `Cancelled by the ${by}.` });
    const results = await Promise.allSettled(conversations.map((id) => this.deps.cancel(id)));
    const failed = results.filter((result) => result.status === 'rejected');
    for (const result of failed) console.warn('[AutoWorkers] Could not end a cancelled worker', result.reason);
    void this.pump();
    return failed.length;
  }

  /**
   * Runs `auto_merge` for a finished code task and records the outcome. The user's approval and an approving review
   * are passed on with the HEAD they were given for; a risky change without a valid review gets one (see `reviewStep`).
   */
  merge(id: string): Promise<MergeResult> {
    const running = this.merging.get(id);
    if (running) return running;
    const run = this.mergeOnce(id).finally(() => this.merging.delete(id));
    this.merging.set(id, run);
    return run;
  }

  private async mergeOnce(id: string): Promise<MergeResult> {
    const task = this.require(id);
    if (task.reviewOf)
      return {
        status: 'not_mergeable',
        message: `This is a review task; merge the task it reviewed (${task.reviewOf}).`,
      };
    if (task.state !== 'done' && task.state !== 'waiting_user')
      return { status: 'not_mergeable', message: `Task is ${task.state}; only finished tasks can be merged.` };
    const sharing = this.list(task.rootId).filter(
      (other) => other !== task && other.worktree?.path === task.worktree?.path && !FINAL_STATES.has(other.state)
    );
    if (task.worktree && sharing.length)
      return {
        status: 'not_mergeable',
        message: `Its worktree is still used by ${sharing.map((other) => other.id).join(', ')}; merge the last task of the chain.`,
      };
    const review = task.review ? this.tasks.get(task.review.taskId) : undefined;
    const approved = review?.state === 'done' && parseVerdict(review.result ?? '').verdict === 'approve';
    const options: MergeOptions = {
      ...(task.approval ? { approvedHead: task.approval.head } : {}),
      ...(approved && task.review ? { reviewedHead: task.review.head } : {}),
    };
    const merged = await this.deps.merge(task, options);
    const result = merged.status === 'review_required' ? await this.reviewStep(task, merged) : merged;
    task.merge = result;
    task.pending = undefined;
    if (result.status === 'merged' || result.status === 'nothing_to_merge') {
      // The chain's earlier tasks shared the worktree: they are merged with it.
      for (const other of this.list(task.rootId))
        if (other.worktree && other.worktree.path === task.worktree?.path) {
          other.state = 'merged';
          other.pending = undefined;
          other.worktree = undefined;
        }
      task.state = 'merged';
      task.worktree = undefined;
    } else if (result.status === 'needs_user' || result.status === 'review_changes') {
      task.state = 'waiting_user';
      task.pending = {
        kind: result.status,
        reasons: (result.status === 'needs_user' ? result.needsUser : result.risky) ?? [],
        head: result.head ?? '',
        ...(result.findings ? { findings: result.findings } : {}),
      };
    } else if (task.state === 'waiting_user') task.state = 'done';
    this.save();
    this.changed(task.rootId);
    return result;
  }

  /**
   * A risky change without a valid review: the review for this HEAD is still running → `review_running`; it asked
   * for changes (or gave no verdict) → `review_changes` with its findings; none yet, failed, or for an older HEAD →
   * a new review task on the other brand → `review_running`.
   */
  private async reviewStep(task: AutoTask, result: MergeResult): Promise<MergeResult> {
    const head = result.head ?? '';
    const facts = {
      ...(result.needsUser ? { needsUser: result.needsUser } : {}),
      ...(result.risky ? { risky: result.risky } : {}),
      ...(result.changedFiles !== undefined ? { changedFiles: result.changedFiles } : {}),
      ...(result.changedLines !== undefined ? { changedLines: result.changedLines } : {}),
      head,
    };
    const previous = task.review ? this.tasks.get(task.review.taskId) : undefined;
    if (previous && task.review?.head === head) {
      if (previous.state === 'queued' || previous.state === 'running')
        return {
          status: 'review_running',
          message: `The cross-brand review (${previous.brand}, task ${previous.id}) is ${previous.state}. Wait for it (auto_wait on ${previous.id}), then call auto_merge again.`,
          reviewTaskId: previous.id,
          ...facts,
        };
      if (previous.state === 'done') {
        const { verdict, findings } = parseVerdict(previous.result ?? '');
        return {
          status: 'review_changes',
          message: `${verdict ? `The ${previous.brand} review asked for changes` : `The ${previous.brand} review gave no VERDICT line, so it counts as asking for changes`}; nothing was merged. Either dispatch a fix task with dependsOn ["${task.id}"] (same brand and model: it continues in the same worktree), wait for it and call auto_merge again (the new HEAD gets a fresh review), or tell the user they can still click "Allow merge" on this task in the progress card. Put the findings in your summary.`,
          reviewTaskId: previous.id,
          findings: findings.slice(0, FINDINGS_CHARS),
          ...facts,
        };
      }
    }
    // A review of an older HEAD that is still going is of no use any more.
    if (previous && (previous.state === 'queued' || previous.state === 'running'))
      await this.cancel(previous.id).catch((): undefined => undefined);
    const diff = await this.deps
      .reviewDiff(task)
      .catch((): string => '(The diff could not be read; read it in the worktree.)');
    const reviewer = otherBrand(task.brand);
    // The dispatcher's model for that brand, when it used one; else the brand's default model.
    const sample = this.list(task.rootId).findLast(
      (other) => other.brand === reviewer && !other.switchedFrom && !!other.model
    );
    const review = this.dispatch(
      { rootId: task.rootId, scope: task.scope, ...(task.project ? { project: task.project } : {}) },
      {
        title: `Review: ${task.title}`.slice(0, 120),
        brand: reviewer,
        model: sample?.model ?? '',
        ...(sample?.effort ? { effort: sample.effort } : {}),
        prompt: reviewPrompt(task, head, diff, result.risky ?? []),
        kind: 'other',
      },
      { reviewOf: task.id }
    );
    task.review = { taskId: review.id, head };
    return {
      status: 'review_running',
      message: `Risky change (${(result.risky ?? []).join(', ')}): Workbarn dispatched a review of HEAD ${head.slice(0, 12)} to ${reviewer} (task ${review.id}). Do not review it yourself; wait for it (auto_wait on ${review.id}), then call auto_merge again.`,
      reviewTaskId: review.id,
      ...facts,
    };
  }

  /**
   * The user's answer on the progress card to a task waiting for them: `allow` records the approval for the branch
   * HEAD the task waits with and merges at once; `decline` marks it `declined` (never merged; its worktree stays
   * until the normal `keepDays` clean-up, so nothing is lost by a mis-click).
   */
  async decide(id: string, decision: 'allow' | 'decline'): Promise<AutoTask> {
    const task = this.require(id);
    // A merge the dispatcher started first finishes before the user's answer applies (it may change what waits).
    await this.merging.get(id)?.catch((): undefined => undefined);
    if (task.state !== 'waiting_user' || !task.pending) throw new Error(`Task ${id} does not wait for a decision.`);
    if (decision === 'decline') {
      this.finish(task, {
        state: 'declined',
        pending: undefined,
        merge: { status: 'not_mergeable', message: 'The user decided not to merge this change.' },
      });
      void this.pump();
      return task;
    }
    task.approval = { head: task.pending.head, at: this.deps.now() };
    this.save();
    await this.merge(id);
    return task;
  }

  /** A turn ended somewhere: if it is a worker's, its answer is read and the task finishes. */
  async turnEnded(conversationId: string): Promise<void> {
    const task = this.list().find((item) => item.state === 'running' && item.conversationId === conversationId);
    if (!task) return;
    const turn = await this.deps.read(conversationId);
    if (turn === undefined || turn?.processing) return;
    this.complete(task, turn);
    await this.pump();
  }

  private complete(task: AutoTask, turn: WorkerTurn | null): void {
    if (task.state !== 'running') return;
    if (turn === null) return this.finish(task, { state: 'failed', error: 'The worker conversation was deleted.' });
    if (turn.quota && task.agentId) {
      const tried = [...(task.triedLogins ?? []), task.agentId];
      if (this.deps.otherLogin?.(task.brand, tried)) {
        // This login is used up but the brand has another one: start again there, with the same model.
        Object.assign(task, { triedLogins: tried, state: 'queued' });
        task.agentId = undefined;
        task.conversationId = undefined;
        task.startedAt = undefined;
        this.save();
        this.changed(task.rootId);
        return;
      }
    }
    if (turn.quota && task.fallbackBrand && !task.switchedFrom) {
      // Out of usage: start again on the fallback brand (a new conversation; the worktree stays).
      task.switchedFrom = task.brand;
      task.brand = task.fallbackBrand;
      task.state = 'queued';
      task.agentId = undefined;
      task.triedLogins = undefined;
      task.conversationId = undefined;
      task.startedAt = undefined;
      this.save();
      this.changed(task.rootId);
      return;
    }
    const error = turn.error?.slice(0, 500);
    if (turn.quota)
      return this.finish(task, { state: 'failed', error: error ?? turn.reply.slice(0, 500), result: turn.reply });
    if (error) return this.finish(task, { state: 'failed', error });
    this.finish(task, { state: 'done', result: turn.reply });
    this.mergeForUser(task);
  }

  /**
   * A task the user started (no dispatcher to call auto_merge) is merged when it finishes, and again when the review
   * a risky change got is done; what needs the user waits on the progress card as usual.
   */
  private mergeForUser(task: AutoTask): void {
    const owner = task.reviewOf ? this.tasks.get(task.reviewOf) : task;
    if (owner?.startedBy !== 'user' || owner.kind !== 'code') return;
    if (owner.state !== 'done') return;
    void this.merge(owner.id).catch((): undefined => undefined);
  }

  /**
   * Whether another worker may start now: below the worker limit and, counting workers still loading, above the
   * free-memory floor (the conversation's own agent already runs, so the floor always applies here).
   */
  capacity(): { ok: true } | { ok: false; reason: 'capacity' | 'memory' } {
    const settings = this.settings();
    const running = this.list().filter((item) => item.state === 'running' || item.state === 'queued').length;
    if (running >= settings.maxWorkers) return { ok: false, reason: 'capacity' };
    if (this.freeAfterRampUp() < settings.memoryFloorGb * GB) return { ok: false, reason: 'memory' };
    return { ok: true };
  }

  private finish(task: AutoTask, patch: Partial<AutoTask>): void {
    Object.assign(task, patch, { endedAt: this.deps.now() });
    this.save();
    this.changed(task.rootId);
  }

  /**
   * Starts what may start now (see the class comment); also checks running workers whose turn end was missed. A call
   * during a pass makes one more pass and resolves with it.
   */
  pump(): Promise<void> {
    if (this.pumpRun) {
      this.pumpAgain = true;
      return this.pumpRun;
    }
    this.pumpRun = (async () => {
      try {
        do {
          this.pumpAgain = false;
          await this.pumpOnce();
        } while (this.pumpAgain);
      } finally {
        this.pumpRun = null;
      }
    })();
    return this.pumpRun;
  }

  private async pumpOnce(): Promise<void> {
    const settings = this.settings();
    const now = this.deps.now();
    for (const task of this.list().filter((item) => item.state === 'running'))
      if (task.conversationId && now - (task.startedAt ?? now) > POLL_AFTER_MS) {
        const turn = await this.deps.read(task.conversationId);
        if (turn === null || (turn && !turn.processing && (turn.reply || turn.error))) this.complete(task, turn);
      }
    const quotas = new Map<AutoBrand, number | null>();
    const quota = async (brand: AutoBrand): Promise<number | null> => {
      if (!quotas.has(brand)) quotas.set(brand, await this.deps.quota(brand).catch((): null => null));
      return quotas.get(brand) ?? null;
    };
    for (const task of this.list().filter((item) => item.state === 'queued')) {
      const running = this.list().filter((item) => item.state === 'running').length;
      const dependencies = task.dependsOn.map((id) => this.tasks.get(id));
      const broken = dependencies.find(
        (dep) => !dep || dep.state === 'failed' || dep.state === 'cancelled' || dep.state === 'declined'
      );
      if (broken !== undefined || dependencies.some((dep) => !dep)) {
        this.finish(task, {
          state: 'failed',
          error: `A task it depends on did not finish (${broken?.id ?? 'unknown'}).`,
        });
        continue;
      }
      if (dependencies.some((dep) => !READY_STATES.has(dep!.state))) {
        this.wait(task, 'dependency');
        continue;
      }
      if (running >= settings.maxWorkers) {
        this.wait(task, 'capacity');
        continue;
      }
      // One worker may always start: with none running the queue would otherwise wait for memory forever.
      if (running > 0 && this.freeAfterRampUp() < settings.memoryFloorGb * GB) {
        this.wait(task, 'memory');
        continue;
      }
      const used = await quota(task.brand);
      if (used !== null && used >= settings.quotaLimit) {
        const fallback = task.fallbackBrand;
        const fallbackUsed = fallback ? await quota(fallback) : null;
        if (!fallback || (fallbackUsed !== null && fallbackUsed >= settings.quotaLimit)) {
          this.wait(task, 'quota');
          continue;
        }
        task.switchedFrom = task.brand;
        task.brand = fallback;
      }
      await this.launch(task, dependencies as AutoTask[]);
    }
  }

  /** Free memory minus RAMP_RESERVE_GB for every worker started in the last RAMP_MS (it is still loading). */
  private freeAfterRampUp(): number {
    const now = this.deps.now();
    const starting = this.list().filter(
      (task) => task.state === 'running' && task.startedAt !== undefined && now - task.startedAt < RAMP_MS
    ).length;
    return this.deps.freeMemory() - starting * RAMP_RESERVE_GB * GB;
  }

  private wait(task: AutoTask, reason: AutoWaitReason): void {
    if (task.waitReason === reason) return;
    task.waitReason = reason;
    this.save();
    this.changed(task.rootId);
  }

  /** The dependency whose worker conversation the task continues in, if any (one dependency, same brand and model). */
  private chainFrom(task: AutoTask, dependencies: AutoTask[]): AutoTask | undefined {
    if (dependencies.length !== 1) return undefined;
    const [previous] = dependencies;
    const busy = this.list().some(
      (other) => other.state === 'running' && other.conversationId === previous.conversationId
    );
    const same =
      previous.conversationId &&
      // A Grok chore is a single run without a conversation to go on in.
      task.brand !== 'cursor' &&
      (previous.state === 'done' || previous.state === 'waiting_user') &&
      previous.brand === task.brand &&
      previous.model === task.model &&
      previous.kind === task.kind &&
      !task.switchedFrom;
    return same && !busy ? previous : undefined;
  }

  private async launch(task: AutoTask, dependencies: AutoTask[]): Promise<void> {
    const previous = this.chainFrom(task, dependencies);
    Object.assign(task, { state: 'running', startedAt: this.deps.now(), waitReason: undefined });
    this.save();
    this.changed(task.rootId);
    try {
      if (previous?.conversationId) {
        // A fix continuing a change that waited for the user: the old question is moot (the HEAD will change).
        if (previous.state === 'waiting_user') Object.assign(previous, { state: 'done', pending: undefined });
        task.conversationId = previous.conversationId;
        task.agentId = previous.agentId;
        if (previous.worktree) task.worktree = previous.worktree;
        if (previous.outputDir) task.outputDir = previous.outputDir;
        await this.deps.continueIn(task, previous.conversationId);
      } else task.conversationId = await this.deps.start(task);
      // Cancelled while its conversation was being opened: stop the worker that just started.
      if (task.state !== 'running' && task.conversationId)
        await this.deps.cancel(task.conversationId).catch((): undefined => undefined);
      this.save();
    } catch (error) {
      this.finish(task, { state: 'failed', error: (error as Error).message || String(error) });
    }
  }

  /** Deletes what finished tasks left behind once they are `keepDays` old, and forgets them. */
  async sweep(): Promise<void> {
    const keepMs = this.settings().keepDays * 24 * 60 * 60_000;
    const now = this.deps.now();
    const roots = new Set<string>();
    for (const task of this.list()) {
      if (!FINAL_STATES.has(task.state) || now - (task.endedAt ?? now) < keepMs) continue;
      // A conversation shared by a chain goes with its last task.
      const sharing = this.list().some(
        (other) =>
          other !== task && other.conversationId === task.conversationId && now - (other.endedAt ?? now) < keepMs
      );
      if (sharing && task.conversationId) continue;
      try {
        await this.deps.dispose(task);
      } catch (error) {
        console.warn('[AutoWorkers] Could not clean up task', task.id, error);
        continue;
      }
      this.tasks.delete(task.id);
      roots.add(task.rootId);
    }
    if (!roots.size) return;
    this.save();
    for (const root of roots) this.changed(root);
  }

  private require(id: string): AutoTask {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Unknown task ${id}.`);
    return task;
  }

  private save(): void {
    this.deps.save(this.list());
  }

  private changed(rootId: string): void {
    this.deps.changed(this.view(rootId));
  }
}
