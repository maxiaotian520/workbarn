import fs from 'node:fs';
import path from 'node:path';
import {
  CLI_EFFORTS,
  DEFAULT_ROUTING_SETTINGS,
  type CliEngine,
  type ExecutionSelection,
  type RoutingDecision,
  type RoutingKind,
  type RoutingSettings,
  type RoutingState,
} from '@/common/platformTypes';
import { atomicWrite, hash, readJson } from '../../memory/io';
import { cliEnvironment, runCommand } from '../../processTools';
import { CliUpdateService, cliPath } from '../CliUpdateService';
import {
  brainArgs,
  brainInput,
  brainOutput,
  validateBrainResult,
  type BrainChoice,
  type BrainRequest,
  type BrainResult,
} from './brain';

type Deps = { run: typeof runCommand; now: () => Date };
type CachedRoutine = { at: string; selection: ExecutionSelection };
const MAX_DECISIONS = 200;
const ROUTINE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Central allocator. Every task asks the brain (a small tool-less Claude Code call, Opus 5.5 at
 * medium effort by default) which model and effort it deserves. Failures never block the task:
 * the caller keeps its current selection. State lives in data/platform/routing so the desktop
 * process and the background workers share settings, routine decisions and the decision log.
 */
export class TaskRouter {
  readonly directory: string;
  private readonly deps: Deps;
  constructor(
    readonly stateRoot: string,
    deps: Partial<Deps> = {}
  ) {
    this.directory = path.join(stateRoot, 'routing');
    this.deps = { run: runCommand, now: () => new Date(), ...deps };
  }
  settings(): RoutingSettings {
    return { ...DEFAULT_ROUTING_SETTINGS, ...readJson<Partial<RoutingSettings>>(this.file('settings.json'), {}) };
  }
  configure(input: Record<string, unknown>): RoutingState {
    const next = { ...this.settings(), ...input } as RoutingSettings;
    if (
      typeof next.enabled !== 'boolean' ||
      typeof next.model !== 'string' ||
      !next.model.trim() ||
      next.model.length > 200 ||
      next.model.startsWith('-') ||
      [...next.model].some((character) => character.charCodeAt(0) < 32) ||
      !['low', 'medium', 'high'].includes(next.effort) ||
      !Number.isInteger(next.timeoutSeconds) ||
      next.timeoutSeconds < 10 ||
      next.timeoutSeconds > 180
    )
      throw new Error('Invalid allocation settings.');
    atomicWrite(this.file('settings.json'), {
      enabled: next.enabled,
      model: next.model.trim(),
      effort: next.effort,
      timeoutSeconds: next.timeoutSeconds,
    });
    return this.status();
  }
  status(): RoutingState {
    return { settings: this.settings(), decisions: this.decisions().slice(0, 50) };
  }
  /** Models and efforts the CLI itself reports (refreshed daily by CliUpdateService). */
  catalog(engine: CliEngine): BrainChoice[] {
    const allowed = CLI_EFFORTS[engine] as readonly string[];
    return new CliUpdateService(this.stateRoot)
      .read()
      .targets[engine].models.filter((model) => model.id !== 'default')
      .map((model) => ({
        value: model.id,
        label: model.label,
        efforts: model.efforts.filter((effort) => allowed.includes(effort)),
      }));
  }
  /** Ask the brain for one task. Returns null when disabled or when the brain is unavailable. */
  async decide(request: BrainRequest): Promise<BrainResult | null> {
    const settings = this.settings();
    if (!settings.enabled || !request.task.trim() || (!request.models.length && !request.efforts.length)) return null;
    const started = this.deps.now().getTime();
    const record = (decision: Partial<RoutingDecision> & Pick<RoutingDecision, 'reason' | 'source'>): void =>
      this.record({
        at: new Date(started).toISOString(),
        kind: request.kind,
        engine: request.engine,
        task: (request.role ? request.role + ': ' : '') + request.task.trim().replace(/\s+/g, ' ').slice(0, 80),
        previousModel: request.current?.model,
        previousEffort: request.current?.effort,
        durationMs: this.deps.now().getTime() - started,
        ...decision,
      });
    try {
      fs.mkdirSync(this.file('cache/temp'), { recursive: true });
      const raw = await this.deps.run(cliPath('claude'), brainArgs(settings), this.file('cache'), {
        input: brainInput(request),
        timeout: settings.timeoutSeconds * 1000,
        env: {
          ...cliEnvironment(this.file('cache')),
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          CLAUDE_CODE_TMPDIR: this.file('cache/temp'),
        },
      });
      const result = validateBrainResult(brainOutput(raw), request);
      record({ ...result, source: 'brain' });
      return result;
    } catch (error) {
      record({ reason: ((error as Error).message || String(error)).slice(0, 300), source: 'fallback' });
      return null;
    }
  }
  /**
   * Recurring background jobs (memory extraction, summaries) are routed once per job type and
   * CLI catalog, then reused for a day, so the brain never costs more than the job it routes.
   */
  async routine(job: string, description: string, engine: CliEngine): Promise<ExecutionSelection> {
    const models = this.catalog(engine);
    const key = hash(JSON.stringify([job, engine, models]));
    const cache = readJson<Record<string, CachedRoutine>>(this.file('routine.json'), {});
    const hit = cache[key];
    if (hit && this.deps.now().getTime() - new Date(hit.at).getTime() < ROUTINE_TTL_MS) return hit.selection;
    const result = await this.decide({
      kind: 'routine',
      engine,
      role: job,
      task: description,
      models,
      efforts: [...CLI_EFFORTS[engine]],
    });
    if (!result) return {};
    const selection = { model: result.model, effort: result.effort };
    const fresh = Object.fromEntries(
      Object.entries(cache).filter(([, row]) => this.deps.now().getTime() - new Date(row.at).getTime() < ROUTINE_TTL_MS)
    );
    atomicWrite(this.file('routine.json'), {
      ...fresh,
      [key]: { at: this.deps.now().toISOString(), selection },
    });
    return selection;
  }
  /** Brain choice for a one-off background task, falling back to the caller's explicit selection. */
  async select(
    request: Omit<BrainRequest, 'models' | 'efforts'> & { engine: CliEngine },
    explicit: ExecutionSelection = {}
  ): Promise<ExecutionSelection> {
    if (explicit.model || explicit.effort) return explicit;
    const result = await this.decide({
      ...request,
      models: this.catalog(request.engine),
      efforts: [...CLI_EFFORTS[request.engine]],
    });
    return result ? { model: result.model, effort: result.effort } : explicit;
  }
  /** Log a task the brain could not allocate (for example a session without options yet). */
  skipped(target: { kind: RoutingKind; engine: string; role?: string }, task: string, reason: string): void {
    this.record({
      at: this.deps.now().toISOString(),
      kind: target.kind,
      engine: target.engine,
      task: (target.role ? target.role + ': ' : '') + task.trim().replace(/\s+/g, ' ').slice(0, 80),
      reason,
      source: 'fallback',
      durationMs: 0,
    });
  }
  private decisions(): RoutingDecision[] {
    try {
      const rows = readJson<unknown>(this.file('decisions.json'), []);
      return Array.isArray(rows) ? (rows as RoutingDecision[]) : [];
    } catch {
      return [];
    }
  }
  private record(decision: RoutingDecision): void {
    try {
      atomicWrite(this.file('decisions.json'), [decision, ...this.decisions()].slice(0, MAX_DECISIONS));
    } catch {
      /* The log is diagnostic only; routing continues without it. */
    }
  }
  private file(name: string): string {
    return path.join(this.directory, name);
  }
}
