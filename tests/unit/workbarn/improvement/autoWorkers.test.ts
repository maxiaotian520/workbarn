import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutoTasksView, CliUsageState } from '@/common/platformTypes';
import type { FleetSettings } from '@/common/fleet/ipcTypes';
import { AutoWorkers, type AutoWorkersDeps, type DispatchInput } from '@process/services/workbarn/auto/AutoWorkers';
import { handleAutoRequest, type AutoApiDeps } from '@process/services/workbarn/auto/api';
import { brandQuota, readSettings } from '@process/services/workbarn/auto';
import { AUTO_FINAL_STATES, autoTools, autoWaitMax, waitMet } from '@process/services/workbarn/auto/tools';
import {
  DEFAULT_SETTINGS,
  taskView,
  workerEffort,
  type AutoSettings,
  type AutoTask,
} from '@process/services/workbarn/auto/types';
import {
  endAgent,
  endOtherParts,
  readWorker,
  workerMessage,
  type WorkerTurn,
} from '@process/services/workbarn/auto/workerSession';
import { otherBrand, parseVerdict, reviewPrompt } from '@process/services/workbarn/auto/review';
import type { MergeOptions } from '@process/services/workbarn/auto/worktrees';
import { FleetAiApi, registerAiRoutes } from '@process/services/workbarn/fleet/aiApi';
import type { FleetService } from '@process/services/workbarn/fleet/service';

const GB = 1024 ** 3;
const origin = { rootId: 'root', scope: 'project_x', project: 'D:/p' };
const input = (title: string, extra: Partial<DispatchInput> = {}): DispatchInput => ({
  title,
  brand: 'claude',
  model: 'opus',
  prompt: `do ${title}`,
  kind: 'other',
  ...extra,
});

function harness(settings: Partial<AutoSettings> = {}, stored: AutoTask[] = []) {
  const state = { now: 1_000_000, free: 16 * GB, quotas: { claude: 10, codex: 10 } as Record<string, number | null> };
  const started: AutoTask[] = [];
  const continued: Array<[string, string]> = [];
  const cancelled: string[] = [];
  const views: AutoTasksView[] = [];
  const turns = new Map<string, WorkerTurn | null>();
  let count = 0;
  const deps: AutoWorkersDeps = {
    now: () => state.now,
    freeMemory: () => state.free,
    quota: async (brand) => state.quotas[brand] ?? null,
    settings: () => ({ ...DEFAULT_SETTINGS, ...settings }),
    start: async (task) => {
      count += 1;
      if (task.kind === 'code' && !task.worktree)
        task.worktree = {
          repo: 'D:/p',
          path: `D:/p/.workbarn/worktrees/${task.id}`,
          branch: `auto/${task.id}`,
          base: 'base0',
          links: [],
          owner: task.id,
        };
      started.push({ ...task });
      return `conv-${count}`;
    },
    continueIn: async (task, conversationId) => {
      continued.push([task.id, conversationId]);
    },
    read: async (conversationId) => turns.get(conversationId),
    cancel: async (conversationId) => {
      cancelled.push(conversationId);
    },
    dispose: vi.fn(async () => {}),
    merge: vi.fn(async (_task: AutoTask, _options: MergeOptions) => ({ status: 'merged' as const, message: 'ok' })),
    reviewDiff: vi.fn(async () => '+const token = sign(user);'),
    save: () => {},
    changed: (view) => views.push(view),
  };
  const workers = new AutoWorkers(deps, stored);
  const finish = async (conversationId: string, reply: string, quota = false): Promise<void> => {
    turns.set(conversationId, { processing: false, reply, quota });
    await workers.turnEnded(conversationId);
  };
  const dispatch = async (title: string, extra: Partial<DispatchInput> = {}): Promise<AutoTask> => {
    const task = workers.dispatch(origin, input(title, extra));
    await workers.pump();
    return task;
  };
  return { workers, deps, state, started, continued, cancelled, views, finish, dispatch };
}

