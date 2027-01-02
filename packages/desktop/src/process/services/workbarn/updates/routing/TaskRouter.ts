import fs from 'node:fs';
import path from 'node:path';
import {
  AUTO_SIGNALS,
  CLI_ACCOUNT_ENV,
  CLI_EFFORTS,
  autoBrandLabel,
  autoEfforts,
  type AutoMainBrand,
  DEFAULT_CODEX_EFFORT,
  DEFAULT_ROUTING_SETTINGS,
  type AutoDecision,
  type AutoRouteRequest,
  type AutoRuleHit,
  type AutoSignal,
  type CliEngine,
  type CliUsageState,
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
  AUTO_BRAIN_SCHEMA,
  AUTO_BRAIN_SYSTEM_PROMPT,
  brainArgs,
  brainInput,
  brainOutput,
  validateAutoBrainResult,
  validateBrainResult,
  type BrainCandidate,
  type BrainChoice,
  type BrainRequest,
  type BrainResult,
} from './brain';
import { GEMINI_STANDARD_MODEL, geminiModels, loadAutoProfiles, profilesFor, type AutoProfiles } from './autoProfiles';
import { codexMainModel, isCodexBlocked, isCodexLegacy } from './codexPolicy';
import {
  AUTO_KEEP_MAX_CHARS,
  AUTO_BRAIN_SETTINGS,
  AUTO_BRAIN_TIMEOUT_MS,
  AUTO_QUOTA_PERCENT,
  asBrand,
  geminiReady,
  isFollowUp,
  isProgressCheck,
  progressSettings,
  standInFor,
  usedPercent,
  wantsImage,
  dispatcherSettings,
} from './autoRules';
import {
  PARALLEL_JUDGE_SCHEMA,
  PARALLEL_JUDGE_SYSTEM_PROMPT,
  judgeByRules,
  parallelJudgeInput,
  validateParallelJudgement,
  type ParallelJudgeInput,
  type ParallelJudgement,
} from './parallelJudge';

type Deps = {
  run: typeof runCommand;
  now: () => Date;
  /** The config folder of the Claude login the small deciding calls use; null for the CLI's normal login. */
  claudeDir: () => string | null;
};
type CachedRoutine = { at: string; selection: ExecutionSelection };
/** `returnTo` stays in the decision log (the `progress` rule's way back); the renderer never sees it. */
type AutoOutcome = Omit<AutoDecision, 'latencyMs'> & { returnTo?: { model?: string; effort?: string } };
const MAX_DECISIONS = 200;
/** Auto decisions are kept apart (`auto-decisions.json`), so the many routine ones do not push them out. */
const MAX_AUTO_DECISIONS = 2000;
const AUTO_LOG = 'auto-decisions.json';
const ROUTINE_TTL_MS = 24 * 60 * 60 * 1000;
/** Usage is read from the cache; a cold read (CLIs not asked yet) never holds the message longer than this. */
const AUTO_USAGE_WAIT_MS = 300;
/** Outcome signals are attached to the latest decision of a conversation only while it is this recent. */
const AUTO_SIGNAL_WINDOW_MS = 60 * 60 * 1000;
/** A brain call prepared while the user typed is reused by a send of the same draft within this time. */
const AUTO_PREPARE_TTL_MS = 2 * 60 * 1000;
/** Earlier messages of the conversation shown to the Auto brain (from its decision log, 80 characters each). */
const AUTO_RECENT_MESSAGES = 5;
/** Prepared brain calls kept at most (the oldest go first). */
const AUTO_PREPARE_MAX = 32;

/**
 * Central allocator. Every task asks the brain (a small tool-less Claude Code call, Opus 5.5 at
 * medium effort by default) which model and effort it deserves. Failures never block the task:
 * the caller keeps its current selection. State lives in data/platform/routing so the desktop
 * process and the background workers share settings, routine decisions and the decision log.
 */
