import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CliDefaults,
  CliEngine,
  CliModel,
  CliTargetState,
  CliUpdateRecord,
  CliUpdateState,
} from '@/common/platformTypes';
import { runCommand } from '../processTools';
import { userCliEnvironment } from '../workspace/cliHomes';

const ENGINES: CliEngine[] = ['claude', 'codex'];
const PACKAGES: Record<CliEngine, string> = { claude: '@anthropic-ai/claude-code', codex: '@openai/codex' };
/**
 * How often the CLIs are checked. A check is one registry lookup plus `--version` and a model read per CLI, and the
 * official updater only runs when a newer release exists, so checking hourly costs little and a new model reaches
 * Workbarn within the hour (a daily check once missed Claude Code 2.1.354 by 13 minutes and would have waited a day).
 */
export const CLI_CHECK_EVERY_MS = 60 * 60 * 1000;
/**
 * How often the timer looks whether a check is due. Shorter than the interval: a check finishes a little after its
 * tick, so an hourly timer would always find the next check a few seconds away and really run every two hours.
 */
export const CLI_TICK_MS = 5 * 60 * 1000;
const HISTORY_LIMIT = 20;
/** The stream-json handshake that makes Claude Code print its model list and exit; no prompt is sent. */
const CLAUDE_MODELS_REQUEST =
  JSON.stringify({ type: 'control_request', request_id: 'workbarn-models', request: { subtype: 'initialize' } }) + '\n';

type Trigger = CliUpdateRecord['trigger'];
type Deps = {
  run: typeof runCommand;
  fetch: typeof globalThis.fetch;
  now: () => Date;
  backendPort: () => number | undefined;
};

/** Environment variable that pins the executable of each CLI. */
export const CLI_PATH_ENV: Record<CliEngine, string> = { claude: 'CLAUDE_CLI_PATH', codex: 'WORKBARN_CODEX_CLI' };

/** Where each CLI's official installers put the executable, most common first. */
export function defaultCliLocations(engine: CliEngine, home = os.homedir()): string[] {
  const windows = process.platform === 'win32';
  const file = windows ? engine + '.exe' : engine;
  if (engine === 'claude') return [path.join(home, '.local', 'bin', file)];
  if (!windows) return [path.join(home, '.local', 'bin', file), '/usr/local/bin/codex', '/opt/homebrew/bin/codex'];
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const triple = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  // The npm shim (`codex.cmd`) cannot be started without a shell, so point at the executable the package ships.
  const npmPackage = path.join(roaming, 'npm', 'node_modules', '@openai', 'codex', 'node_modules', '@openai');
  return [
    path.join(local, 'Programs', 'OpenAI', 'Codex', 'bin', file),
    path.join(npmPackage, 'codex-win32-' + arch, 'vendor', triple, 'bin', file),
    path.join(npmPackage, 'codex-win32-' + arch, 'vendor', triple, 'codex', file),
  ];
}

/** First directly startable `claude` / `codex` on PATH (what `where` / `which` would print). */
function cliOnPath(engine: CliEngine): string | undefined {
  const file = process.platform === 'win32' ? engine + '.exe' : engine;
  const same = (left: string, right: string): boolean =>
    process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  // Workbarn puts its own `runtime` folder (a Codex wrapper that starts this very executable) first on PATH.
  const own = process.env.WORKBARN_PROJECT_ROOT
    ? path.resolve(process.env.WORKBARN_PROJECT_ROOT, 'runtime')
    : undefined;
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const folder = entry.trim().replace(/^"(.*)"$/, '$1');
    if (!folder || (own && same(path.resolve(folder), own))) continue;
    const candidate = path.join(folder, file);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* Not in this folder. */
    }
  }
  return undefined;
}

/**
 * The executable Workbarn itself launches. Order: the environment override (`CLAUDE_CLI_PATH` /
 * `WORKBARN_CODEX_CLI`), then PATH, then the default install locations. When nothing is installed the first
 * default location is returned, so callers can say where the CLI was expected.
 */
