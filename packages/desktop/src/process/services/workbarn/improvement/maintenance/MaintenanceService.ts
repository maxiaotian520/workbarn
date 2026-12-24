import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AddedModel,
  CliEngine,
  CliUpdateState,
  MaintenanceFinding,
  MaintenanceReport,
  MaintenanceStatus,
  MaintenanceStep,
  MaintenanceStepId,
  ResolvedFinding,
  UpdateSettings,
} from '@/common/platformTypes';
import { atomicWrite, readJson } from '../../memory/io';
import type { runCommand } from '../../processTools';
import { nextWeeklyRun } from '../../updatePolicy';
import {
  cliVerdict,
  findingFiles,
  fixesToCheck,
  parseVerdicts,
  readTaskLedger,
  recheckPrompt,
  recheckRoute,
  verdictSchema,
  type Verdict,
} from './recheck';
import {
  bugPrompt,
  collectLogErrors,
  diffModels,
  findingId,
  mergeModels,
  findingsSchema,
  parseAgentModels,
  parseTscErrors,
  parseVitestFailures,
  permanentRules,
  readBounded,
  rulesPrompt,
  sanitizeFindings,
  skillFolders,
  type AgentModels,
  type RulesSources,
} from './steps';

/** Saved between runs: next scheduled run, last report, and the model lists the next run compares with. */
type MaintenanceState = { nextRun?: string; lastReport?: string; models?: AgentModels };

/** Read-only structured CLI review (`structuredCli` in production). */
export type Reviewer = (prompt: string, schema: unknown, workspace: string, output: string) => Promise<unknown>;

export type MaintenanceDeps = {
  /** Platform root (Explanation.md lives here). */
  root: string;
  /** `data/improvement`; reports go to its `maintenance` folder. */
  directory: string;
  /** The active source workspace; tsc and the tests run there. */
  source: () => string;
  /** `data/desktop` (dated logs under `logs/`). */
  desktopData: string;
  /** Platform notes (`data/knowledge/projects/platform/notes.md`). */
  notes: string;
  cli: { read: () => CliUpdateState; check: (trigger: 'schedule' | 'manual') => Promise<CliUpdateState> };
  backend: (method: 'GET' | 'POST', relative: string) => Promise<unknown>;
  run: typeof runCommand;
  review: Reviewer;
  settings: () => UpdateSettings;
  now: () => Date;
  home: string;
  /**
   * The config folder an agent really uses (Workbarn's own, `data/cli-home/<engine>`). The user's `~/.claude` and
   * `~/.codex` can be empty, e.g. after moving to another computer. Default: the user's folder.
   */
  cliHome?: (engine: CliEngine) => string;
  bun: string;
  /** Model-allocation audit: turns the week's daily reports into `routing` findings (step runs only when given). */
  routing?: { weekly: (scratch: string) => Promise<{ findings: MaintenanceFinding[]; notes: string[] }> };
  /** Monthly skill review: its last run is noted next to the weekly rules review. */
  skillReview?: { weekly: () => { findings: MaintenanceFinding[]; notes: string[] } };
  /** Removes old leftovers of projects and conversations (step runs only when given); `folder` takes its report. */
  cleanup?: { weekly: (folder: string) => Promise<{ notes: string[]; error?: string }> };
};

const STEPS: MaintenanceStepId[] = ['models', 'rules', 'routing', 'cleanup', 'bugs'];
/** Scheduled runs wait for the app and its backend to settle after a start. */
const STARTUP_GRACE = 5 * 60_000;