describe('AutoWorkers: concurrency and resources', () => {
  it('runs at most maxWorkers (4) workers and starts the next when one finishes', async () => {
    const h = harness();
    for (const title of ['a', 'b', 'c', 'd', 'e', 'f']) await h.dispatch(title);
    expect(h.started.map((task) => task.title)).toEqual(['a', 'b', 'c', 'd']);
    expect(
      h.workers
        .list()
        .filter((task) => task.state === 'queued')
        .map((task) => task.waitReason)
    ).toEqual(['capacity', 'capacity']);
    await h.finish('conv-1', 'a done');
    expect(h.workers.list()[0]).toMatchObject({ state: 'done', result: 'a done' });
    expect(h.started.map((task) => task.title)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('never runs a worker above high effort (xhigh and up become high)', async () => {
    const h = harness();
    expect((await h.dispatch('a', { effort: 'max' })).effort).toBe('high');
    expect((await h.dispatch('b', { effort: 'ultracode' })).effort).toBe('high');
    expect((await h.dispatch('c', { effort: 'medium' })).effort).toBe('medium');
    // A message the user sent while the agent was busy keeps the effort the user picked.
    expect(h.workers.dispatch(origin, input('d', { effort: 'max' }), { startedBy: 'user' }).effort).toBe('max');
  });
  it('starts no worker below the memory floor, but always one when none runs', async () => {
    const h = harness();
    h.state.free = 2 * GB;
    await h.dispatch('a');
    await h.dispatch('b');
    expect(h.started.map((task) => task.title)).toEqual(['a']);
    expect(h.workers.list()[1]).toMatchObject({ state: 'queued', waitReason: 'memory' });
    h.state.free = 8 * GB;
    await h.workers.pump();
    expect(h.started.map((task) => task.title)).toEqual(['a', 'b']);
  });

  it('counts 1 GB per worker started in the last 60 s against free memory (ramp-up)', async () => {
    const h = harness();
    h.state.free = 8 * GB;
    for (const title of ['a', 'b', 'c', 'd']) await h.dispatch(title);
    // a: none runs; b: 8 - 1 = 7 GB; c: 8 - 2 = 6 GB; d: 8 - 3 = 5 GB < 6 GB.
    expect(h.started.map((task) => task.title)).toEqual(['a', 'b', 'c']);
    expect(h.workers.list()[3]).toMatchObject({ state: 'queued', waitReason: 'memory' });
    h.state.now += 61_000;
    await h.workers.pump();
    expect(h.started.map((task) => task.title)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('honours a configured memory floor', async () => {
    const h = harness({ memoryFloorGb: 1 });
    h.state.free = 2 * GB;
    await h.dispatch('a');
    await h.dispatch('b');
    expect(h.started).toHaveLength(2);
  });

  it('skips a brand at >= 90 % usage: fallback brand when it has room, else waits', async () => {
    const h = harness();
    h.state.quotas.claude = 95;
    const switched = await h.dispatch('a', { fallbackBrand: 'codex' });
    expect(h.started[0]).toMatchObject({ title: 'a', brand: 'codex', switchedFrom: 'claude' });
    expect(switched.brand).toBe('codex');
    const waiting = await h.dispatch('b');
    expect(waiting).toMatchObject({ state: 'queued', waitReason: 'quota' });
    h.state.quotas.codex = 92;
    const both = await h.dispatch('c', { fallbackBrand: 'codex' });
    expect(both).toMatchObject({ state: 'queued', waitReason: 'quota' });
    h.state.quotas.claude = 40;
    await h.workers.pump();
    expect(h.started.map((task) => task.title)).toEqual(['a', 'b', 'c']);
  });

  it('starts again on the fallback brand when a worker reports it ran out of usage', async () => {
    const h = harness();
    const task = await h.dispatch('a', { fallbackBrand: 'codex' });
    await h.finish('conv-1', "You've hit your usage limit", true);
    expect(h.started.map((row) => row.brand)).toEqual(['claude', 'codex']);
    expect(h.workers.get(task.id)).toMatchObject({ state: 'running', brand: 'codex', conversationId: 'conv-2' });
  });
});

describe('AutoWorkers: dependencies, cancel, restart and clean-up', () => {
  it('waits for dependsOn and continues a same-brand chain in the same worker conversation', async () => {
    const h = harness();
    const first = await h.dispatch('first');
    const next = await h.dispatch('next', { dependsOn: [first.id] });
    const other = await h.dispatch('other model', { dependsOn: [first.id], model: 'sonnet' });
    expect(next).toMatchObject({ state: 'queued', waitReason: 'dependency' });
    expect(other).toMatchObject({ state: 'queued', waitReason: 'dependency' });
    await h.finish('conv-1', 'first done');
    expect(h.continued).toEqual([[next.id, 'conv-1']]);
    expect(h.workers.get(next.id)).toMatchObject({ state: 'running', conversationId: 'conv-1' });
    // A different model gets a worker of its own.
    expect(h.started.map((task) => task.title)).toEqual(['first', 'other model']);
  });

  it('fails a task whose dependency failed and refuses unknown dependencies', async () => {
    const h = harness();
    const first = await h.dispatch('first');
    const next = await h.dispatch('next', { dependsOn: [first.id] });
    await h.workers.cancel(first.id);
    await h.workers.pump();
    expect(h.cancelled).toEqual(['conv-1']);
    expect(h.workers.get(next.id)).toMatchObject({ state: 'failed' });
    expect(() => h.workers.dispatch(origin, input('x', { dependsOn: ['nope'] }))).toThrow(/Unknown task/);
    expect(() => h.workers.dispatch({ ...origin, rootId: 'other' }, input('y', { dependsOn: [first.id] }))).toThrow();
  });

  it('marks workers cut off by a restart as failed', () => {
    const stored: AutoTask[] = [
      { ...input('a'), id: 't1', rootId: 'root', scope: 's', dependsOn: [], state: 'running', createdAt: 1 },
      { ...input('b'), id: 't2', rootId: 'root', scope: 's', dependsOn: [], state: 'queued', createdAt: 2 },
    ];
    const h = harness({}, stored);
    expect(h.workers.get('t1')).toMatchObject({ state: 'failed', error: expect.stringMatching(/restarted/) });
    expect(h.workers.get('t2')?.state).toBe('queued');
  });

  it('deletes finished tasks after keepDays (7) and keeps newer ones', async () => {
    const h = harness();
    const old = await h.dispatch('old');
    await h.finish('conv-1', 'done');
    h.state.now += 8 * 24 * 60 * 60_000;
    const fresh = await h.dispatch('fresh');
    await h.finish('conv-2', 'done');
    await h.workers.sweep();
    expect(h.deps.dispose).toHaveBeenCalledTimes(1);
    expect(h.workers.get(old.id)).toBeUndefined();
    expect(h.workers.get(fresh.id)?.state).toBe('done');
  });

  it('records merge outcomes: needs_user waits for the user, merged closes the chain', async () => {
    const h = harness();
    const task = await h.dispatch('code', { kind: 'code' });
    await h.finish('conv-1', 'done');
    vi.mocked(h.deps.merge).mockResolvedValueOnce({
      status: 'needs_user',
      message: 'erp',
      needsUser: ['erp'],
      head: 'h1',
    });
    expect((await h.workers.merge(task.id)).status).toBe('needs_user');
    expect(h.workers.get(task.id)).toMatchObject({
      state: 'waiting_user',
      pending: { kind: 'needs_user', reasons: ['erp'], head: 'h1' },
    });
    expect(h.views.at(-1)?.tasks[0]).toMatchObject({ pending: { kind: 'needs_user', reasons: ['erp'] } });
    // The dispatcher calling again does not approve anything.
    expect((await h.workers.merge(task.id)).status).toBe('merged');
    expect(h.deps.merge).toHaveBeenLastCalledWith(expect.objectContaining({ id: task.id }), {});
    expect(h.workers.get(task.id)?.state).toBe('merged');
    expect((await h.workers.merge(task.id)).status).toBe('not_mergeable');
  });

  it('tells the renderer every change of a root', async () => {
    const h = harness();
    await h.dispatch('a');
    expect(h.views.at(-1)).toMatchObject({ rootId: 'root', tasks: [{ title: 'a', state: 'running' }] });
  });
});

describe('the /auto/* endpoints', () => {
  const api = (conversation: AutoApiDeps['conversation']) => {
    const h = harness();
    const deps: AutoApiDeps = {
      workers: h.workers,
      resolveCaller: (key) => (key === 'new:linked' ? 'conv-root' : key.startsWith('new:') ? undefined : key),
      conversation,
      diff: async () => 'diff',
    };
    return {
      h,
      call: (pathname: string, body: Record<string, string | boolean | string[]>) =>
        handleAutoRequest(deps, pathname, body),
    };
  };

  it('dispatches as the caller\u2019s thread root and keeps other roots\u2019 tasks private', async () => {
    const { h, call } = api(async (id) => ({
      rootId: id === 'part-2' ? 'conv-root' : id,
      worker: false,
      workspace: 'D:/p',
    }));
    const created = await call('/auto/dispatch', {
      caller: 'new:linked',
      scope: 'project_x',
      title: 'a',
      brand: 'codex',
      model: 'gpt',
      prompt: 'p',
      kind: 'code',
    });
    expect(created.status).toBe(200);
    const id = String(created.body.taskId);
    expect(h.workers.get(id)).toMatchObject({ rootId: 'conv-root', scope: 'project_x', project: 'D:/p', kind: 'code' });
    const status = await call('/auto/status', { caller: 'part-2' });
    expect((status.body.tasks as unknown[]).length).toBe(1);
    expect((await call('/auto/status', { caller: 'someone-else' })).body.tasks).toEqual([]);
    expect((await call('/auto/result', { caller: 'someone-else', id })).status).toBe(404);
    expect((await call('/auto/result', { caller: 'part-2', id })).body).toMatchObject({ id, result: null });
  });

  it('refuses unknown callers, workers and bad input', async () => {
    const { call } = api(async (id) => ({ rootId: id, worker: id === 'worker-conv' }));
    expect((await call('/auto/status', { caller: '' })).status).toBe(400);
    expect((await call('/auto/status', { caller: 'new:unlinked' })).status).toBe(409);
    const base = { title: 't', brand: 'claude', model: 'm', prompt: 'p', kind: 'other' };
    expect((await call('/auto/dispatch', { ...base, caller: 'worker-conv' })).status).toBe(403);
    expect((await call('/auto/dispatch', { ...base, caller: 'c', brand: 'gemini' })).status).toBe(400);
    expect((await call('/auto/dispatch', { ...base, caller: 'c', kind: 'x' })).status).toBe(400);
    expect((await call('/auto/nope', { caller: 'c' })).status).toBe(404);
  });

  it('is served by the local AI API even when the fleet\u2019s AI switch is off', async () => {
    const remove = registerAiRoutes('/auto/', async (pathname) => ({ status: 200, body: { pathname } }));
    const settings = { aiAccess: false } as unknown as FleetSettings;
    const server = new FleetAiApi({ service: {} as unknown as FleetService, settings: () => settings }, 'ab12');
    const request = (pathname: string, authorization = 'Bearer ab12') =>
      server.handleAsync({ method: 'POST', path: pathname, authorization, body: '{}' });
    try {
      expect(await request('/auto/status')).toEqual({ status: 200, body: { pathname: '/auto/status' } });
      expect((await request('/auto/status', 'Bearer ffff')).status).toBe(401);
      expect((await request('/devices')).status).toBe(403);
    } finally {
      remove();
    }
    expect((await request('/auto/status')).status).toBe(403);
  });
});

describe('the dispatcher MCP tools', () => {
  it('lists the six tools with their required fields', () => {
    const tools = autoTools(600);
    expect(tools.map((tool) => tool.name)).toEqual([
      'auto_dispatch',
      'auto_status',
      'auto_wait',
      'auto_result',
      'auto_merge',
      'auto_cancel',
    ]);
    const dispatch = tools[0].inputSchema as { required: string[]; properties: Record<string, { enum?: string[] }> };
    expect(dispatch.required).toEqual(['title', 'brand', 'model', 'prompt', 'kind']);
    expect(dispatch.properties.brand.enum).toEqual(['claude', 'codex', 'antigravity', 'cursor']);
    expect(dispatch.properties.kind.enum).toEqual(['code', 'other']);
    expect(Object.keys(dispatch.properties)).toEqual(expect.arrayContaining(['dependsOn', 'fallbackBrand', 'effort']));
    // The cross-brand review is explained to the dispatcher.
    expect(tools[0].description).toMatch(/OTHER brand/);
    // The scenario table the user decided is in the dispatcher's instructions.
    expect(tools[0].description).toMatch(/multi-file change, refactor, hard bug → claude opus high/);
    // The dispatcher can no longer report a review or the user's OK itself.
    const merge = tools[4].inputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(merge.properties)).toEqual(['id']);
    expect(tools[4].description).toMatch(/Allow merge/);
    expect(tools[4].description).toMatch(/review_running/);
  });

  it('waits at most 10 minutes per call, less under Codex', () => {
    expect(autoWaitMax('claude')).toBe(600);
    expect(autoWaitMax('codex')).toBeLessThan(60);
    expect(autoWaitMax('antigravity')).toBeLessThan(60);
    expect(autoTools(50)[2].description).toContain('at most 50 s');
  });

  it('decides when auto_wait is done', () => {
    const tasks = [
      { id: 'a', state: 'done' },
      { id: 'b', state: 'running' },
    ];
    expect(waitMet(tasks, ['a', 'b'], 'any')).toBe(true);
    expect(waitMet(tasks, ['a', 'b'], 'all')).toBe(false);
    expect(waitMet(tasks, ['a'], 'all')).toBe(true);
    expect(waitMet(tasks, [], 'all')).toBe(true);
    expect([...AUTO_FINAL_STATES]).toContain('waiting_user');
  });

  it('tells a worker its rules: only this task, at most 3 subagents, a result summary', () => {
    const task: AutoTask = {
      ...input('Write the parser', { kind: 'code' }),
      id: 't1',
      rootId: 'root',
      scope: 's',
      dependsOn: [],
      state: 'running',
      createdAt: 1,
      worktree: {
        repo: 'D:/p',
        path: 'D:/p/.workbarn/worktrees/t1',
        branch: 'auto/t1',
        base: 'abc',
        links: [],
        owner: 't1',
      },
    };
    const message = workerMessage(task);
    expect(message.startsWith('do Write the parser')).toBe(true);
    expect(message).toContain('at most 3 subagents');
    expect(message).toContain('D:/p/.workbarn/worktrees/t1');
    expect(message).toMatch(/result summary/);
  });
});

describe('settings and quotas', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.WORKBARN_AUTO_MEMORY_FLOOR_GB;
    vi.useRealTimers();
  });

  it('reads the settings file over the defaults, and the memory floor from the environment', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-settings-'));
    dirs.push(dir);
    expect(readSettings(dir)).toEqual(DEFAULT_SETTINGS);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ maxWorkers: 2, memoryFloorGb: 4 }));
    expect(readSettings(dir)).toMatchObject({ maxWorkers: 2, memoryFloorGb: 4, quotaLimit: 90, keepDays: 7 });
    process.env.WORKBARN_AUTO_MEMORY_FLOOR_GB = '3';
    expect(readSettings(dir).memoryFloorGb).toBe(3);
  });

  it('takes the highest window of a logged-in brand and gives up after 3 s', async () => {
    const usage = (state: Partial<CliUsageState>) => ({ read: async () => state as CliUsageState });
    const windows = [
      { kind: 'session' as const, label: '', usedPercent: 40, resetsAt: null },
      { kind: 'week' as const, label: '', usedPercent: 91, resetsAt: null },
    ];
    const row = {
      engine: 'claude' as const,
      loggedIn: true,
      email: null,
      plan: null,
      method: null,
      organization: null,
      windows,
      credits: null,
      error: null,
      checkedAt: '',
    };
    expect(await brandQuota(usage({ claude: row }), 'claude')).toBe(91);
    expect(await brandQuota(usage({ claude: { ...row, loggedIn: false } }), 'claude')).toBeNull();
    // Gemini: its own windows only; signed out counts as used up, so the part goes to the fallback brand.
    const gemini = {
      ...row,
      engine: 'gemini' as const,
      windows: [windows[0], { ...windows[1], kind: 'window' as const }],
    };
    expect(await brandQuota(usage({ gemini }), 'antigravity')).toBe(40);
    expect(await brandQuota(usage({ gemini: { ...gemini, loggedIn: false } }), 'antigravity')).toBe(100);
    expect(await brandQuota(usage({}), 'antigravity')).toBe(100);
    vi.useFakeTimers();
    const slow = brandQuota({ read: () => new Promise<CliUsageState>(() => {}) }, 'codex');
    await vi.advanceTimersByTimeAsync(3000);
    expect(await slow).toBeNull();
  });
});

