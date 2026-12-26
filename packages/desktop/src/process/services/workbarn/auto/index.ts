import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AutoTasksView, AutoTaskView, CliUsageState } from '@/common/platformTypes';
import { brandUsage, geminiReady, usedPercent } from '../updates/routing/autoRules';
import type { BrandLogins } from '../updates/routing/brandLogins';
import { registerAiRoutes } from '../fleet/aiApi';
import type { KnowledgeService } from '../memory/KnowledgeService';
import { handleAutoRequest } from './api';
import {
  parallelPrompt,
  type BusySendMode,
  type ParallelJudgeInput,
  type ParallelJudgement,
} from '../updates/routing/parallelJudge';
import { BUSY_PERCENT, cpuBusyPercent, gpuBusyPercent } from './resources';
import { AutoWorkers } from './AutoWorkers';
import { GrokRunner, cursorPrivacyOn, grokMessage, isGrokRun } from './grokRunner';
import { DEFAULT_SETTINGS, taskView, type AutoBrand, type AutoSettings, type AutoTask } from './types';
import {
  chainMessage,
  conversationRoot,
  deleteWorker,
  httpBackend,
  openWorker,
  readWorker,
  send,
  watchTurns,
  endAgent,
  endOtherParts,
  type SessionDeps,
} from './workerSession';
import {
  addWorktree,
  cleanOrphans,
  defaultGit,
  defaultTest,
  diffSummary,
  excludeWorkbarn,
  mergeTask,
  OUTPUT_DIR,
  removeWorktree,
  repoRoot,
  reviewDiff,
} from './worktrees';

export { AutoWorkers } from './AutoWorkers';

/** How often the queue is checked (free memory, quotas, missed turn ends). */
const PUMP_MS = 5000;
const SWEEP_MS = 60 * 60_000;
/** `new:<uuid>` caller keys are kept this long (a conversation's server gets its id at the next start-up). */
const CALLER_KEEP_MS = 30 * 24 * 60 * 60_000;
const QUOTA_WAIT_MS = 3000;

type Stored = {
  tasks: AutoTask[];
  /** Caller key → conversation id and when it was linked. */
  callers: Record<string, { id: string; at: number }>;
  /** Repositories that had Auto worktrees (orphans are looked for there at start-up). */
  repos: string[];
};

export type AutoStartInput = {
  /** Workbarn's state folder (`data/platform`); the queue lives in its `auto` folder. */
  stateDir: string;
  knowledge: KnowledgeService;
  /** The logins of Claude Code and Codex, with the usage of each. */
  logins: Pick<BrandLogins, 'usage' | 'pick'>;
  /** Workbarn's launcher of Cursor's CLI (Grok), or null when it is not set up. */
  cursorLauncher: () => string | null;
  locale: () => string;
  /** Sends a root conversation's tasks to the renderer (progress card). */
  emit: (view: AutoTasksView) => void;
};

let current: AutoWorkers | null = null;
/** The backend calls of the running queue (to read the conversation a user-started task comes from). */
let currentSession: SessionDeps | null = null;

/** The worker tasks of one conversation, for the progress card's first paint. */
export function autoTasksView(rootId: string): AutoTasksView {
  return current?.view(rootId) ?? { rootId, tasks: [] };
}

/**
 * The user's "Allow merge" / "Don't merge" on the progress card (renderer request `autoTaskDecision`): allowing
 * merges at once with the user's approval of the current branch HEAD. Returns the task as the card shows it.
 */
export async function decideAutoTask(id: string, decision: 'allow' | 'decline'): Promise<AutoTaskView> {
  if (!current) throw new Error('The Auto worker queue is not running.');
  return taskView(await current.decide(id, decision));
}

const liveTasks = (rootId: string): AutoTask[] =>
  (current?.list(rootId) ?? []).filter((task) => task.state === 'queued' || task.state === 'running');

/** How many worker tasks of a conversation wait or work. */
export const countLiveTasks = (rootId: string): number => liveTasks(rootId).length;

