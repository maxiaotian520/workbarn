import { DEFAULT_CODEX_EFFORT, DEFAULT_CODEX_MODEL, autoEfforts } from '@/common/platformTypes';
import { GEMINI_STANDARD_MODEL } from '../updates/routing/autoProfiles';
import type {
  AutoBrand,
  AutoPendingView,
  AutoRiskReason,
  AutoTaskState,
  AutoTaskView,
  AutoWaitReason,
} from '@/common/platformTypes';

/**
 * Auto agent phase 2 (design: docs/superpowers/specs/2026-12-05-auto-agent-design.md §4): a dispatcher conversation
 * splits a big task into worker tasks (memory MCP tools `auto_*`), Workbarn runs each in a hidden background
 * conversation, and code tasks work in their own git worktree that is merged back after the tests pass.
 */

export type { AutoBrand, AutoRiskReason, AutoTaskState, AutoWaitReason };

/** States after which a task never runs again (`done` may still be merged). */
export const FINAL_STATES: ReadonlySet<AutoTaskState> = new Set([
  'done',
  'failed',
  'cancelled',
  'waiting_user',
  'merged',
  'declined',
]);
/** States a dependency may be in for the task after it to start: its work is finished. */
export const READY_STATES: ReadonlySet<AutoTaskState> = new Set(['done', 'waiting_user', 'merged']);

/** The git worktree of a code task (shared by a dependency chain that continues in the same worker). */
export type AutoWorktree = {
  /** The project's repository root. */
  repo: string;
  path: string;
  branch: string;
  /** Commit the branch started from. */
  base: string;
  /** Dependency folders (node_modules) linked into the worktree; removed before the worktree. */
  links: string[];
  /** The task that created it (the chain's first task). */
  owner: string;
};

export type AutoTask = {
  id: string;
  /** The dispatcher's conversation (its thread root when the agent was switched). */
  rootId: string;
  /** The memory scope of the dispatcher; workers share it. */
  scope: string;
  /** The dispatcher's project folder, when it has one. */
  project?: string;
  title: string;
  brand: AutoBrand;
  model: string;
  effort?: string;
  prompt: string;
  kind: 'code' | 'other';
  dependsOn: string[];
  fallbackBrand?: AutoBrand;
  /** The brand was switched to `fallbackBrand` (quota); the dispatcher's model was for the other brand. */
  switchedFrom?: AutoBrand;
  state: AutoTaskState;
  waitReason?: AutoWaitReason;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  /** The worker conversation (Grok: its headless run, see grokRunner.ts). */
  conversationId?: string;
  /** The login (agent) the worker runs on, and the brand's logins that turned out to be used up. */
  agentId?: string;
  triedLogins?: string[];
  worktree?: AutoWorktree;
  /** Non-code tasks write what they produce here. */
  outputDir?: string;
  /** The worker's final answer. */
  result?: string;
  error?: string;
  /** Last merge attempt, as `auto_merge` returned it. */
  merge?: MergeResult;
  /** While `waiting_user`: what waits for the user, and the branch HEAD it is about. */
  pending?: AutoPendingView & { head: string };
  /** The user's "Allow merge": valid only while the branch HEAD is still this commit. */
  approval?: { head: string; at: number };
  /** The cross-brand review auto_merge dispatched for this task, and the branch HEAD it reviews. */
  review?: { taskId: string; head: string };
  /** A review task: the task whose change it reviews (never merged itself). */
  reviewOf?: string;
  /**
   * Started for a message the user sent while the conversation's agent was busy (run in parallel), not by an agent
   * dispatching: no dispatcher merges it, so Workbarn merges its code change itself when it finishes.
   */
  startedBy?: 'user';
};

/**
 * What `auto_merge` decided. worktrees.ts `mergeTask` answers `review_required` when a risky change has no valid
 * review; AutoWorkers turns that into `review_running` (it dispatched the review) or `review_changes` (the review
 * asked for changes), so the dispatcher never sees `review_required`.
 */