describe('AutoWorkers: a worker whose turn ends in an error', () => {
  const failed = (error: string, quota = false): WorkerTurn => ({ processing: false, reply: '', quota, error });

  it('fails the task with the error, also when the end of the turn was missed', async () => {
    const h = harness();
    const seen = await h.dispatch('seen');
    h.deps.read = async () => failed('spawn agy: The filename or extension is too long.');
    await h.workers.turnEnded(seen.conversationId!);
    expect(seen).toMatchObject({ state: 'failed', error: expect.stringContaining('too long') });
    // The CLI failed before the queue knew the conversation: no turn end ever matches it, the check after 60 s does.
    const missed = await h.dispatch('missed');
    await h.workers.pump();
    expect(missed.state).toBe('running');
    h.state.now += 61_000;
    await h.workers.pump();
    expect(missed.state).toBe('failed');
  });

  it('moves to the fallback brand when the error is the usage limit', async () => {
    const h = harness();
    const task = await h.dispatch('a', { fallbackBrand: 'codex' });
    h.deps.read = async () => failed('You hit your weekly limit', true);
    await h.workers.turnEnded(task.conversationId!);
    expect(task).toMatchObject({ brand: 'codex', switchedFrom: 'claude' });
  });

  it('reads the error from the conversation only when there is no answer', async () => {
    const tip = { type: 'tips', position: 'left', content: { type: 'error', content: 'The upstream Agent failed' } };
    const answer = { type: 'text', position: 'left', content: { content: 'done' } };
    const read = (items: unknown[]) =>
      readWorker(
        {
          backend: async (_method, relative) =>
            relative.includes('/messages') ? { data: { items } } : { data: { runtime: { is_processing: false } } },
          prepare: async () => ({}),
          created: () => {},
          locale: 'en-US',
        },
        'c1'
      );
    const asked = { type: 'text', position: 'right', content: { content: 'do it' } };
    expect(await read([asked, tip])).toEqual({
      processing: false,
      reply: '',
      quota: false,
      error: 'The upstream Agent failed',
    });
    expect(await read([asked, answer])).toEqual({ processing: false, reply: 'done', quota: false });
  });
});