/**
 * The user's stop button in a conversation (renderer request `autoStopAll`): stops every worker task of its thread
 * that is still queued or running, with the sub-agents it started. Returns how many were stopped; rejects when one
 * could not be ended.
 */
export async function stopAutoTasks(rootId: string): Promise<number> {
  if (!current || !rootId) return 0;
  const live = liveTasks(rootId);
  const failed = await current.cancelAll(
    live.map((task) => task.id),
    'user'
  );
  if (failed) throw new Error(`${failed} parallel agent(s) could not be stopped.`);
  return live.length;
}

/**
 * Everything the stop button of a conversation ends besides its current agent: its parallel agents and, with `parts`,
 * the agents it was continued from (`currentId` is left to the caller). Each is tried even when the other fails.
 * Returns the conversations whose agent was ended.
 */
export async function stopConversationAgents(rootId: string, parts: boolean, currentId?: string): Promise<string[]> {
  if (!rootId) return [];
  const [workers, others] = await Promise.allSettled([
    stopAutoTasks(rootId),
    parts ? endOtherParts({ backend: httpBackend }, rootId, currentId) : [],
  ]);
  if (workers.status === 'rejected') throw workers.reason;
  if (others.status === 'rejected') throw others.reason;
  return others.value;
}

/** Why another agent cannot start in parallel right now. */
export type ParallelBlock = 'off' | 'capacity' | 'memory' | 'cpu' | 'gpu';

/**
 * Whether the machine has room for one more agent beside the busy one: the worker queue's limit and memory floor,
 * then CPU and GPU (each below BUSY_PERCENT; unknown counts as free).
 */
export async function parallelRoom(): Promise<{ ok: true } | { ok: false; reason: ParallelBlock; percent?: number }> {
  if (!current) return { ok: false, reason: 'off' };
  const capacity = current.capacity();
  if (!capacity.ok) return capacity;
  const [cpu, gpu] = await Promise.all([cpuBusyPercent(), gpuBusyPercent()]);
  if (cpu !== null && cpu >= BUSY_PERCENT) return { ok: false, reason: 'cpu', percent: cpu };
  if (gpu !== null && gpu >= BUSY_PERCENT) return { ok: false, reason: 'gpu', percent: gpu };
  return { ok: true };
}

/**
 * The fallback brand of a worker the user started by sending while the agent was busy: only an Auto conversation
 * (flag on its thread root) may move to the other brand when this one runs out of usage. Otherwise the agent the user
 * picked is the one that runs; it waits for usage instead (user decision 2026-12-11: no automatic switch outside Auto).
 */
export function userFallback(rootExtra: Record<string, unknown>, brand: AutoBrand): { fallbackBrand?: AutoBrand } {
  return rootExtra.workbarn_auto === true ? { fallbackBrand: brand === 'claude' ? 'codex' : 'claude' } : {};
}

/** A message the user sent while the agent was busy, to run in parallel by its own worker. */
export type UserParallelInput = {
  conversationId: string;
  title: string;
  brand: AutoBrand;
  model: string;
  effort?: string;
  prompt: string;
  kind: 'code' | 'other';
  /** The memory scope of a conversation from its extra (KnowledgeService.conversationScope). */
  scopeOf: (extra: Record<string, unknown>) => string | undefined;
};

/**
 * Starts a worker for a message the user sent while the conversation's agent was busy. It belongs to the
 * conversation's thread root (its progress card) and works in the conversation's folder: a code task in its own git
 * worktree, merged by Workbarn when it finishes. Throws when the queue is not running or the task is refused.
 */