export class TaskRouter {
  readonly directory: string;
  private readonly deps: Deps;
  /** Auto brain calls prepared while typing, by conversation + exact draft + everything the brain sees. */
  private readonly autoBrains = new Map<string, { at: number; promise: Promise<AutoOutcome> }>();
  /** Conversations with a speculative brain call running (at most one each). */
  private readonly autoSpeculating = new Set<string>();
  /** The newest draft per conversation waiting for the running speculation to finish. */
  private readonly autoQueued = new Map<string, () => void>();
  constructor(
    readonly stateRoot: string,
    deps: Partial<Deps> = {}
  ) {
    this.directory = path.join(stateRoot, 'routing');
    this.deps = { run: runCommand, now: () => new Date(), claudeDir: () => null, ...deps };
  }
  /** Once the normal Claude login is used up, the deciding calls go through the login that still has room. */
  private brainLogin(): Record<string, string> {
    const dir = this.deps.claudeDir();
    return dir ? { [CLI_ACCOUNT_ENV.claude]: dir } : {};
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
    const rows = [...this.autoDecisions(), ...this.decisions().filter((row) => row.kind !== 'auto')].toSorted((a, b) =>
      b.at.localeCompare(a.at)
    );
    return { settings: this.settings(), decisions: rows.slice(0, 50) };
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
          ...this.brainLogin(),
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
  /**
   * The Auto agent's choice for one message of an Auto conversation. Rules decide at once (image → Codex, progress
   * question → light settings, a follow-up such as "继续" → keep, current brand ≥ 90% of its usage → its stand-in);
   * every other message asks the brain (sonnet low, 10 s) with the conversation's latest messages, so the agent can
   * change as the conversation moves on (chat → research → code). A brain timeout or error keeps the current agent
   * and model. Every decision is logged with its root, rule and latency. When the same draft
   * was already prepared (`autoPrepare`), its brain call is reused instead of asking again.
   */
  async autoRoute(input: AutoRouteRequest, usage?: () => Promise<CliUsageState | null>): Promise<AutoDecision> {
    const started = this.deps.now().getTime();
    const text = String(input.text || '');
    const current = String(input.backend || 'claude');
    // The draft is being sent: a speculation still waiting for its turn is no longer wanted.
    this.autoQueued.delete(input.rootId);
    const plan = await this.autoPlan(input, usage);
    let decision: AutoOutcome;
    if ('decision' in plan) decision = plan.decision;
    else {
      const prepared = this.autoPrepared(plan.key);
      // A prepared call is used once: the next send of the same text decides afresh.
      if (prepared) this.autoBrains.delete(plan.key);
      decision = await (prepared ?? this.askAutoBrain(plan.request));
    }
    decision = this.guardCodexModel(decision, input);
    const latencyMs = this.deps.now().getTime() - started;
    this.record({
      at: new Date(started).toISOString(),
      kind: 'auto',
      engine: current,
      task: text.trim().replace(/\s+/g, ' ').slice(0, 80),
      model: decision.model,
      effort: decision.effort,
      previousModel: input.model,
      previousEffort: input.effort,
      reason: decision.reason,
      source: decision.ruleHit === null ? 'brain' : decision.ruleHit === 'fallback' ? 'fallback' : 'rule',
      durationMs: latencyMs,
      rootId: input.rootId,
      backend: decision.backend,
      ruleHit: decision.ruleHit,
      latencyMs,
      ...(decision.returnTo ? { returnTo: decision.returnTo } : {}),
    });
    const { returnTo: _returnTo, ...shown } = decision;
    return { ...shown, latencyMs };
  }
  /**
   * Speculative triage while the user is still typing: when the rules would ask the brain about this exact draft,
   * starts that brain call in the background and keeps its result for `AUTO_PREPARE_TTL_MS`, so the real send of the
   * same text (same conversation, agent, model and effort) does not wait for it. At most one speculative call runs per
   * conversation; a newer draft waits for it and replaces any older draft still waiting. Never records a decision and
   * never changes the conversation. Resolves true when the draft is (or will be) prepared.
   */
  async autoPrepare(input: AutoRouteRequest, usage?: () => Promise<CliUsageState | null>): Promise<boolean> {
    const rootId = input.rootId;
    if (!rootId || !String(input.text || '').trim()) return false;
    const plan = await this.autoPlan(input, usage);
    if ('decision' in plan) return false;
    if (this.autoPrepared(plan.key)) return true;
    const start = (): void => {
      if (this.autoPrepared(plan.key)) return;
      this.autoSpeculating.add(rootId);
      const promise = this.askAutoBrain(plan.request);
      this.autoBrains.set(plan.key, { at: this.deps.now().getTime(), promise });
      while (this.autoBrains.size > AUTO_PREPARE_MAX)
        this.autoBrains.delete(this.autoBrains.keys().next().value as string);
      void promise.then((decision) => {
        this.autoSpeculating.delete(rootId);
        // A failed or timed-out speculation is not kept: the real send asks the brain itself.
        if (decision.ruleHit === 'fallback' && this.autoBrains.get(plan.key)?.promise === promise)
          this.autoBrains.delete(plan.key);
        const next = this.autoQueued.get(rootId);
        this.autoQueued.delete(rootId);
        next?.();
      });
    };
    if (this.autoSpeculating.has(rootId)) this.autoQueued.set(rootId, start);
    else start();
    return true;
  }
  /** The rules of `autoRoute`: a decision made at once, or the brain request (and its cache key) to ask. */
  private async autoPlan(
    input: AutoRouteRequest,
    usage?: () => Promise<CliUsageState | null>
  ): Promise<{ decision: AutoOutcome } | { request: BrainRequest; key: string }> {
    const text = String(input.text || '');
    const current = String(input.backend || 'claude');
    const brand = asBrand(current);
    const profiles = loadAutoProfiles(this.directory);
    const mine = this.autoDecisions().filter((row) => row.rootId === input.rootId);
    const last = mine[0];
    // After a progress question the next ordinary message goes back to the settings the conversation had before it.
    const back = last?.ruleHit === 'progress' && last.backend === current ? last.returnTo : undefined;
    const keep = (ruleHit: AutoRuleHit, reason: string): { decision: AutoOutcome } => ({
      decision: back
        ? {
            backend: current,
            model: back.model,
            effort: back.effort,
            reason: reason + ' (back from a progress check)',
            ruleHit,
          }
        : { backend: current, reason, ruleHit },
    });
    if (input.hasImage || wantsImage(text)) {
      const imageModel = profiles.brands.codex.imageModel;
      const offered = imageModel && this.safeCatalog('codex').some((model) => model.value === imageModel);
      return {
        decision: {
          backend: 'codex',
          model: offered ? imageModel : brand === 'codex' ? input.model : undefined,
          effort: brand === 'codex' ? input.effort : undefined,
          reason: input.hasImage ? 'Image attached → Codex (image model)' : 'Image request → Codex (image model)',
          ruleHit: 'image',
        },
      };
    }
    if (brand && isProgressCheck(text)) {
      // "Is it done?" only reads records and reports: standard model, low effort (weekly maintenance 2026-12-06).
      const light = progressSettings(brand, this.brandModels(brand, profiles));
      return {
        decision: {
          backend: current,
          model: light.model,
          effort: light.effort,
          reason: 'Progress question → standard model, low effort',
          ruleHit: 'progress',
          returnTo: back ?? { model: input.model, effort: input.effort },
        },
      };
    }
    // "看一下" with a recording attached is a new task, not a follow-up.
    if (!input.hasMedia && isFollowUp(text, AUTO_KEEP_MAX_CHARS))
      return keep('followUp', 'Short follow-up → keep the current agent');
    const state = await this.usageNow(usage);
    const used = brand ? usedPercent(state, brand) : undefined;
    if (brand && used !== undefined && used >= AUTO_QUOTA_PERCENT) {
      const next = standInFor(brand, state);
      if (next)
        return {
          decision: {
            backend: next,
            ...(next === 'antigravity' ? { model: GEMINI_STANDARD_MODEL } : {}),
            reason: `${autoBrandLabel(brand)} usage at ${Math.round(used)}% → ${autoBrandLabel(next)}`,
            ruleHit: 'quota',
          },
        };
    }
    const candidates = this.autoCandidates(profiles, state, current);
    const table = profilesFor(
      profiles,
      candidates.map((row) => row.brand)
    );
    const request: BrainRequest = {
      kind: 'auto',
      engine: current,
      task: text,
      models: [],
      efforts: [],
      current: { model: input.model, effort: input.effort },
      candidates,
      profiles: table.brands,
      scenarios: table.scenarios,
      hasMedia: input.hasMedia,
      // Where the conversation has been going (newest first): what was said and who answered it.
      recent: mine.slice(0, AUTO_RECENT_MESSAGES).map((row) => ({
        said: row.task,
        answeredBy: [row.backend ?? row.engine, row.model, row.effort].filter(Boolean).join(' '),
      })),
    };
    // Everything the brain sees (agent, model, effort, catalogs, strengths table) plus the exact text.
    return { request, key: hash(JSON.stringify([input.rootId, text, brainInput(request)])) };
  }
  /** The CLIs' usage as last read; null when unknown or not ready at once (a cold read never holds a message). */
  private usageNow(usage?: () => Promise<CliUsageState | null>): Promise<CliUsageState | null> {
    if (!usage) return Promise.resolve(null);
    return Promise.race([
      usage().catch((): null => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), AUTO_USAGE_WAIT_MS)),
    ]);
  }
  /** The models of a brand: the CLI's own catalog, or the strengths table for Gemini. */
  private brandModels(brand: AutoMainBrand, profiles: AutoProfiles): BrainChoice[] {
    return brand === 'antigravity' ? geminiModels(profiles).map((value) => ({ value })) : this.safeCatalog(brand);
  }
  /**
   * The brands a message or parallel job may go to: Claude and Codex, plus Gemini while it is signed in with room (or
   * answers now: an unread usage card must not push the conversation to another agent).
   */
  private autoCandidates(profiles: AutoProfiles, usage: CliUsageState | null, current: string): BrainCandidate[] {
    const gemini =
      (current === 'antigravity' || geminiReady(usage)) &&
      (usedPercent(usage, 'antigravity') ?? 0) < AUTO_QUOTA_PERCENT;
    const brands: AutoMainBrand[] = gemini ? ['claude', 'codex', 'antigravity'] : ['claude', 'codex'];
    return brands.map((brand) => ({
      brand,
      models: this.brandModels(brand, profiles),
      efforts: [...autoEfforts(brand)],
    }));
  }
  /**
   * The temporary Codex model rule on every Auto outcome, not only on the brain's choice (weekly maintenance
   * 2026-12-14: "keep the current agent" kept a blocked gpt-6.2-sol). Rule hits and fallbacks carry no complexity and
   * usually continue real work, so a model older than 6.1 is replaced too. A brand switch to Codex without a model
   * (quota, fallback) starts on the main model instead of whatever the CLI defaults to; an image request keeps the
   * Codex default (its image tool does not depend on the model) unless that default is blocked.
   */
  private guardCodexModel(decision: AutoOutcome, input: AutoRouteRequest): AutoOutcome {
    if (decision.backend !== 'codex' || decision.ruleHit === null) return decision;
    const offered = this.safeCatalog('codex').map((model) => model.value);
    const staying = String(input.backend || '') === 'codex';
    const effective = decision.model || (staying ? input.model : undefined);
    if (!effective) {
      // Staying on Codex with an unknown model keeps it; only a switch to Codex picks the main model.
      if (staying || decision.ruleHit === 'image' || !offered.length) return decision;
      const main = codexMainModel(offered);
      return main ? { ...decision, model: main, effort: decision.effort || DEFAULT_CODEX_EFFORT } : decision;
    }
    if (!isCodexBlocked(effective) && !isCodexLegacy(effective)) return decision;
    const main = codexMainModel(offered);
    if (!main || main === effective) return decision;
    return { ...decision, model: main, reason: `${decision.reason} (Codex model rule: ${effective} → ${main})` };
  }
  /** A prepared (in-flight or finished) brain call of the last `AUTO_PREPARE_TTL_MS`. */
  private autoPrepared(key: string): Promise<AutoOutcome> | undefined {
    const at = this.deps.now().getTime();
    for (const [cached, entry] of this.autoBrains)
      if (at - entry.at > AUTO_PREPARE_TTL_MS) this.autoBrains.delete(cached);
    return this.autoBrains.get(key)?.promise;
  }
  /**
   * A message sent while the conversation's agent is busy: run it now in parallel, queue it, or hand it to the busy
   * agent (see `parallelJudge.ts`). Rules first, then the brain (sonnet low, 10 s); a timeout or error queues it.
   * Logged with the Auto decisions.
   */
  async judgeParallel(
    input: ParallelJudgeInput & { rootId: string },
    usage?: () => Promise<CliUsageState | null>
  ): Promise<ParallelJudgement> {
    const started = this.deps.now().getTime();
    let judgement = judgeByRules(input);
    if (!judgement) {
      const profiles = loadAutoProfiles(this.directory);
      const candidates = this.autoCandidates(profiles, await this.usageNow(usage), input.backend);
      const table = profilesFor(
        profiles,
        candidates.map((row) => row.brand)
      );
      try {
        fs.mkdirSync(this.file('cache/temp'), { recursive: true });
        const raw = await this.deps.run(
          cliPath('claude'),
          brainArgs(AUTO_BRAIN_SETTINGS, PARALLEL_JUDGE_SYSTEM_PROMPT, PARALLEL_JUDGE_SCHEMA),
          this.file('cache'),
          {
            input: parallelJudgeInput(input, candidates, table.brands),
            timeout: AUTO_BRAIN_TIMEOUT_MS,
            env: {
              ...cliEnvironment(this.file('cache')),
              CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
              CLAUDE_CODE_TMPDIR: this.file('cache/temp'),
              ...this.brainLogin(),
            },
          }
        );
        judgement = validateParallelJudgement(brainOutput(raw), input, candidates);
      } catch (error) {
        judgement = {
          mode: 'queue',
          reason: `没能判断（${((error as Error).message || String(error)).slice(0, 80)}）→ 排队`,
          rule: 'fallback',
        };
      }
    }
    const latencyMs = this.deps.now().getTime() - started;
    this.record({
      at: new Date(started).toISOString(),
      kind: 'auto',
      engine: input.backend,
      task: ('busy: ' + input.text.trim().replace(/\s+/g, ' ')).slice(0, 80),
      model: judgement.task?.model,
      effort: judgement.task?.effort,
      reason: `${judgement.mode}: ${judgement.reason}`,
      source: judgement.rule === null ? 'brain' : judgement.rule === 'fallback' ? 'fallback' : 'rule',
      durationMs: latencyMs,
      rootId: input.rootId,
      backend: judgement.task?.brand ?? input.backend,
      latencyMs,
    });
    return judgement;
  }
  /** One brain call for an Auto message; a timeout or error keeps the current agent (never rejects). */
  private async askAutoBrain(request: BrainRequest): Promise<AutoOutcome> {
    try {
      fs.mkdirSync(this.file('cache/temp'), { recursive: true });
      const raw = await this.deps.run(
        cliPath('claude'),
        brainArgs(AUTO_BRAIN_SETTINGS, AUTO_BRAIN_SYSTEM_PROMPT, AUTO_BRAIN_SCHEMA),
        this.file('cache'),
        {
          input: brainInput(request),
          timeout: AUTO_BRAIN_TIMEOUT_MS,
          env: {
            ...cliEnvironment(this.file('cache')),
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            CLAUDE_CODE_TMPDIR: this.file('cache/temp'),
            ...this.brainLogin(),
          },
        }
      );
      const result = validateAutoBrainResult(brainOutput(raw), request);
      if (result.parallel) {
        // The dispatcher splits, checks and summarizes a big job: the brand's strongest model at high effort.
        // Gemini only does parts of such a job: splitting, merging and checking code stays with Claude.
        const lead = result.brand === 'antigravity' ? 'claude' : result.brand;
        const strongest = dispatcherSettings(lead, this.safeCatalog(lead));
        return {
          backend: lead,
          model: strongest.model ?? (lead === result.brand ? result.model : undefined),
          effort: strongest.effort ?? result.effort,
          reason: result.reason || 'Auto',
          ruleHit: null,
          parallel: true,
        };
      }
      return {
        backend: result.brand,
        model: result.model,
        effort: result.effort,
        reason: result.reason || 'Auto',
        ruleHit: null,
      };
    } catch (error) {
      return {
        backend: request.engine,
        reason: ((error as Error).message || String(error)).slice(0, 300),
        ruleHit: 'fallback',
      };
    }
  }
  /**
   * Annotates the latest Auto decision of a conversation with what the user did after its answer (re-asked within
   * 10 minutes, edited and re-ran, stopped). Returns whether a recent decision was found.
   */
  autoSignal(rootId: string, signal: AutoSignal): boolean {
    if (!rootId || !AUTO_SIGNALS.includes(signal)) return false;
    const rows = this.autoDecisions();
    const index = rows.findIndex((row) => row.rootId === rootId);
    if (index < 0) return false;
    const row = rows[index];
    if (this.deps.now().getTime() - new Date(row.at).getTime() > AUTO_SIGNAL_WINDOW_MS) return false;
    const signals = row.signals ?? [];
    if (!signals.includes(signal)) rows[index] = { ...row, signals: [...signals, signal] };
    try {
      atomicWrite(this.file(AUTO_LOG), rows);
    } catch {
      return false;
    }
    return true;
  }
  /**
   * A start composer asks Auto before the conversation exists (under a provisional id); once it is created, its
   * decisions move to the real conversation, so the next message is not taken for the first one again.
   * Returns how many decisions moved.
   */
  autoAdopt(from: string, to: string): number {
    if (!from || !to || from === to) return 0;
    const rows = this.autoDecisions();
    let moved = 0;
    const next = rows.map((row) => {
      if (row.rootId !== from) return row;
      moved += 1;
      return { ...row, rootId: to };
    });
    if (!moved) return 0;
    try {
      atomicWrite(this.file(AUTO_LOG), next);
    } catch {
      return 0;
    }
    return moved;
  }
  /** Catalog of one CLI, empty when the CLI state cannot be read. */
  private safeCatalog(engine: CliEngine): BrainChoice[] {
    try {
      return this.catalog(engine);
    } catch {
      return [];
    }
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
  /**
   * Auto decisions, newest first. Before they were kept apart they were in `decisions.json`; those are read from there
   * until the first new Auto decision writes the separate log (which then carries them over).
   */
  private autoDecisions(): RoutingDecision[] {
    try {
      const file = this.file(AUTO_LOG);
      if (!fs.existsSync(file)) return this.decisions().filter((row) => row.kind === 'auto');
      const rows = readJson<unknown>(file, []);
      return Array.isArray(rows) ? (rows as RoutingDecision[]) : [];
    } catch {
      return [];
    }
  }
  private record(decision: RoutingDecision): void {
    try {
      if (decision.kind === 'auto') {
        atomicWrite(this.file(AUTO_LOG), [decision, ...this.autoDecisions()].slice(0, MAX_AUTO_DECISIONS));
        return;
      }
      atomicWrite(this.file('decisions.json'), [decision, ...this.decisions()].slice(0, MAX_DECISIONS));
    } catch {
      /* The log is diagnostic only; routing continues without it. */
    }
  }
  private file(name: string): string {
    return path.join(this.directory, name);
  }
}