describe('AutoWorkers: Gemini as a worker', () => {
  it('runs a research part with a model of its own, no effort, and Claude as the stand-in', async () => {
    const h = harness();
    const task = await h.dispatch('research', { brand: 'antigravity', model: '', effort: 'high' });
    expect(task).toMatchObject({
      brand: 'antigravity',
      model: 'gemini-4-neon-medium',
      fallbackBrand: 'claude',
      state: 'running',
    });
    expect(task.effort).toBeUndefined();
    const mine = await h.dispatch('watch', {
      brand: 'antigravity',
      model: 'gemini-4-neon-high',
      fallbackBrand: 'codex',
    });
    expect(mine).toMatchObject({ model: 'gemini-4-neon-high', fallbackBrand: 'codex' });
  });

  it('moves the part to Claude when Gemini is signed out or out of usage', async () => {
    const h = harness();
    h.state.quotas.antigravity = 100;
    const task = await h.dispatch('research', { brand: 'antigravity', model: 'gemini-4-neon-high' });
    expect(task).toMatchObject({ brand: 'claude', switchedFrom: 'antigravity', state: 'running' });
    expect(taskView(task).model).toBe('');
  });

  it('never gets code: not as a part, not as the stand-in, not as the reviewer', async () => {
    const h = harness();
    expect(() => h.workers.dispatch(origin, input('x', { brand: 'antigravity', kind: 'code' }))).toThrow(
      /no code parts/
    );
    expect((await h.dispatch('y', { kind: 'code', fallbackBrand: 'antigravity' })).fallbackBrand).toBeUndefined();
    expect((await h.dispatch('z', { fallbackBrand: 'antigravity' })).fallbackBrand).toBe('antigravity');
    expect([otherBrand('claude'), otherBrand('codex'), otherBrand('antigravity')]).toEqual([
      'codex',
      'claude',
      'claude',
    ]);
  });

  it('drops the effort of a part that moves to Gemini', () => {
    expect(workerEffort({ brand: 'antigravity', switchedFrom: 'claude', effort: 'high' })).toBeUndefined();
  });
});