export async function startUserParallelTask(input: UserParallelInput): Promise<AutoTaskView> {
  if (!current || !currentSession) throw new Error('The Auto worker queue is not running.');
  const origin = await conversationRoot(currentSession, input.conversationId);
  if (origin.worker) throw new Error('A worker conversation cannot start parallel tasks.');
  // Auto is a flag on the thread root; a later part of the thread does not carry it.
  const rootExtra =
    origin.rootId === input.conversationId
      ? origin.extra
      : await conversationRoot(currentSession, origin.rootId)
          .then((root) => root.extra)
          .catch((): Record<string, unknown> => ({}));
  const task = current.dispatch(
    {
      rootId: origin.rootId,
      scope: input.scopeOf(origin.extra) ?? '',
      ...(origin.workspace ? { project: origin.workspace } : {}),
    },
    {
      title: input.title,
      brand: input.brand,
      model: input.model,
      ...(input.effort ? { effort: input.effort } : {}),
      prompt: input.prompt,
      kind: input.kind,
      ...userFallback(rootExtra, input.brand),
    },
    { startedBy: 'user' }
  );
  return taskView(task);
}

/** What became of a message sent while the agent was busy. */
export type BusySendResult = { mode: BusySendMode; reason: string; task?: AutoTaskView };

const ROOM_REASON: Record<ParallelBlock, string> = {
  off: '并行功能没有运行',
  capacity: '并行的 agent 已满',
  memory: '空闲内存不够',
  cpu: 'CPU 很忙',
  gpu: 'GPU 很忙',
};

/**
 * A message the user sent while the conversation's agent was busy (renderer request `busySend`): judged (rules, then
 * the brain), and when it is a separate job and the machine has room, started at once as a parallel worker of this
 * conversation; otherwise the renderer queues it (or, for `now`, hands it to the busy agent).
 */
export async function busySend(
  input: Omit<ParallelJudgeInput, 'git'> & { conversationId: string; rootId: string; workspace?: string },
  deps: {
    judge: (input: ParallelJudgeInput & { rootId: string }) => Promise<ParallelJudgement>;
    scopeOf: UserParallelInput['scopeOf'];
  }
): Promise<BusySendResult> {
  const git = input.workspace ? (await repoRoot(defaultGit, input.workspace).catch((): null => null)) !== null : false;
  const judgement = await deps.judge({ ...input, git });
  if (judgement.mode !== 'parallel' || !judgement.task) return { mode: judgement.mode, reason: judgement.reason };
  const room = await parallelRoom();
  if ('reason' in room)
    return {
      mode: 'queue',
      reason: `${judgement.reason}，但${ROOM_REASON[room.reason]}${room.percent ? `（${room.percent}%）` : ''} → 排队`,
    };
  try {
    const task = await startUserParallelTask({
      conversationId: input.conversationId,
      ...judgement.task,
      prompt: parallelPrompt(input.text, input.running),
      scopeOf: deps.scopeOf,
    });
    return { mode: 'parallel', reason: judgement.reason, task };
  } catch (error) {
    return { mode: 'queue', reason: `没能启动并行 agent（${(error as Error).message.slice(0, 80)}）→ 排队` };
  }
}

/** A non-negative number from the settings file, or the default. */
const number = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;

/** Reads `<state>/auto/settings.json`; WORKBARN_AUTO_MEMORY_FLOOR_GB overrides the memory floor. */
export function readSettings(dir: string): AutoSettings {
  let stored: Partial<AutoSettings> = {};
  try {
    stored = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as Partial<AutoSettings>;
  } catch {
    stored = {};
  }
  const floor = Number(process.env.WORKBARN_AUTO_MEMORY_FLOOR_GB);
  return {
    maxWorkers: Math.max(1, Math.round(number(stored.maxWorkers, DEFAULT_SETTINGS.maxWorkers))),
    memoryFloorGb:
      Number.isFinite(floor) && floor >= 0 ? floor : number(stored.memoryFloorGb, DEFAULT_SETTINGS.memoryFloorGb),
    quotaLimit: number(stored.quotaLimit, DEFAULT_SETTINGS.quotaLimit),
    keepDays: number(stored.keepDays, DEFAULT_SETTINGS.keepDays),
  };
}

/**
 * Highest usage percent of a brand's limit windows, from what the usage service read last (≤ 3 s); of a brand with
 * several logins the emptiest one counts. Gemini or Grok that is not signed in counts as used up, so its task goes to
 * the fallback brand instead of failing.
 */