export type MergeResult = {
  status:
    | 'merged'
    | 'nothing_to_merge'
    | 'needs_user'
    | 'review_required'
    | 'review_running'
    | 'review_changes'
    | 'tests_failed'
    | 'conflict'
    | 'not_mergeable';
  message: string;
  /** Why the user must confirm (business data, ERP, migrations, deleted folders). */
  needsUser?: AutoRiskReason[];
  /** Why another brand reviews first (the above plus security, permissions, concurrency, size, untested). */
  risky?: AutoRiskReason[];
  /** What ran before the merge: the project's tests, a fallback check (typecheck, lint, build, compile), or nothing. */
  tests?: { command: string | null; kind?: 'tests' | 'check'; passed: boolean | null; output?: string };
  changedFiles?: number;
  changedLines?: number;
  /** The branch HEAD the decision is about. */
  head?: string;
  /** The cross-brand review task (review_running, review_changes). */
  reviewTaskId?: string;
  /** What the review found (review_changes). */
  findings?: string;
};

/** Settings file `<state>/auto/settings.json`; the defaults apply to anything missing. */
export type AutoSettings = {
  /** Workers running at the same time. */
  maxWorkers: number;
  /** No new worker below this much free memory, except the first one (none running). */
  memoryFloorGb: number;
  /** A brand at or above this usage (percent of any limit window) gets no new worker. */
  quotaLimit: number;
  /** Worker conversations and worktrees of finished tasks are deleted after this many days. */
  keepDays: number;
};

export const DEFAULT_SETTINGS: AutoSettings = { maxWorkers: 4, memoryFloorGb: 6, quotaLimit: 90, keepDays: 7 };

/**
 * The effort a worker starts with: the dispatcher's, unless the task moved to its fallback brand and that brand has no
 * such effort (Claude has no `minimal`, Codex no `max` on every model): then the brand's default.
 */
export function workerEffort(task: Pick<AutoTask, 'brand' | 'effort' | 'switchedFrom'>): string | undefined {
  if (!task.effort) return undefined;
  if (!task.switchedFrom) return task.effort;
  return autoEfforts(task.brand).includes(task.effort) ? task.effort : undefined;
}

/**
 * Model and effort a worker runs with. After a switch to the fallback brand the dispatcher's model means nothing any
 * more: that brand's default, Gemini's everyday model, or, for a chore Grok could not take, the light setting.
 */
export function workerSettings(task: Pick<AutoTask, 'brand' | 'model' | 'effort' | 'switchedFrom'>): {
  model?: string;
  effort?: string;
} {
  if (!task.switchedFrom) return { model: task.model || undefined, effort: workerEffort(task) };
  if (task.brand === 'antigravity') return { model: GEMINI_STANDARD_MODEL };
  if (task.switchedFrom === 'cursor')
    return task.brand === 'claude'
      ? { model: 'sonnet', effort: 'low' }
      : { model: DEFAULT_CODEX_MODEL, effort: DEFAULT_CODEX_EFFORT };
  return { effort: workerEffort(task) };
}

/** What the progress card shows of a task. */
export function taskView(task: AutoTask): AutoTaskView {
  return {
    id: task.id,
    title: task.title,
    brand: task.brand,
    // After a switch to the fallback brand the worker runs on that brand's default model.
    model: task.switchedFrom ? '' : task.model,
    ...(workerEffort(task) ? { effort: workerEffort(task) } : {}),
    ...(task.switchedFrom ? { switchedFrom: task.switchedFrom } : {}),
    ...(task.startedBy ? { startedBy: task.startedBy } : {}),
    kind: task.kind,
    state: task.state,
    ...(task.waitReason && task.state === 'queued' ? { waitReason: task.waitReason } : {}),
    createdAt: task.createdAt,
    ...(task.startedAt ? { startedAt: task.startedAt } : {}),
    ...(task.endedAt ? { endedAt: task.endedAt } : {}),
    ...(task.result ? { result: task.result.slice(0, 20_000) } : {}),
    ...(task.error ? { error: task.error.slice(0, 2000) } : {}),
    ...(task.pending && task.state === 'waiting_user'
      ? {
          pending: {
            kind: task.pending.kind,
            reasons: task.pending.reasons,
            ...(task.pending.findings ? { findings: task.pending.findings.slice(0, 4000) } : {}),
          },
        }
      : {}),
    ...(task.merge ? { merge: { status: task.merge.status, message: task.merge.message.slice(0, 1000) } } : {}),
    ...(task.reviewOf ? { reviewOf: task.reviewOf } : {}),
  };
}