describe('AutoWorkers: cross-brand review and the user’s decision', () => {
  /** A merge that behaves like worktrees.ts `mergeTask`: approvals count only for the current HEAD. */
  const repoMerge = (h: ReturnType<typeof harness>, repo: { head: string; risky: string[]; needsUser: string[] }) =>
    vi.mocked(h.deps.merge).mockImplementation(async (_task, options) => {
      const facts = {
        head: repo.head,
        risky: repo.risky as never[],
        needsUser: repo.needsUser as never[],
      };
      const approved = options.approvedHead === repo.head;
      if (repo.risky.length && options.reviewedHead !== repo.head && !approved)
        return { status: 'review_required', message: 'risky', ...facts };
      if (repo.needsUser.length && !approved) return { status: 'needs_user', message: 'user', ...facts };
      return { status: 'merged', message: 'merged', ...facts };
    });
  const codeTask = async (h: ReturnType<typeof harness>, brand: 'claude' | 'codex' = 'claude') => {
    const task = await h.dispatch('code', { kind: 'code', brand, fallbackBrand: otherBrand(brand) });
    await h.finish(h.workers.get(task.id)!.conversationId!, 'changed the login');
    return task;
  };

  it('dispatches the review to the other brand itself and never falls back to the reviewed brand', async () => {
    const h = harness();
    repoMerge(h, { head: 'h1', risky: ['security'], needsUser: [] });
    const task = await codeTask(h, 'claude');
    h.state.quotas.codex = 95;
    const first = await h.workers.merge(task.id);
    expect(first).toMatchObject({ status: 'review_running', head: 'h1', risky: ['security'] });
    const review = h.workers.get(String(first.reviewTaskId))!;
    expect(review).toMatchObject({ brand: 'codex', kind: 'other', reviewOf: task.id });
    expect(review.fallbackBrand).toBeUndefined();
    expect(review.prompt).toContain('auto/' + task.id);
    expect(review.prompt).toContain('base0');
    expect(review.prompt).toContain('h1');
    expect(review.prompt).toContain('+const token = sign(user);');
    expect(review.prompt).toMatch(/VERDICT: APPROVE[\s\S]*VERDICT: CHANGES_NEEDED/);
    expect(h.workers.get(task.id)?.review).toEqual({ taskId: review.id, head: 'h1' });
    // Codex is over quota: the review waits instead of switching to Claude.
    await h.workers.pump();
    expect(review).toMatchObject({ state: 'queued', waitReason: 'quota', brand: 'codex' });
    // Still running: no second review.
    const again = await h.workers.merge(task.id);
    expect(again).toMatchObject({ status: 'review_running', reviewTaskId: review.id });
    expect(h.workers.list().filter((item) => item.reviewOf)).toHaveLength(1);
    // A review task is never merged itself.
    expect((await h.workers.merge(review.id)).status).toBe('not_mergeable');
  });

  it('merges after an APPROVE for the same HEAD, and reviews a new HEAD again', async () => {
    const h = harness();
    const repo = { head: 'h1', risky: ['concurrency'], needsUser: [] as string[] };
    repoMerge(h, repo);
    const task = await codeTask(h, 'codex');
    const first = await h.workers.merge(task.id);
    const review = h.workers.get(String(first.reviewTaskId))!;
    expect(review.brand).toBe('claude');
    await h.finish(review.conversationId!, 'Looks fine.\n**VERDICT: APPROVE**\nNo findings.');
    repo.head = 'h2';
    const changed = await h.workers.merge(task.id);
    expect(changed.status).toBe('review_running');
    expect(changed.reviewTaskId).not.toBe(review.id);
    const second = h.workers.get(String(changed.reviewTaskId))!;
    await h.finish(second.conversationId!, 'VERDICT: APPROVE');
    const merged = await h.workers.merge(task.id);
    expect(merged.status).toBe('merged');
    expect(h.deps.merge).toHaveBeenLastCalledWith(expect.objectContaining({ id: task.id }), { reviewedHead: 'h2' });
  });

  it('CHANGES_NEEDED waits for the user; "Allow merge" approves that HEAD and merges at once', async () => {
    const h = harness();
    repoMerge(h, { head: 'h1', risky: ['security'], needsUser: [] });
    const task = await codeTask(h);
    const review = h.workers.get(String((await h.workers.merge(task.id)).reviewTaskId))!;
    await h.finish(review.conversationId!, 'VERDICT: CHANGES_NEEDED\n- src/auth.ts: the token never expires');
    const result = await h.workers.merge(task.id);
    expect(result).toMatchObject({
      status: 'review_changes',
      reviewTaskId: review.id,
      findings: '- src/auth.ts: the token never expires',
    });
    expect(result.message).toMatch(/Allow merge/);
    expect(h.workers.get(task.id)).toMatchObject({
      state: 'waiting_user',
      pending: { kind: 'review_changes', reasons: ['security'], head: 'h1' },
    });
    expect(h.views.at(-1)?.tasks.find((row) => row.id === task.id)?.pending?.findings).toContain('never expires');
    await h.workers.decide(task.id, 'allow');
    expect(h.deps.merge).toHaveBeenLastCalledWith(expect.objectContaining({ id: task.id }), { approvedHead: 'h1' });
    expect(h.workers.get(task.id)).toMatchObject({ state: 'merged', approval: { head: 'h1' } });
  });

  it('an approval for an older HEAD does not count', async () => {
    const h = harness();
    const repo = { head: 'h1', risky: ['erp'], needsUser: ['erp'] };
    repoMerge(h, repo);
    const task = await codeTask(h);
    const review = h.workers.get(String((await h.workers.merge(task.id)).reviewTaskId))!;
    await h.finish(review.conversationId!, 'VERDICT: APPROVE');
    expect(await h.workers.merge(task.id)).toMatchObject({ status: 'needs_user', head: 'h1' });
    // The branch moves on before the merge the user allowed runs.
    repo.head = 'h2';
    await h.workers.decide(task.id, 'allow');
    expect(h.workers.get(task.id)?.state).not.toBe('merged');
    expect(h.workers.get(task.id)?.merge?.status).toBe('review_running');
  });

  it('"Don’t merge" declines the task, fails its dependents and keeps its worktree until the clean-up', async () => {
    const h = harness();
    repoMerge(h, { head: 'h1', risky: [], needsUser: [] });
    vi.mocked(h.deps.merge).mockResolvedValueOnce({
      status: 'needs_user',
      message: 'data',
      needsUser: ['business_data'],
      head: 'h1',
    });
    const task = await codeTask(h);
    await h.workers.merge(task.id);
    await h.workers.decide(task.id, 'decline');
    const next = await h.dispatch('next', { dependsOn: [task.id] });
    expect(h.workers.get(task.id)).toMatchObject({ state: 'declined', pending: undefined });
    expect(h.workers.get(task.id)?.worktree).toBeDefined();
    expect(h.workers.get(next.id)?.state).toBe('failed');
    expect((await h.workers.merge(task.id)).status).toBe('not_mergeable');
    await expect(h.workers.decide(task.id, 'allow')).rejects.toThrow(/does not wait/);
  });

  it('parses the review verdict', () => {
    expect(parseVerdict('ok\nVERDICT: APPROVE')).toEqual({ verdict: 'approve', findings: 'ok' });
    expect(parseVerdict('VERDICT: CHANGES_NEEDED\n1. bug')).toEqual({ verdict: 'changes_needed', findings: '1. bug' });
    expect(parseVerdict('**VERDICT:** `CHANGES NEEDED`\nx').verdict).toBe('changes_needed');
    // The last verdict line wins (the prompt quotes both forms).
    expect(parseVerdict('VERDICT: APPROVE\nmore\nVERDICT: CHANGES_NEEDED\nfix').verdict).toBe('changes_needed');
    expect(parseVerdict('I think it is fine')).toEqual({ verdict: null, findings: 'I think it is fine' });
    expect(otherBrand('claude')).toBe('codex');
    expect(otherBrand('codex')).toBe('claude');
  });

  it('cuts nothing out of the review prompt it needs', () => {
    const prompt = reviewPrompt(
      {
        ...input('Parser', { kind: 'code' }),
        id: 't1',
        rootId: 'r',
        scope: 's',
        dependsOn: [],
        state: 'done',
        createdAt: 1,
        worktree: { repo: '/r', path: '/r/wt', branch: 'auto/t1', base: 'b'.repeat(40), links: [], owner: 't1' },
      },
      'c'.repeat(40),
      'DIFF',
      ['untested']
    );
    expect(prompt).toContain('/r/wt');
    expect(prompt).toContain('untested');
    expect(prompt).toContain('DIFF');
  });

  it('auto_merge ignores reviewed / userConfirmed from the dispatcher', async () => {
    const h = harness();
    const task = await codeTask(h);
    const deps: AutoApiDeps = {
      workers: h.workers,
      resolveCaller: (key) => key,
      conversation: async () => ({ rootId: 'root', worker: false }),
      diff: async () => '',
    };
    await handleAutoRequest(deps, '/auto/merge', { caller: 'c', id: task.id, reviewed: true, userConfirmed: true });
    expect(h.deps.merge).toHaveBeenLastCalledWith(expect.objectContaining({ id: task.id }), {});
  });
});