export async function brandQuota(
  usage: { read: () => Promise<CliUsageState> },
  brand: AutoBrand
): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), QUOTA_WAIT_MS);
  });
  try {
    const state = await Promise.race([usage.read(), late]);
    if (state && brand === 'antigravity' && !geminiReady(state)) return 100;
    // Cursor reports no percentages: Grok is either signed in or not.
    if (state && brand === 'cursor') return state.cursor?.loggedIn ? null : 100;
    const signedIn =
      brandUsage(state, brand)?.loggedIn ||
      state?.accounts?.some((row) => row.engine === brand && row.usage.loggedIn) === true;
    return signedIn ? (usedPercent(state, brand) ?? null) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts the Auto worker queue: its local API endpoints, the turn watcher, the 5 s pump, the hourly clean-up of
 * tasks finished `keepDays` ago, and the removal of orphan worktrees. Returns the function that stops it.
 */
export function startAutoWorkers(input: AutoStartInput): () => void {
  const dir = path.join(input.stateDir, 'auto');
  const file = path.join(dir, 'tasks.json');
  let stored: Stored = { tasks: [], callers: {}, repos: [] };
  try {
    stored = { ...stored, ...(JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Stored>) };
  } catch {
    // First start.
  }
  const now = Date.now();
  stored.callers = Object.fromEntries(
    Object.entries(stored.callers ?? {}).filter(([, row]) => now - row.at < CALLER_KEEP_MS)
  );
  const write = (): void => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(stored, null, 2));
      fs.renameSync(`${file}.tmp`, file);
    } catch (error) {
      console.warn('[AutoWorkers] Could not save the queue:', error);
    }
  };
  const { knowledge } = input;
  knowledge.memoryCallerLinked = (key, conversationId) => {
    stored.callers[key] = { id: conversationId, at: Date.now() };
    write();
  };
  const session: SessionDeps = {
    backend: httpBackend,
    prepare: (method, endpoint, body) => knowledge.prepare(method, endpoint, body),
    created: (body, response) => knowledge.linkBrowserCaller(body, response),
    locale: input.locale(),
  };
  const git = defaultGit;
  const rememberRepo = (repo: string): void => {
    if (stored.repos.includes(repo)) return;
    stored.repos.push(repo);
    write();
  };

  const grok = new GrokRunner({
    launcher: input.cursorLauncher,
    ended: (id) => void workers.turnEnded(id).catch(() => {}),
  });
  /**
   * A Grok chore works in its own output folder. The project may only be read while Cursor's Privacy Mode is on: with
   * it off Cursor may keep the code it sees and train on it.
   */
  const startGrok = async (task: AutoTask): Promise<string> => {
    const project = task.project && cursorPrivacyOn(input.cursorLauncher()) ? task.project : undefined;
    task.outputDir = project ? path.join(project, OUTPUT_DIR, task.id) : path.join(dir, 'outputs', task.id);
    fs.mkdirSync(task.outputDir, { recursive: true });
    const repo = project ? await repoRoot(git, project) : null;
    if (repo) await excludeWorkbarn(git, repo).catch((): undefined => undefined);
    return grok.start(task, task.outputDir, grokMessage(task, project));
  };

  /** Prepares the task's place and opens its worker conversation. */
  const start = async (task: AutoTask): Promise<string> => {
    if (task.brand === 'cursor') return startGrok(task);
    if (task.brand === 'claude' || task.brand === 'codex') {
      await input.logins.usage().catch((): undefined => undefined);
      task.agentId = input.logins.pick(task.brand, undefined, task.triedLogins)?.agentId;
    }
    const repo = task.project ? await repoRoot(git, task.project) : null;
    let workspace: string;
    if (task.kind === 'code') {
      if (!repo || !task.project)
        throw new Error(
          'A code task needs a dispatcher working in a project folder that is a git repository; dispatch it as kind "other" instead.'
        );
      task.worktree = await addWorktree(git, repo, task.id);
      rememberRepo(repo);
      workspace = path.join(task.worktree.path, path.relative(repo, task.project));
    } else {
      task.outputDir = task.project ? path.join(task.project, OUTPUT_DIR, task.id) : path.join(dir, 'outputs', task.id);
      fs.mkdirSync(task.outputDir, { recursive: true });
      if (repo) await excludeWorkbarn(git, repo).catch((): undefined => undefined);
      workspace = task.project ?? task.outputDir;
    }
    return openWorker({ ...session, locale: input.locale() }, task, workspace);
  };

  const workers = new AutoWorkers(
    {
      now: () => Date.now(),
      freeMemory: () => os.freemem(),
      quota: (brand) => brandQuota({ read: () => input.logins.usage() }, brand),
      otherLogin: (brand, tried) =>
        (brand === 'claude' || brand === 'codex') && input.logins.pick(brand, undefined, tried) !== undefined,
      settings: () => readSettings(dir),
      start,
      continueIn: (task, conversationId) => send(session, conversationId, chainMessage(task)),
      read: async (conversationId) =>
        isGrokRun(conversationId) ? grok.read(conversationId) : readWorker(session, conversationId),
      cancel: (conversationId) =>
        isGrokRun(conversationId) ? grok.cancel(conversationId) : endAgent(session, conversationId),
      dispose: async (task) => {
        if (task.conversationId && isGrokRun(task.conversationId)) grok.forget(task.conversationId);
        else if (task.conversationId)
          await deleteWorker(session, task.conversationId).catch((error: unknown) => {
            if (!/\(404\)/.test(String(error))) throw error;
          });
        if (task.worktree && fs.existsSync(task.worktree.path)) await removeWorktree(git, task.worktree);
      },
      merge: (task, options) => mergeTask({ git, test: defaultTest }, task, options),
      reviewDiff: (task) => (task.worktree ? reviewDiff(git, task.worktree) : Promise.resolve('')),
      save: (tasks) => {
        stored.tasks = tasks;
        write();
      },
      changed: (view) => input.emit(view),
    },
    stored.tasks
  );
  current = workers;
  currentSession = session;

  const removeRoutes = registerAiRoutes('/auto/', (pathname, body) =>
    handleAutoRequest(
      {
        workers,
        grokReadsProject: () => cursorPrivacyOn(input.cursorLauncher()),
        resolveCaller: (key) => (key.startsWith('new:') ? stored.callers[key]?.id : key),
        conversation: (conversationId) => conversationRoot(session, conversationId),
        diff: (task) => (task.worktree ? diffSummary(git, task.worktree) : Promise.resolve('')),
      },
      pathname,
      body
    )
  );
  const stopTurns = watchTurns(
    () => (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort,
    (conversationId) => void workers.turnEnded(conversationId).catch(() => {})
  );
  const pump = setInterval(() => {
    if ((globalThis as typeof globalThis & { __backendPort?: number }).__backendPort)
      void workers.pump().catch((error: unknown) => console.warn('[AutoWorkers] pump failed:', error));
  }, PUMP_MS);
  pump.unref();
  const sweep = (): void => void workers.sweep().catch(() => {});
  const sweepTimer = setInterval(sweep, SWEEP_MS);
  sweepTimer.unref();
  // Start-up: worktrees no task keeps are left over from a crash.
  const cleanup = setTimeout(() => {
    sweep();
    const keep = new Set(workers.list().flatMap((task) => (task.worktree ? [path.resolve(task.worktree.path)] : [])));
    for (const repo of stored.repos)
      if (fs.existsSync(repo))
        void cleanOrphans(git, repo, keep)
          .then((removed) => {
            if (removed.length) console.log('[AutoWorkers] Removed orphan worktrees:', removed.join(', '));
          })
          .catch(() => {});
  }, 60_000);
  cleanup.unref();
  return () => {
    clearInterval(pump);
    clearInterval(sweepTimer);
    clearTimeout(cleanup);
    stopTurns();
    void grok.stopAll();
    removeRoutes();
    knowledge.memoryCallerLinked = undefined;
    if (current === workers) {
      current = null;
      currentSession = null;
    }
  };
}