const message = (error: unknown): string => ((error as Error)?.message || String(error)).slice(0, 1000);
const dateName = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/** Weekly maintenance: refresh model lists, review rules and skills, scan for bugs. Never applies a fix. */
export class MaintenanceService {
  readonly folder: string;
  private running: Promise<MaintenanceReport> | null = null;
  private rechecking: Promise<void> | null = null;
  private readonly started: number;
  constructor(private readonly deps: MaintenanceDeps) {
    this.folder = path.join(deps.directory, 'maintenance');
    this.started = deps.now().getTime();
  }
  private stateFile(): string {
    return path.join(this.folder, 'state.json');
  }
  private readState(): MaintenanceState {
    try {
      return readJson<MaintenanceState>(this.stateFile(), {});
    } catch {
      return {};
    }
  }
  private writeState(change: MaintenanceState): void {
    fs.mkdirSync(this.folder, { recursive: true });
    atomicWrite(this.stateFile(), { ...this.readState(), ...change });
  }
  private reportFile(name: string): string {
    if (!/^[0-9-]+$/.test(name)) throw new Error('Invalid maintenance report.');
    return path.join(this.folder, name + '.json');
  }
  private save(report: MaintenanceReport): void {
    fs.mkdirSync(this.folder, { recursive: true });
    atomicWrite(this.reportFile(report.id), report);
  }
  last(): MaintenanceReport | null {
    const name = this.readState().lastReport;
    if (!name) return null;
    try {
      const report = readJson<MaintenanceReport | null>(this.reportFile(name), null);
      if (report?.status === 'running' && !this.running) {
        // The app closed during the run: keep what was recorded.
        const interrupted: MaintenanceReport = {
          ...report,
          status: 'interrupted',
          steps: report.steps.map((step) =>
            step.status === 'running' || step.status === 'pending'
              ? { ...step, status: 'failed', error: step.error ?? 'Interrupted.' }
              : step
          ),
        };
        this.save(interrupted);
        return interrupted;
      }
      return report;
    } catch {
      return null;
    }
  }
  status(): MaintenanceStatus {
    return {
      running: Boolean(this.running),
      rechecking: Boolean(this.rechecking),
      last: this.last(),
      nextRun: this.readState().nextRun ?? null,
    };
  }
  /** Starts a run in the background (one at a time) and returns at once; the UI polls `status`. */
  start(trigger: MaintenanceReport['trigger']): MaintenanceStatus {
    if (!this.running) {
      const now = this.deps.now();
      if (trigger === 'schedule') this.writeState({ nextRun: nextWeeklyRun(now, this.deps.settings()) });
      const report = this.create(trigger, now);
      this.running = this.perform(report).finally(() => {
        this.running = null;
      });
    }
    return this.status();
  }
  /** Called by the weekly catch-up timer: the same schedule as the upstream check. */
  tick(): void {
    this.followFixes();
    const settings = this.deps.settings();
    const now = this.deps.now();
    if (!settings.enabled || this.running || now.getTime() - this.started < STARTUP_GRACE) return;
    const next = this.readState().nextRun;
    if (!next) {
      // First use: wait for the next scheduled slot rather than running heavy checks right away.
      this.writeState({ nextRun: nextWeeklyRun(now, settings) });
      return;
    }
    if (new Date(next).getTime() <= now.getTime()) this.start('schedule');
  }
  /** Resolves when the current run (if any) finishes; used by tests and shutdown. */
  async idle(): Promise<void> {
    await this.running?.catch((): undefined => undefined);
    await this.rechecking;
  }
  /** Remembers the conversation started from a finding with 「开对话修复」, so it is re-checked when that task is done. */
  link(findingId: string, conversationId: string): MaintenanceStatus {
    const report = this.last();
    const finding = report?.findings.find((row) => row.id === findingId);
    if (report && finding && /^[\w-]{1,80}$/.test(conversationId)) {
      finding.fix = { conversationId, linkedAt: this.deps.now().toISOString() };
      this.save(report);
    }
    return this.status();
  }
  /** Re-checks the open findings (all, or `ids`) in the background; fixed ones leave the list (「刷新」). */
  recheck(via: ResolvedFinding['via'], ids?: string[]): MaintenanceStatus {
    if (!this.running && !this.rechecking)
      this.rechecking = this.performRecheck(via, ids)
        .catch((error: unknown): void => console.warn('[maintenance] re-check failed:', message(error)))
        .finally(() => {
          this.rechecking = null;
        });
    return this.status();
  }
  /** Minute timer: a fix conversation whose task is done (task loop ledger) gets its finding re-checked. */
  followFixes(): void {
    if (this.running || this.rechecking) return;
    const report = this.last();
    if (!report || report.status === 'running') return;
    const ids = fixesToCheck(
      report.findings,
      readTaskLedger(path.join(this.deps.root, 'data', 'platform', 'tasks.json'))
    );
    if (ids.length) this.recheck('fix', ids);
  }
  private async performRecheck(via: ResolvedFinding['via'], ids?: string[]): Promise<void> {
    const report = this.last();
    const open = report?.findings.filter((row) => !ids || ids.includes(row.id)) ?? [];
    if (!report || !open.length) return;
    const verdicts: Verdict[] = [];
    const routed = (route: ReturnType<typeof recheckRoute>): MaintenanceFinding[] =>
      open.filter((row) => recheckRoute(row) === route);
    const failAll = (rows: MaintenanceFinding[], error: unknown): void => {
      verdicts.push(
        ...rows.map((row) => ({ id: row.id, resolved: false, reason: 'Re-check failed: ' + message(error) }))
      );
    };
    const cliState = this.deps.cli.read();
    verdicts.push(...routed('cli').map((row) => cliVerdict(row, cliState)));
    const source = this.deps.source();
    const tscRows = routed('tsc');
    if (tscRows.length)
      try {
        const output = await this.deps.run(this.deps.bun, ['x', 'tsc', '--noEmit'], source, {
          timeout: 20 * 60_000,
          okExitCodes: [1, 2],
          env: this.runEnv(),
        });
        const { count } = parseTscErrors(output);
        verdicts.push(
          ...tscRows.map((row) => ({ id: row.id, resolved: count === 0, reason: `tsc: ${count} errors now.` }))
        );
      } catch (error) {
        failAll(tscRows, error);
      }
    const testRows = routed('tests');
    if (testRows.length)
      try {
        const files = [...new Set(testRows.flatMap((row) => row.files ?? []))];
        const output = await this.deps.run(
          this.deps.bun,
          ['run', 'test', '--maxWorkers', '2', '--testTimeout', '90000', ...files],
          source,
          { timeout: 30 * 60_000, okExitCodes: [1], env: this.runEnv() }
        );
        const tests = parseVitestFailures(output);
        for (const row of testRows) {
          const failing = (row.files ?? []).filter((file) => tests.files.includes(file));
          verdicts.push({
            id: row.id,
            resolved: Boolean(tests.summary) && failing.length === 0,
            reason: tests.summary
              ? failing.length
                ? `Still failing: ${failing.join(', ')}`
                : `Test Files ${tests.summary}`
              : 'The tests gave no summary.',
          });
        }
      } catch (error) {
        failAll(testRows, error);
      }
    const reviewRows = routed('review');
    if (reviewRows.length)
      try {
        const home = this.deps.home;
        const sources = await this.ruleSources();
        const files = findingFiles(
          reviewRows,
          home,
          source,
          [
            path.join(this.cliHome('claude'), 'CLAUDE.md'),
            path.join(this.cliHome('codex'), 'AGENTS.md'),
            this.deps.notes,
            path.join(this.deps.root, 'Explanation.md'),
          ],
          this.deps.root
        );
        let changes = '';
        if (reviewRows.some((row) => row.kind === 'bug'))
          changes = await this.deps
            .run(
              'git',
              ['log', `--since=${report.startedAt}`, '--stat', '--format=%h %ad %s', '--date=short'],
              source,
              {
                timeout: 60_000,
              }
            )
            .then((text) => text.slice(0, 20_000))
            .catch((): string => '');
        const logs = reviewRows.some((row) => row.kind === 'bug') ? this.logsSinceCurrentVersion(report) : undefined;
        const raw = await this.deps.review(
          recheckPrompt(reviewRows, sources, files, changes, logs),
          verdictSchema(),
          this.deps.root,
          this.scratch(report, `recheck-${Date.now()}.json`)
        );
        verdicts.push(
          ...parseVerdicts(
            raw,
            reviewRows.map((row) => row.id)
          )
        );
      } catch (error) {
        failAll(reviewRows, error);
      }
    // Apply to the report as it is now (a link may have been added meanwhile); a newer run replaces it.
    const fresh = this.last();
    if (!fresh || fresh.id !== report.id) return;
    const at = this.deps.now().toISOString();
    const byId = new Map(verdicts.map((verdict) => [verdict.id, verdict]));
    const still: MaintenanceFinding[] = [];
    const resolved: ResolvedFinding[] = fresh.resolved ?? [];
    for (const row of fresh.findings) {
      const verdict = byId.get(row.id);
      if (!verdict) {
        still.push(row);
        continue;
      }
      const fix = row.fix ? { ...row.fix, checkedAt: at } : undefined;
      if (verdict.resolved)
        resolved.push({ ...row, fix, check: undefined, resolvedAt: at, reason: verdict.reason, via });
      else still.push({ ...row, fix, check: { at, reason: verdict.reason } });
    }
    fresh.findings = still;
    fresh.resolved = resolved;
    this.save(fresh);
  }
  /**
   * Errors logged since the version now running started (or since the report, if that is later): a bug the report
   * found in the logs is fixed when its error stopped appearing there. A source-only review cannot tell that.
   */
  private logsSinceCurrentVersion(report: MaintenanceReport): { since: string; lines: string[] } {
    let activated = 0;
    try {
      const release = readJson<{ activatedAt?: string }>(path.join(this.deps.root, 'current-release.json'), {});
      activated = Date.parse(release.activatedAt ?? '') || 0;
    } catch {
      /* No release record: count from the report. */
    }
    const since = new Date(Math.max(activated, Date.parse(report.startedAt) || 0));
    const now = this.deps.now();
    const days = Math.min(7, Math.max(1, Math.ceil((now.getTime() - since.getTime()) / 86_400_000) + 1));
    return {
      since: since.toISOString(),
      lines: collectLogErrors(path.join(this.deps.desktopData, 'logs'), now, days, 200, since),
    };
  }
  private cliHome(engine: CliEngine): string {
    return this.deps.cliHome?.(engine) ?? path.join(this.deps.home, '.' + engine);
  }
  private runEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true', NO_COLOR: '1', FORCE_COLOR: '0' };
    delete env.ELECTRON_RUN_AS_NODE;
    return env;
  }
  /** The standing rules and the installed skills, as the rules review and its re-check read them. */
  private async ruleSources(): Promise<RulesSources> {
    const skills: string[] = [];
    try {
      const listed = await this.deps.backend('GET', '/api/skills');
      for (const row of Array.isArray(listed) ? (listed as Array<Record<string, unknown>>) : [])
        skills.push(
          `- ${String(row.name)} [${String(row.source ?? '')}] ${String(row.description ?? '').slice(0, 160)} (${String(row.location ?? '')})`
        );
    } catch (error) {
      skills.push('(WorkbarnCore skill list unavailable: ' + message(error) + ')');
    }
    for (const [label, folder] of [
      ['Claude Code', path.join(this.cliHome('claude'), 'skills')],
      ['Codex', path.join(this.cliHome('codex'), 'skills')],
    ] as const)
      skills.push(`${label} skill folders (${folder}): ` + (skillFolders(folder).join(', ') || '(none)'));
    return {
      claude: readBounded(path.join(this.cliHome('claude'), 'CLAUDE.md')),
      codex: readBounded(path.join(this.cliHome('codex'), 'AGENTS.md')),
      permanent:
        permanentRules(readBounded(path.join(this.deps.root, 'Explanation.md'), 2_000_000)) ||
        '(no permanent rules section)',
      notes: readBounded(this.deps.notes),
      skills: skills.join('\n'),
    };
  }
  private create(trigger: MaintenanceReport['trigger'], now: Date): MaintenanceReport {
    let id = dateName(now);
    if (fs.existsSync(this.reportFile(id)))
      id +=
        '-' +
        String(now.getHours()).padStart(2, '0') +
        String(now.getMinutes()).padStart(2, '0') +
        String(now.getSeconds()).padStart(2, '0');
    const report: MaintenanceReport = {
      id,
      trigger,
      status: 'running',
      startedAt: now.toISOString(),
      steps: STEPS.filter(
        (step) => (step !== 'routing' || this.deps.routing) && (step !== 'cleanup' || this.deps.cleanup)
      ).map((step) => ({ id: step, status: 'pending' })),
      findings: [],
      modelsAdded: [],
    };
    this.save(report);
    this.writeState({ lastReport: id });
    return report;
  }
  private async perform(report: MaintenanceReport): Promise<MaintenanceReport> {
    const work: Record<MaintenanceStepId, (step: MaintenanceStep) => Promise<void>> = {
      models: (step) => this.models(report, step),
      rules: (step) => this.rules(report, step),
      routing: (step) => this.routing(report, step),
      cleanup: (step) => this.cleanup(report, step),
      bugs: (step) => this.bugs(report, step),
    };
    // Sequential on purpose: the machine is low on memory.
    for (const step of report.steps) {
      step.status = 'running';
      step.startedAt = this.deps.now().toISOString();
      this.save(report);
      try {
        await work[step.id](step);
        step.status = step.error ? 'failed' : 'done';
      } catch (error) {
        step.status = 'failed';
        step.error = message(error);
      }
      step.finishedAt = this.deps.now().toISOString();
      this.save(report);
    }
    report.status = report.steps.every((step) => step.status === 'failed') ? 'failed' : 'done';
    report.finishedAt = this.deps.now().toISOString();
    this.save(report);
    return report;
  }
  private scratch(report: MaintenanceReport, name: string): string {
    const directory = path.join(this.folder, report.id);
    fs.mkdirSync(directory, { recursive: true });
    return path.join(directory, name);
  }
  private async agentModels(): Promise<AgentModels> {
    const models = parseAgentModels(await this.deps.backend('GET', '/api/agents/management'));
    const codex = this.deps.cli.read().targets.codex.models.map((row) => row.id);
    if (codex.length) models['Codex CLI'] = codex;
    return models;
  }
  /**
   * Step 1: update the CLIs and report the models that appeared since the last run. WorkbarnCore has no catalog refresh
   * route: it updates an agent's model list itself whenever that CLI starts a session, so new models show up during
   * the week and are found by comparing with the list the previous run kept.
   */
  private async models(report: MaintenanceReport, step: MaintenanceStep): Promise<void> {
    const errors: string[] = [];
    const before = this.readState().models ?? null;
    const cli = await this.deps.cli
      .check(report.trigger === 'manual' ? 'manual' : 'schedule')
      .catch((error: unknown): null => {
        errors.push('CLI check: ' + message(error));
        return null;
      });
    const after = await this.agentModels().catch((error: unknown): null => {
      errors.push('Model list: ' + message(error));
      return null;
    });
    // The first run only records the list it compares with next time.
    const added: AddedModel[] = before && after ? diffModels(before, after) : [];
    report.modelsAdded = added;
    if (after) this.writeState({ models: mergeModels(before ?? {}, after) });
    const targets = cli ? Object.values(cli.targets) : [];
    for (const target of targets) {
      if (target.status === 'failed' || target.status === 'available') {
        const title = `${target.engine} CLI ${target.status === 'failed' ? 'check failed' : 'update available'}`;
        const detail = target.error || `Installed ${target.current ?? '?'}, latest ${target.latest ?? '?'}.`;
        report.findings.push({
          id: findingId('models', title, detail),
          kind: 'models',
          severity: target.status === 'failed' ? 'medium' : 'low',
          title,
          detail,
        });
      }
    }
    step.notes = [
      `agents: ${Object.keys(after ?? {}).length}`,
      `models added: ${added.length}`,
      ...targets.map((target) => `${target.engine}: ${target.current ?? '?'} (${target.status})`),
    ];
    if (errors.length) step.error = errors.join('; ');
  }
  /** Step 2: one read-only review of the standing rules and the installed skills. */
  private async rules(report: MaintenanceReport, step: MaintenanceStep): Promise<void> {
    // Before the review: it stays in the report when the review itself fails.
    const monthly = this.deps.skillReview?.weekly();
    if (monthly) {
      report.findings.push(...monthly.findings);
      step.notes = monthly.notes;
    }
    const raw = await this.deps.review(
      rulesPrompt(await this.ruleSources()),
      findingsSchema(['rules', 'skills']),
      this.deps.root,
      this.scratch(report, 'rules.json')
    );
    const findings = sanitizeFindings(raw, ['rules', 'skills']);
    report.findings.push(...findings);
    step.notes = [`findings: ${findings.length}`, ...(monthly?.notes ?? [])];
  }
  /** Model-allocation audit: the week's daily reports (and the monthly re-test) become `routing` findings. */
  private async routing(report: MaintenanceReport, step: MaintenanceStep): Promise<void> {
    if (!this.deps.routing) return;
    const result = await this.deps.routing.weekly(path.dirname(this.scratch(report, 'routing.json')));
    report.findings.push(...result.findings);
    step.notes = result.notes;
  }
  /** Project clean-up: leftovers older than a month go to the trash folder, listed in `cleanup.md`. */
  private async cleanup(report: MaintenanceReport, step: MaintenanceStep): Promise<void> {
    if (!this.deps.cleanup) return;
    const result = await this.deps.cleanup.weekly(path.dirname(this.scratch(report, 'cleanup.md')));
    step.notes = result.notes;
    if (result.error) step.error = result.error;
  }
  /** Step 3: typecheck, tests and a read-only review of last week's errors and changes. */
  private async bugs(report: MaintenanceReport, step: MaintenanceStep): Promise<void> {
    const source = this.deps.source();
    const notes: string[] = [];
    const errors: string[] = [];
    const env = this.runEnv();
    const push = (finding: Omit<MaintenanceFinding, 'id'>): void => {
      report.findings.push({ ...finding, id: findingId(finding.kind, finding.title, finding.detail) });
    };
    try {
      const output = await this.deps.run(this.deps.bun, ['x', 'tsc', '--noEmit'], source, {
        timeout: 20 * 60_000,
        okExitCodes: [1, 2],
        env,
      });
      const tsc = parseTscErrors(output);
      notes.push(`tsc: ${tsc.count} errors`);
      if (tsc.count)
        push({
          kind: 'bug',
          severity: 'high',
          title: `TypeScript: ${tsc.count} errors`,
          detail: tsc.lines.join('\n'),
          files: tsc.files,
        });
    } catch (error) {
      errors.push('tsc: ' + message(error));
    }
    this.save(report);
    try {
      const output = await this.deps.run(
        this.deps.bun,
        ['run', 'test', '--maxWorkers', '2', '--testTimeout', '90000'],
        source,
        {
          timeout: 60 * 60_000,
          okExitCodes: [1],
          env,
        }
      );
      const tests = parseVitestFailures(output);
      notes.push(`tests: ${tests.summary ?? 'no summary'}`);
      if (tests.files.length || tests.tests.length)
        push({
          kind: 'bug',
          severity: 'high',
          title: `Tests: ${tests.files.length} failing file(s)`,
          detail: [tests.summary ? 'Test Files ' + tests.summary : '', ...tests.tests].filter(Boolean).join('\n'),
          files: tests.files,
        });
    } catch (error) {
      errors.push('tests: ' + message(error));
    }
    this.save(report);
    const logs = collectLogErrors(path.join(this.deps.desktopData, 'logs'), this.deps.now());
    notes.push(`log messages: ${logs.length}`);
    let changes = '';
    try {
      const since = await this.deps.run(
        'git',
        ['log', '--since=7.days.ago', '--stat', '--format=%h %ad %s', '--date=short'],
        source,
        { timeout: 60_000 }
      );
      const status = await this.deps.run('git', ['status', '--short'], source, { timeout: 60_000 });
      changes = (since.slice(0, 20_000) + '\nUncommitted:\n' + status.split('\n').slice(0, 300).join('\n')).trim();
    } catch (error) {
      errors.push('git: ' + message(error));
    }
    if (logs.length || changes) {
      try {
        const raw = await this.deps.review(
          bugPrompt({ logs, changes, workspace: source }),
          findingsSchema(['bug']),
          source,
          this.scratch(report, 'bugs.json')
        );
        const findings = sanitizeFindings(raw, ['bug']);
        report.findings.push(...findings);
        notes.push(`review findings: ${findings.length}`);
      } catch (error) {
        errors.push('review: ' + message(error));
      }
    }
    step.notes = notes;
    if (errors.length) step.error = errors.join('; ');
  }
}

/** A request to the local WorkbarnCore backend; returns its `data` field. */
export async function backendRequest(method: 'GET' | 'POST', relative: string): Promise<unknown> {
  const port = (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort;
  if (!port) throw new Error('The conversation backend is not ready.');
  const response = await fetch(`http://127.0.0.1:${port}${relative}`, { method, signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error('Backend request failed: HTTP ' + response.status);
  const value = (await response.json()) as { data?: unknown };
  return value && typeof value === 'object' && 'data' in value ? value.data : value;
}

/** Where bun lives for this user (the packaged app's PATH may not include it). */
export function bunPath(home = os.homedir()): string {
  const candidate = path.join(home, '.bun', 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun');
  return process.env.WORKBARN_BUN || (fs.existsSync(candidate) ? candidate : 'bun');
}