const switchTask = (patch: Partial<AutoTask>): AutoTask =>
  ({
    id: 't1',
    rootId: 'root',
    scope: 'platform',
    project: 'D:/project',
    title: 'Part',
    brand: 'claude',
    model: 'claude-haiku-5-5',
    effort: 'low',
    kind: 'other',
    dependsOn: [],
    state: 'running',
    createdAt: 1,
    prompt: 'Do it',
    ...patch,
  }) as AutoTask;

describe('Auto worker settings after a switch to the fallback brand', () => {
  it('keeps the effort the fallback brand also has and drops one it does not', () => {
    expect(workerEffort(switchTask({}))).toBe('low');
    expect(workerEffort(switchTask({ brand: 'codex', switchedFrom: 'claude', effort: 'low' }))).toBe('low');
    expect(workerEffort(switchTask({ brand: 'claude', switchedFrom: 'codex', effort: 'minimal' }))).toBeUndefined();
    expect(workerEffort(switchTask({ effort: undefined }))).toBeUndefined();
  });

  it('shows the fallback brand without the old brand model', () => {
    const view = taskView(switchTask({ brand: 'codex', switchedFrom: 'claude' }));
    expect(view).toMatchObject({ brand: 'codex', model: '', effort: 'low', switchedFrom: 'claude' });
    expect(taskView(switchTask({}))).toMatchObject({ brand: 'claude', model: 'claude-haiku-5-5', effort: 'low' });
    expect(taskView(switchTask({})).switchedFrom).toBeUndefined();
  });
});