export function cliPath(engine: CliEngine): string {
  const override = process.env[CLI_PATH_ENV[engine]];
  if (override) return override;
  const defaults = defaultCliLocations(engine);
  return cliOnPath(engine) ?? defaults.find((candidate) => fs.existsSync(candidate)) ?? defaults[0];
}

/** A top-level `key = "value"` of a TOML file (settings under a [section] do not apply to the CLI's default). */
export function tomlValue(content: string, key: string): string | undefined {
  const top = content.split(/^\s*\[/m)[0];
  return new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']*)["']`, 'm').exec(top)?.[1];
}

/** What Claude Code and Codex use by default, from their own settings files (empty when a file is missing). */
export function cliDefaults(home = os.homedir()): CliDefaults {
  const read = (...parts: string[]): string => {
    try {
      return fs.readFileSync(path.join(...parts), 'utf8');
    } catch {
      return '';
    }
  };
  let claude: Record<string, unknown> = {};
  try {
    claude = JSON.parse(read(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json')) as Record<
      string,
      unknown
    >;
  } catch {
    /* Missing or unreadable settings: the agent's own defaults apply. */
  }
  const codex = read(process.env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
  return {
    claude: {
      model: typeof claude.model === 'string' ? claude.model : undefined,
      effort: typeof claude.effortLevel === 'string' ? claude.effortLevel : undefined,
    },
    codex: { model: tomlValue(codex, 'model'), effort: tomlValue(codex, 'model_reasoning_effort') },
  };
}

/** Extract the first semantic version from CLI output such as `codex-cli 0.162.1` or `2.1.301 (Claude Code)`. */
export function parseVersion(text: string): string | null {
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec(text)?.[1] ?? null;
}

/** Compare release versions; a pre-release sorts before its release. */
export function compareVersions(left: string, right: string): number {
  const [leftCore, leftPre] = left.split('-', 2);
  const [rightCore, rightPre] = right.split('-', 2);
  const a = leftCore.split('.').map(Number);
  const b = rightCore.split('.').map(Number);
  for (let index = 0; index < 3; index++)
    if ((a[index] || 0) !== (b[index] || 0)) return (a[index] || 0) - (b[index] || 0);
  if (leftPre === rightPre) return 0;
  if (!leftPre) return 1;
  if (!rightPre) return -1;
  return leftPre.localeCompare(rightPre, undefined, { numeric: true });
}

/** Visible models from `codex debug models`, in the CLI's own priority order. */
export function parseCodexModels(output: string): CliModel[] {
  const parsed = JSON.parse(output) as {
    models?: Array<{
      slug?: string;
      display_name?: string;
      visibility?: string;
      priority?: number;
      supported_reasoning_levels?: Array<{ effort?: string }>;
    }>;
  };
  return (parsed.models || [])
    .filter((row) => row.slug && row.visibility === 'list')
    .toSorted((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
    .map((row) => ({
      id: row.slug!,
      label: row.display_name || row.slug!,
      efforts: (row.supported_reasoning_levels || []).map((level) => level.effort).filter(Boolean) as string[],
    }));
}

/** Models from Claude Code's `initialize` answer (stream-json), in the CLI's own order. */
export function parseClaudeInitModels(output: string): CliModel[] {
  for (const line of output.split('\n')) {
    let event: { type?: string; response?: { response?: { models?: unknown } } };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    if (event.type !== 'control_response') continue;
    const rows = event.response?.response?.models;
    if (!Array.isArray(rows)) return [];
    return (rows as Array<{ value?: string; displayName?: string; supportedEffortLevels?: string[] }>)
      .filter((row) => typeof row.value === 'string' && row.value)
      .map((row) => ({
        id: row.value!,
        label: row.displayName || row.value!,
        efforts: Array.isArray(row.supportedEffortLevels) ? row.supportedEffortLevels : [],
      }));
  }
  return [];
}

/**
 * Models in `next` that `previous` did not offer, compared by name: a CLI alias such as `opus` keeps its id when it
 * moves to a newer model, only its name changes. `default` is left out (it always names another entry). Empty when
 * there was no earlier list, so the first check after installing is not reported as new models.
 */
export function addedModels(previous: CliModel[], next: CliModel[]): CliModel[] {
  const known = new Set(previous.filter((model) => model.id !== 'default').map((model) => model.label));
  if (!known.size) return [];
  const seen = new Set<string>();
  return next.filter((model) => {
    if (model.id === 'default' || known.has(model.label) || seen.has(model.label)) return false;
    seen.add(model.label);
    return true;
  });
}

/** Claude models as exposed by the WorkbarnCore runtime catalog for the builtin Claude agent. */
export function parseCatalogModels(agents: unknown, engine: CliEngine): CliModel[] {
  const rows = Array.isArray(agents) ? (agents as Array<Record<string, unknown>>) : [];
  const agent =
    rows.find((row) => row.backend === engine && row.agent_source === 'builtin') ||
    rows.find((row) => row.backend === engine);
  let raw = agent?.available_models;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  const list = Array.isArray(raw) ? raw : (raw as { available_models?: unknown } | undefined)?.available_models;
  if (!Array.isArray(list)) return [];
  return list
    .map(
      (row: {
        id?: string;
        model_id?: string;
        modelId?: string;
        label?: string;
        name?: string;
        reasoning_efforts?: string[];
      }) => {
        const id = row.id || row.model_id || row.modelId || '';
        return { id, label: row.label || row.name || id, efforts: row.reasoning_efforts || [] };
      }
    )
    .filter((row) => row.id);
}

function emptyTarget(engine: CliEngine): CliTargetState {
  return {
    engine,
    path: cliPath(engine),
    current: null,
    latest: null,
    models: [],
    status: 'unknown',
    error: null,
    checkedAt: null,
    history: [],
  };
}

function message(error: unknown): string {
  return ((error as Error)?.message || String(error)).slice(0, 500);
}

/**
 * Keeps the Claude Code and Codex CLIs that Workbarn launches level with the official releases.
 * Each CLI is checked against its npm `latest` tag, updated through its own official updater and
 * re-verified with the same executable; models are re-read after every check.
 */
export class CliUpdateService {
  readonly file: string;
  /** Called once per check for each CLI whose model list gained models (e.g. to show a notification). */
  onNewModels?: (engine: CliEngine, models: CliModel[]) => void;
  private running: Promise<CliUpdateState> | null = null;
  private readonly deps: Deps;
  constructor(stateRoot: string, deps: Partial<Deps> = {}) {
    fs.mkdirSync(stateRoot, { recursive: true });
    this.file = path.join(stateRoot, 'cli-updates.json');
    this.deps = {
      run: runCommand,
      fetch: (...args) => globalThis.fetch(...args),
      now: () => new Date(),
      backendPort: () => (globalThis as typeof globalThis & { __backendPort?: number }).__backendPort,
      ...deps,
    };
  }
  read(): CliUpdateState {
    let saved: Partial<CliUpdateState> = {};
    try {
      saved = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<CliUpdateState>;
    } catch {
      /* First run or unreadable file: start from defaults. */
    }
    const targets = Object.fromEntries(
      ENGINES.map((engine) => [engine, { ...emptyTarget(engine), ...saved.targets?.[engine], path: cliPath(engine) }])
    ) as Record<CliEngine, CliTargetState>;
    return {
      autoUpdate: saved.autoUpdate ?? true,
      running: Boolean(this.running),
      lastCheck: saved.lastCheck ?? null,
      nextCheck: saved.nextCheck ?? null,
      targets,
    };
  }
  private write(state: CliUpdateState): void {
    const temporary = this.file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ ...state, running: false }, null, 2));
    fs.renameSync(temporary, this.file);
  }
  setAutoUpdate(autoUpdate: boolean): CliUpdateState {
    if (typeof autoUpdate !== 'boolean') throw new Error('Invalid CLI update setting.');
    const state = this.read();
    state.autoUpdate = autoUpdate;
    this.write(state);
    return this.read();
  }
  /** Due when never checked or the check interval (`CLI_CHECK_EVERY_MS`) has elapsed. */
  due(): boolean {
    const { lastCheck, nextCheck } = this.read();
    if (!nextCheck || !lastCheck) return true;
    // A state saved by a release that checked daily holds a time up to a day away; the interval counts, not that.
    const next = Math.min(new Date(nextCheck).getTime(), new Date(lastCheck).getTime() + CLI_CHECK_EVERY_MS);
    return next <= this.deps.now().getTime();
  }
  /** Concurrent callers share one in-flight check so the same CLI is never updated twice at once. */
  check(trigger: Trigger): Promise<CliUpdateState> {
    this.running ||= this.perform(trigger).finally(() => {
      this.running = null;
    });
    return this.running;
  }
  private async perform(trigger: Trigger): Promise<CliUpdateState> {
    const state = this.read();
    const before = Object.fromEntries(ENGINES.map((engine) => [engine, state.targets[engine].models])) as Record<
      CliEngine,
      CliModel[]
    >;
    for (const engine of ENGINES) await this.checkTarget(state.targets[engine], trigger, state.autoUpdate);
    // Claude Code is asked directly, so a new model shows here right after an update. WorkbarnCore's catalog (the
    // fallback) only refreshes when that CLI next starts a session (there is no refresh route).
    const claudeModels = await this.claudeModels(state.targets.claude.path).catch((): CliModel[] => []);
    const catalogModels = claudeModels.length
      ? []
      : parseCatalogModels(
          await this.backend('GET', '/api/agents/management').catch((): undefined => undefined),
          'claude'
        );
    if (claudeModels.length || catalogModels.length)
      state.targets.claude.models = claudeModels.length ? claudeModels : catalogModels;
    const now = this.deps.now();
    const added: Array<[CliEngine, CliModel[]]> = [];
    for (const engine of ENGINES) {
      const models = addedModels(before[engine], state.targets[engine].models);
      if (!models.length) continue;
      state.targets[engine].newModels = models;
      state.targets[engine].newModelsAt = now.toISOString();
      added.push([engine, models]);
    }
    state.autoUpdate = this.read().autoUpdate;
    state.lastCheck = now.toISOString();
    state.nextCheck = new Date(now.getTime() + CLI_CHECK_EVERY_MS).toISOString();
    this.write(state);
    for (const [engine, models] of added) {
      try {
        this.onNewModels?.(engine, models);
      } catch {
        /* A failed notice must not fail the check. */
      }
    }
    return this.read();
  }
  /** Claude Code's model list, read with the same executable and folders the conversations use. */
  private async claudeModels(executable: string): Promise<CliModel[]> {
    if (!fs.existsSync(executable)) return [];
    const output = await this.deps.run(
      executable,
      ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
      path.dirname(executable),
      { timeout: 60000, input: CLAUDE_MODELS_REQUEST }
    );
    return parseClaudeInitModels(output);
  }
  /** Returns true when the executable was replaced by a newer version. */
  private async checkTarget(target: CliTargetState, trigger: Trigger, autoUpdate: boolean): Promise<boolean> {
    target.checkedAt = this.deps.now().toISOString();
    target.error = null;
    let updated = false;
    try {
      if (!fs.existsSync(target.path)) throw new Error('CLI executable was not found: ' + target.path);
      target.current = await this.version(target.path);
      target.latest = await this.latest(target.engine);
      const behind = Boolean(target.current && target.latest && compareVersions(target.current, target.latest) < 0);
      if (behind && autoUpdate) {
        const from = target.current;
        try {
          await this.deps.run(target.path, ['update'], path.dirname(target.path), {
            timeout: 10 * 60 * 1000,
            env: this.updateEnvironment(target),
          });
          target.current = await this.version(target.path);
          if (!target.current || (from && compareVersions(target.current, from) <= 0))
            throw new Error('The official updater finished but the version did not change.');
          updated = true;
          this.record(target, { at: target.checkedAt, trigger, from, to: target.current, ok: true });
        } catch (error) {
          this.record(target, {
            at: target.checkedAt,
            trigger,
            from,
            to: target.current,
            ok: false,
            error: message(error),
          });
          throw error;
        }
      }
      const stillBehind = Boolean(
        target.current && target.latest && compareVersions(target.current, target.latest) < 0
      );
      target.status = stillBehind ? 'available' : updated ? 'updated' : 'current';
    } catch (error) {
      target.status = 'failed';
      target.error = message(error);
    }
    if (target.engine === 'codex' && fs.existsSync(target.path)) {
      try {
        const models = parseCodexModels(
          await this.deps.run(target.path, ['debug', 'models'], path.dirname(target.path), { timeout: 60000 })
        );
        if (models.length) target.models = models;
      } catch (error) {
        target.error ||= 'Model list unavailable: ' + message(error);
      }
    }
    return updated;
  }
  private record(target: CliTargetState, entry: CliUpdateRecord): void {
    target.history = [entry, ...target.history].slice(0, HISTORY_LIMIT);
  }
  private async version(executable: string): Promise<string | null> {
    return parseVersion(await this.deps.run(executable, ['--version'], path.dirname(executable), { timeout: 30000 }));
  }
  private async latest(engine: CliEngine): Promise<string | null> {
    const response = await this.deps.fetch(`https://registry.npmjs.org/${PACKAGES[engine]}/latest`, {
      signal: AbortSignal.timeout(25000),
    });
    if (!response.ok) throw new Error('Official release lookup failed: HTTP ' + response.status);
    return parseVersion(String(((await response.json()) as { version?: string }).version || ''));
  }
  /** A standalone Codex install outside the default home needs CODEX_HOME so `codex update` can find it. */
  private updateEnvironment(target: CliTargetState): NodeJS.ProcessEnv {
    // Updating the CLI acts on the user's own install, so it runs with the user's own CLI folders, not Workbarn's.
    const env: NodeJS.ProcessEnv = userCliEnvironment(process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    if (target.engine !== 'codex') return env;
    const home =
      process.env.WORKBARN_CODEX_INSTALL_HOME ||
      path.join(path.dirname(path.dirname(path.dirname(target.path))), 'CodexHome');
    if (fs.existsSync(path.join(home, 'packages', 'standalone'))) env.CODEX_HOME = home;
    return env;
  }
  private async backend(method: 'GET' | 'POST', relative: string): Promise<unknown> {
    const port = this.deps.backendPort();
    if (!port) throw new Error('The conversation backend is not ready.');
    const response = await this.deps.fetch(`http://127.0.0.1:${port}${relative}`, {
      method,
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error('Backend request failed: HTTP ' + response.status);
    const value = (await response.json()) as { data?: unknown };
    return value && typeof value === 'object' && 'data' in value ? value.data : value;
  }
  /** Check shortly after startup when due, then keep looking every few minutes (sleep or a closed app catches up on the next tick). */
  start(): () => void {
    const tick = (trigger: Trigger): void => {
      if (this.due()) void this.check(trigger).catch((): undefined => undefined);
    };
    const timer = setInterval(() => tick('schedule'), CLI_TICK_MS);
    timer.unref();
    // Give the conversation backend a minute to start so the model catalog can be refreshed too.
    const first = setTimeout(() => tick('startup'), 60 * 1000);
    first.unref();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }
}
