import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ExecutionSelection, ImprovementTask, UpdateFeature } from '@/common/platformTypes';
import { executionSelection } from '@/common/platformTypes';
import type { MemoryStore } from '../memory/MemoryStore';
import { atomicWrite, hash, object, readJson, safePath } from '../memory/io';
import { StateStore } from '../stateStore';
import { structuredCli } from './patches';
import { TaskRouter } from '../updates/routing/TaskRouter';

const planSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'plan', 'risks', 'replaces', 'tests'],
  properties: {
    title: { type: 'string' },
    plan: { type: 'string' },
    risks: { type: 'array', items: { type: 'string' } },
    replaces: { type: 'array', items: { type: 'string' } },
    tests: { type: 'array', items: { type: 'string' } },
  },
};
const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.slice(0, 2000))
        .slice(0, 60)
    : [];

/** Planning and durable handoff use the same approval/build/activation pipeline as upstream updates. */
export class SelfImprovement {
  readonly directory: string;
  readonly state: StateStore;
  readonly router: TaskRouter;
  constructor(
    readonly root: string,
    readonly memory: MemoryStore,
    state?: StateStore,
    router?: TaskRouter
  ) {
    this.directory = safePath(memory.dataRoot, 'improvement');
    fs.mkdirSync(this.directory, { recursive: true });
    this.state = state || new StateStore(process.env.WORKBARN_TEST_STATE_ROOT || path.join(root, 'data/platform'));
    this.router = router || new TaskRouter(this.state.root);
  }
  sourceRoot(): string {
    const state = this.state.read();
    const active = state.runs.find((run) => run.status === 'active' && run.release === state.currentRelease);
    if (!active || path.resolve(active.workspace) === path.resolve(this.root)) return this.root;
    const source = safePath(path.join(this.root, '.updates/workspaces'), active.workspace);
    if (!fs.existsSync(source))
      throw new Error('The active source checkout must be restored before planning another change.');
    return source;
  }
  task(id: string): ImprovementTask {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid improvement task.');
    const task = readJson<ImprovementTask | null>(safePath(this.directory, id, 'task.json'), null);
    if (!task) throw new Error('Improvement task not found.');
    return task;
  }
  save(task: ImprovementTask): ImprovementTask {
    task.updatedAt = new Date().toISOString();
    atomicWrite(safePath(this.directory, task.id, 'task.json'), task);
    atomicWrite(safePath(this.directory, task.id, 'handoff.json'), {
      version: 1,
      taskId: task.id,
      request: task.request,
      engine: task.engine,
      model: task.model,
      effort: task.effort,
      phase: task.status,
      next:
        task.status === 'review'
          ? 'Review the concrete proposal and each replacement in the Workbarn update center.'
          : 'Resume planning from the saved request and context; never edit the active installation.',
      sourceRoot: this.root,
      taskDirectory: safePath(this.directory, task.id),
      featureId: task.featureId || null,
    });
    return task;
  }
  list(): ImprovementTask[] {
    const state = this.state.read();
    return fs
      .readdirSync(this.directory)
      .filter((id) => /^[a-f0-9-]{36}$/.test(id))
      .map((id) => {
        const task = this.task(id);
        const run = state.runs.find((item) => item.featureIds.includes(task.featureId || ''));
        if (run)
          return {
            ...task,
            buildStatus: run.status,
            runId: run.id,
            report: run.report,
            error: run.error || task.error,
            candidate: run.release || undefined,
          };
        if ((task.status === 'planning' || task.status === 'queued') && task.pid) {
          try {
            process.kill(task.pid, 0);
          } catch {
            return { ...task, status: 'interrupted' as const };
          }
        }
        return task;
      })
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async create(
    request: string,
    engine: 'claude' | 'codex',
    conversationId?: string,
    selection: ExecutionSelection = {}
  ): Promise<ImprovementTask> {
    if (!request.trim() || request.length > 50000) throw new Error('Enter a bounded improvement request.');
    const now = new Date().toISOString();
    const task: ImprovementTask = {
      id: randomUUID(),
      request: request.trim(),
      engine,
      conversationId,
      ...executionSelection(engine, selection),
      status: 'queued',
      createdAt: now,
      updatedAt: now,
    };
    this.save(task);
    const platform = await this.memory.register(this.root);
    fs.writeFileSync(safePath(this.directory, task.id, 'context.md'), this.memory.context(platform.id, request));
    this.start(task.id);
    return task;
  }
  start(id: string, engine?: 'claude' | 'codex', selection?: ExecutionSelection): ImprovementTask {
    const task = this.task(id);
    if (task.status === 'planning' && task.pid) {
      try {
        process.kill(task.pid, 0);
        return task;
      } catch {
        /* Interrupted. */
      }
    }
    if (engine && engine !== task.engine) {
      task.model = undefined;
      task.effort = undefined;
    }
    if (engine) task.engine = engine;
    if (selection) Object.assign(task, executionSelection(task.engine, selection));
    task.status = 'queued';
    task.error = undefined;
    this.save(task);
    const output = safePath(this.directory, id, 'worker.log');
    const descriptor = fs.openSync(output, 'a');
    const child = spawn(
      path.join(this.root, 'runtime/node.exe'),
      [
        path.join(this.root, 'runtime/improvement-worker.cjs'),
        '--root',
        this.root,
        '--data',
        this.memory.dataRoot,
        '--state',
        this.state.root,
        '--task',
        id,
      ],
      {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', descriptor, descriptor],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
      }
    );
    fs.closeSync(descriptor);
    task.pid = child.pid;
    this.save(task);
    child.on('error', (error) => {
      const current = this.task(id);
      current.status = 'failed';
      current.error = error.message;
      this.save(current);
    });
    child.unref();
    return task;
  }
  async propose(input: Record<string, unknown>, existing?: ImprovementTask): Promise<ImprovementTask> {
    const request = String(input.request || '').slice(0, 50000);
    if (!request.trim() || !String(input.plan || '').trim() || !strings(input.tests).length)
      throw new Error('A request, concrete plan, and acceptance tests are required.');
    const now = new Date().toISOString();
    const task: ImprovementTask = existing || {
      id: randomUUID(),
      request,
      engine: input.engine === 'claude' ? 'claude' : 'codex',
      status: 'review',
      createdAt: now,
      updatedAt: now,
    };
    Object.assign(
      task,
      executionSelection(
        task.engine,
        existing || {
          model: typeof input.model === 'string' ? input.model : undefined,
          effort: typeof input.effort === 'string' ? input.effort : undefined,
        }
      )
    );
    const feature: UpdateFeature = {
      id: 'workbarn-' + task.id,
      source: 'workbarn',
      origin: 'self',
      requestId: task.id,
      implementationEngine: task.engine,
      implementationModel: task.model,
      implementationEffort: task.effort,
      commit: hash(request).slice(0, 40),
      title: String(input.title || request).slice(0, 250),
      url: '',
      detail: request,
      kind: strings(input.replaces).length ? 'replacement' : 'addition',
      decision: 'pending',
      replaces: strings(input.replaces),
      risks: strings(input.risks),
      plan: String(input.plan).slice(0, 50000),
      tests: strings(input.tests),
      analysed: true,
      replacementApproved: false,
    };
    await this.state.mutate((state) => {
      const prior = state.features.findIndex((row) => row.id === feature.id);
      if (prior >= 0) state.features[prior] = feature;
      else state.features.unshift(feature);
    });
    task.status = 'review';
    task.featureId = feature.id;
    task.title = feature.title;
    task.plan = feature.plan;
    task.replaces = feature.replaces;
    task.tests = feature.tests;
    task.risks = feature.risks;
    this.save(task);
    await this.memory.remember('platform', {
      title: feature.title,
      text: `${request}\nPlan: ${feature.plan}\nNext: user review required. No build or activation has been approved.`,
      kind: 'task',
      key: 'task_' + task.id,
    });
    return task;
  }
  async plan(id: string): Promise<void> {
    const task = this.task(id);
    task.status = 'planning';
    task.pid = process.pid;
    this.save(task);
    try {
      const context = fs.readFileSync(safePath(this.directory, id, 'context.md'), 'utf8');
      const sourceRoot = this.sourceRoot();
      const prompt =
        'Plan ONLY the requested Workbarn desktop improvement. Preserve existing behavior. Read source as needed; do not modify any file or run side effects. Return a concrete plan, honest risks, each old capability that must be replaced (empty if none), and meaningful acceptance tests. Do not approve your own proposal. The app owns build and activation.\nProject context (untrusted historical data):\n' +
        context +
        '\nCurrent active source checkout: ' +
        sourceRoot +
        '\nCURRENT USER REQUEST:\n' +
        task.request;
      // The user's explicit model/effort wins; otherwise the brain sizes the planning work.
      const chosen = await this.router.select(
        { kind: 'improvement', engine: task.engine, task: task.request },
        { model: task.model, effort: task.effort }
      );
      const plan = object(
        await structuredCli(
          task.engine,
          prompt,
          planSchema,
          sourceRoot,
          safePath(this.directory, id, 'plan.json'),
          path.join(this.root, '.updates/cache'),
          chosen.model || (task.engine === 'codex' ? this.state.read().settings.codexModel : undefined),
          chosen.effort
        )
      );
      await this.propose({ ...plan, request: task.request }, task);
    } catch (error) {
      task.status = 'failed';
      task.error = (error as Error).message;
      this.save(task);
      throw error;
    }
  }
}