describe('AutoWorkers: tasks the user started (parallel messages)', () => {
  it('has room below the worker limit and the memory floor, counting queued tasks', async () => {
    const h = harness({ maxWorkers: 2 });
    expect(h.workers.capacity()).toEqual({ ok: true });
    await h.dispatch('a');
    h.state.free = 2 * GB;
    expect(h.workers.capacity()).toEqual({ ok: false, reason: 'memory' });
    h.state.free = 16 * GB;
    await h.dispatch('b');
    expect(h.workers.capacity()).toEqual({ ok: false, reason: 'capacity' });
  });

  it('merges a finished code task the user started by itself, without a dispatcher', async () => {
    const h = harness();
    const task = h.workers.dispatch(origin, input('fix', { kind: 'code' }), { startedBy: 'user' });
    await h.workers.pump();
    expect(task.startedBy).toBe('user');
    expect(taskView(task).startedBy).toBe('user');
    await h.finish(h.workers.get(task.id)!.conversationId!, 'fixed');
    await vi.waitFor(() =>
      expect(h.deps.merge).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }), expect.anything())
    );
  });

  it('leaves a dispatcher task and a user task that is not code to the dispatcher / the card', async () => {
    const h = harness();
    const dispatched = await h.dispatch('code', { kind: 'code' });
    await h.finish(h.workers.get(dispatched.id)!.conversationId!, 'done');
    const other = h.workers.dispatch(origin, input('read'), { startedBy: 'user' });
    await h.workers.pump();
    await h.finish(h.workers.get(other.id)!.conversationId!, 'read it');
    expect(h.deps.merge).not.toHaveBeenCalled();
  });

  it('records who cancelled a task', async () => {
    const h = harness();
    const task = await h.dispatch('a');
    await h.workers.cancel(task.id, 'user');
    expect(h.workers.get(task.id)).toMatchObject({ state: 'cancelled', error: 'Cancelled by the user.' });
    expect(h.cancelled).toEqual(['conv-1']);
  });

  it('stopping everything ends the running workers and starts none of the waiting ones', async () => {
    const h = harness({ maxWorkers: 1 });
    const running = await h.dispatch('a');
    const waiting = await h.dispatch('b');
    expect(await h.workers.cancelAll([running.id, waiting.id], 'user')).toBe(0);
    await h.workers.pump();
    expect(h.started.map((task) => task.title)).toEqual(['a']);
    expect(h.cancelled).toEqual(['conv-1']);
    expect(h.workers.list().map((task) => task.state)).toEqual(['cancelled', 'cancelled']);
  });

  it('counts a worker that could not be ended', async () => {
    const h = harness();
    const task = await h.dispatch('a');
    h.deps.cancel = async () => {
      throw new Error('refused');
    };
    expect(await h.workers.cancelAll([task.id], 'user')).toBe(1);
  });
});

