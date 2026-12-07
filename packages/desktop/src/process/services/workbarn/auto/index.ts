import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AutoTasksView, AutoTaskView, CliUsageState } from '@/common/platformTypes';
import { registerAiRoutes } from '../fleet/aiApi';
import type { KnowledgeService } from '../memory/KnowledgeService';
import { handleAutoRequest } from './api';
import { AutoWorkers } from './AutoWorkers';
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
  cancelWorker,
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
  usage: { read: () => Promise<CliUsageState> };
  locale: () => string;
  /** Sends a root conversation's tasks to the renderer (progress card). */
  emit: (view: AutoTasksView) => void;
};

let current: AutoWorkers | null = null;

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

/** Highest usage percent of a brand's limit windows, from what the usage service read last (≤ 3 s). */
export async function brandQuota(usage: AutoStartInput['usage'], brand: AutoBrand): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), QUOTA_WAIT_MS);
  });
  try {
    const state = await Promise.race([usage.read(), late]);
    const row = state?.[brand];
    if (!row?.loggedIn || !row.windows.length) return null;
    return Math.max(...row.windows.map((window) => window.usedPercent));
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

  /** Prepares the task's place and opens its worker conversation. */
  const start = async (task: AutoTask): Promise<string> => {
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
      quota: (brand) => brandQuota(input.usage, brand),
      settings: () => readSettings(dir),
      start,
      continueIn: (task, conversationId) => send(session, conversationId, chainMessage(task)),
      read: (conversationId) => readWorker(session, conversationId),
      cancel: (conversationId) => cancelWorker(session, conversationId),
      dispose: async (task) => {
        if (task.conversationId)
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

  const removeRoutes = registerAiRoutes('/auto/', (pathname, body) =>
    handleAutoRequest(
      {
        workers,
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
    removeRoutes();
    knowledge.memoryCallerLinked = undefined;
    if (current === workers) current = null;
  };
}