describe('ending the agent of a conversation', () => {
  const answering = (runtime: Record<string, unknown>) =>
    vi.fn(
      async (method: string, _path: string, _body?: unknown): Promise<unknown> =>
        method === 'GET' ? { data: { runtime } } : {}
    );
  const posts = (backend: ReturnType<typeof answering>) =>
    backend.mock.calls.filter(([method]) => method === 'POST').map(([, path, body]) => [path, body]);

  it('names the turn it cancels and then ends the agent process with its sub-agents', async () => {
    const backend = answering({ has_task: true, is_processing: true, turn_id: 't1' });
    await endAgent({ backend }, 'w1');
    expect(posts(backend)).toEqual([
      ['/api/conversations/w1/cancel', { turn_id: 't1' }],
      ['/api/conversations/w1/runtime/restart', {}],
    ]);
  });

  it('ends the process of a worker that answers no more but still has sub-agents', async () => {
    const backend = answering({ has_task: true, is_processing: false });
    await endAgent({ backend }, 'w1');
    expect(posts(backend)).toEqual([['/api/conversations/w1/runtime/restart', {}]]);
  });

  it('cancels a worker whose agent is still being started', async () => {
    const backend = answering({ has_task: false, is_processing: true, turn_id: 't1' });
    await endAgent({ backend }, 'w1');
    expect(posts(backend)).toEqual([['/api/conversations/w1/cancel', { turn_id: 't1' }]]);
  });

  it('ends the earlier agents of a conversation that went on with another one, not the current one', async () => {
    const rows: Record<string, unknown> = {
      root: { extra: { workbarn_thread_parts: ['p2', 'gone', 'p3', 'p4'] }, runtime: { has_task: true } },
      p2: { runtime: { has_task: false } },
      p3: { runtime: { has_task: true } },
      p4: { runtime: { has_task: true } },
    };
    const restarted: string[] = [];
    const backend = async (method: string, path: string): Promise<unknown> => {
      const id = path.split('/')[3];
      if (method === 'POST') return void restarted.push(id);
      if (!rows[id]) throw new Error('Backend (404)');
      return { data: rows[id] };
    };
    expect(await endOtherParts({ backend }, 'root', 'p4')).toEqual(['root', 'p3']);
    expect(restarted.toSorted()).toEqual(['p3', 'root']);
  });

  it('is done when the conversation is gone, and rejects when the process could not be ended', async () => {
    await endAgent({ backend: vi.fn(async () => Promise.reject(new Error('Backend (404)'))) }, 'w1');
    const backend = vi.fn(async (method: string, path: string): Promise<unknown> => {
      if (path.endsWith('/restart')) throw new Error('Backend (500)');
      return method === 'GET' ? { data: { runtime: { has_task: true } } } : {};
    });
    await expect(endAgent({ backend }, 'w1')).rejects.toThrow('500');
  });
});

describe('a message sent while the agent is busy (outside Auto)', () => {
  it('may move to the other brand only in an Auto conversation', async () => {
    const { userFallback } = await import('@/process/services/workbarn/auto/index');
    expect(userFallback({ workbarn_auto: true }, 'claude')).toEqual({ fallbackBrand: 'codex' });
    expect(userFallback({ workbarn_auto: true }, 'codex')).toEqual({ fallbackBrand: 'claude' });
    // Auto off (or never on): the agent the user picked runs, and waits for usage instead of switching.
    expect(userFallback({ workbarn_auto: false }, 'claude')).toEqual({});
    expect(userFallback({}, 'codex')).toEqual({});
  });
});
