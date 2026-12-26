import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { CliEngine, CliUsage, CliUsageState, CliUsageWindow, UsageEngine } from '@/common/platformTypes';
import { runCommand } from '../processTools';
import { cliPath } from './CliUpdateService';

/** Usage older than this is read again in the background. */
export const USAGE_REFRESH_MS = 5 * 60_000;
/** A login that keeps failing is asked less and less often, down to this. */
export const USAGE_MAX_WAIT_MS = 30 * 60_000;
/** A signed-out login is checked again this soon when someone looks: the check is quick, and they may have signed in. */
const SIGNED_OUT_MS = 60_000;
const TICK_MS = 60_000;
const FIRST_TICK_MS = 20_000;
/** Shown with the last known limits when a CLI answers without any. */
const NO_LIMITS = 'The CLI answered without any limits.';
/**
 * `/usage` is a local command: it reports the subscription limits without a model request, so it uses no tokens.
 * It runs every few minutes, so it must not start the user's MCP servers (mailboxes, WhatsApp, ...) or hooks.
 */
export const CLAUDE_USAGE_ARGS = [
  '-p',
  '/usage',
  '--output-format',
  'json',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--mcp-config',
  '{"mcpServers":{}}',
  '--settings',
  '{"disableAllHooks":true}',
];
// The first `/usage` in a fresh directory can take well over 10 s while Claude Code warms up.
const TIMEOUT_MS = 60_000;
/** Cache key of the Cursor CLI's login (the other keys are `claude`, `codex` and extra-account folders). */
const CURSOR_KEY = 'cursor';
/** Cache key of the Antigravity CLI's Google login, which the Gemini card shows. */
const GEMINI_KEY = 'gemini';

type RpcCall = { method: string; params?: Record<string, unknown> };
/** An extra login: its CLI, and the variable that points the CLI at its config folder. */
export type UsageAccount = { engine: CliEngine; envName: string; dir: string };
/** What was last read for one login. `failures` counts the failed reads since the last good one. */
type Login = { usage: CliUsage; at: number; failures: number };
type Deps = {
  run: typeof runCommand;
  rpc: (command: string, calls: RpcCall[], env?: NodeJS.ProcessEnv) => Promise<unknown[]>;
  now: () => Date;
  /** Gemini CLI's home: `GEMINI_CLI_HOME` or the user folder, as in the CLI itself; `.gemini` lives inside it. */
  geminiHome: () => string;
  /** The Antigravity CLI (`agy`), which serves Gemini, or null when it is not installed. */
  antigravityCli: () => string | null;
  /** Workbarn's launcher of the Cursor CLI, or null when Cursor is not set up here (then it has no card). */
  cursorLauncher: () => string | null;
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500);

function blank(engine: UsageEngine, checkedAt: string): CliUsage {
  return {
    engine,
    loggedIn: false,
    email: null,
    plan: null,
    method: null,
    organization: null,
    windows: [],
    credits: null,
    error: null,
    checkedAt,
  };
}

/**
 * Child environment without Electron's node mode, so the CLIs behave as in a terminal.
 * `extra` points a CLI at another account's config folder.
 */
export function cliEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  // The packaged app sets this for its own native modules; a node-based CLI (Cursor) that ships compiled modules
  // instead of prebuilds would refuse to start with it.
  delete env.PREBUILDS_ONLY;
  return env;
}

/** One key per config folder, however its path is written (the interface and the folder list may differ). */
export const accountKey = (dir: string): string => {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

/**
 * What to show after a read: the new answer, or, when it failed, the last known limits of the same account with
 * their own (older) time and the reason, so a hiccup never empties the page.
 */
export function mergeUsage(previous: CliUsage | undefined, next: CliUsage): CliUsage {
  if (!previous?.loggedIn || (next.email && next.email !== previous.email)) return next;
  if (next.error) return { ...previous, error: next.error };
  if (next.loggedIn && !next.windows.length && previous.windows.length) return { ...previous, error: NO_LIMITS };
  return next;
}

/** Account fields of `claude auth status --json`; the organization id is deliberately dropped. */
export function parseClaudeAccount(
  output: string
): Pick<CliUsage, 'loggedIn' | 'email' | 'plan' | 'method' | 'organization'> {
  const data = record(JSON.parse(output));
  return {
    loggedIn: data.loggedIn === true,
    email: text(data.email),
    plan: text(data.subscriptionType),
    method: text(data.authMethod),
    organization: text(data.orgName),
  };
}

/**
 * Parse the text of Claude Code's local `/usage` command, e.g.
 * `Current week (all models): 86% used · resets Oct 19, 5am (America/Los_Angeles)`.
 */
export function parseClaudeUsage(result: string): CliUsageWindow[] {
  const windows: CliUsageWindow[] = [];
  for (const line of result.split(/\r?\n/)) {
    // After "used" come optional parts split by "·": newer Claude Code adds "day 5 of 7" before "resets ...".
    const match = /^\s*(.+?):\s*(\d+(?:\.\d+)?)%\s+used\b(.*)$/i.exec(line);
    if (!match) continue;
    const resets = /(?:^|[·•-])\s*resets\s+(.+?)\s*$/i.exec(match[3])?.[1];
    const label = match[1].trim();
    const model = /^current week \((.+)\)$/i.exec(label)?.[1];
    const kind: CliUsageWindow['kind'] = /^current session$/i.test(label)
      ? 'session'
      : model && /^all models$/i.test(model)
        ? 'week'
        : model
          ? 'weekModel'
          : 'window';
    windows.push({
      kind,
      label,
      ...(kind === 'weekModel' ? { model } : {}),
      usedPercent: Number(match[2]),
      resetsAt: null,
      ...(resets ? { resetsText: resets.trim() } : {}),
    });
  }
  return windows;
}

/** Where Cursor shows its usage: its CLI reports the account and plan, never the limits. */
export const CURSOR_USAGE_SITE = 'cursor.com';

/** Account, plan and default model of the Cursor CLI's `about --format json`. */
export function parseCursorAbout(
  output: string
): Pick<CliUsage, 'loggedIn' | 'email' | 'plan' | 'model' | 'limitsOnWeb'> {
  // The launcher is a batch file: skip anything it prints before the JSON object.
  const start = output.indexOf('{');
  const about = record(JSON.parse(start >= 0 ? output.slice(start) : output));
  const email = text(about.userEmail);
  const loggedIn = Boolean(email && email.includes('@'));
  return {
    loggedIn,
    email: loggedIn ? email : null,
    plan: loggedIn ? text(about.subscriptionTier) : null,
    model: text(about.model),
    limitsOnWeb: CURSOR_USAGE_SITE,
  };
}

/** Account fields of Codex `account/read`; routing ids are deliberately dropped. */
export function parseCodexAccount(result: unknown): Pick<CliUsage, 'loggedIn' | 'email' | 'plan' | 'method'> {
  const account = record(record(result).account);
  return {
    loggedIn: Object.keys(account).length > 0,
    email: text(account.email),
    plan: text(account.planType),
    method: text(account.type),
  };
}

function codexWindow(value: unknown, prefix: string | null): CliUsageWindow | null {
  const row = record(value);
  if (typeof row.usedPercent !== 'number') return null;
  const minutes = typeof row.windowDurationMins === 'number' ? row.windowDurationMins : undefined;
  const kind: CliUsageWindow['kind'] = prefix
    ? 'window'
    : minutes === 300
      ? 'session'
      : minutes === 10080
        ? 'week'
        : 'window';
  return {
    kind,
    label: prefix ?? '',
    ...(minutes !== undefined ? { minutes } : {}),
    usedPercent: row.usedPercent,
    resetsAt: typeof row.resetsAt === 'number' ? new Date(row.resetsAt * 1000).toISOString() : null,
  };
}

/** Usage windows and credits of Codex `account/rateLimits/read`, including extra per-model limits. */
export function parseCodexRateLimits(result: unknown): Pick<CliUsage, 'windows' | 'credits'> {
  const data = record(result);
  const limits = Object.values(record(data.rateLimitsByLimitId));
  if (!limits.length && data.rateLimits) limits.push(data.rateLimits);
  const windows: CliUsageWindow[] = [];
  let credits: CliUsage['credits'] = null;
  for (const limit of limits) {
    const row = record(limit);
    const extra = row.limitId && row.limitId !== 'codex' ? text(row.limitName) || text(row.limitId) : null;
    for (const window of [row.primary, row.secondary]) {
      const parsed = codexWindow(window, extra);
      if (parsed) windows.push(parsed);
    }
    const credit = record(row.credits);
    if (!credits && credit.hasCredits === true)
      credits = { balance: String(credit.balance ?? ''), unlimited: credit.unlimited === true };
  }
  return { windows, credits };
}

/** The Antigravity CLI where its official installer puts it, or on PATH. */
export function antigravityPath(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  const windows = process.platform === 'win32';
  const file = windows ? 'agy.exe' : 'agy';
  const installed = windows
    ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin')
    : path.join(home, '.local', 'bin');
  const folders = [installed, ...(env.PATH || '').split(path.delimiter).filter(Boolean)];
  return folders.map((folder) => path.join(folder, file)).find((candidate) => fs.existsSync(candidate)) ?? null;
}

/** Account of `agy login --status`, e.g. `Signed in as me@gmail.com (Google OAuth).` */
export function parseAntigravityAccount(output: string): Pick<CliUsage, 'loggedIn' | 'email' | 'method'> {
  const match = /signed in as (\S+@\S+?)(?:\s+\(([^)]+)\))?\.?\s*$/im.exec(output);
  return { loggedIn: Boolean(match), email: match?.[1] ?? null, method: text(match?.[2]) };
}

/**
 * Limits of `agy usage --json`. Each model group has a 5-hour and a weekly bucket reporting what REMAINS. The Gemini
 * group fills the normal session and week rows; other groups (Claude) are labelled with their name.
 */
export function parseAntigravityUsage(output: string): CliUsageWindow[] {
  const groups = record(record(record(JSON.parse(output)).command).data).groups;
  const windows: CliUsageWindow[] = [];
  for (const group of (Array.isArray(groups) ? groups : []).map(record)) {
    const buckets = (Array.isArray(group.buckets) ? group.buckets : []).map(record);
    for (const bucket of buckets) {
      if (typeof bucket.remaining_fraction !== 'number') continue;
      const weekly = bucket.window === 'weekly';
      const gemini = String(bucket.id ?? '').startsWith('gemini-');
      windows.push({
        kind: gemini ? (weekly ? 'week' : 'session') : 'window',
        label: gemini ? '' : [text(group.name), weekly ? '7 d' : text(bucket.window)].filter(Boolean).join(' · '),
        minutes: weekly ? 10080 : 300,
        usedPercent: Math.round((1 - bucket.remaining_fraction) * 1000) / 10,
        resetsAt: text(bucket.reset_time),
      });
    }
  }
  // The shorter window first, as on the other cards.
  const order = (row: CliUsageWindow): number => (row.kind === 'window' ? 2 : 0) + (row.minutes === 300 ? 0 : 1);
  return windows.toSorted((a, b) => order(a) - order(b));
}

/** Gemini CLI's `security.auth.selectedType` values (its AuthType enum) shown as the sign-in method. */
const GEMINI_METHODS: Record<string, string> = {
  'oauth-personal': 'Google',
  'gemini-api-key': 'Gemini API key',
  'vertex-ai': 'Vertex AI',
  'cloud-shell': 'Cloud Shell',
  'compute-default-credentials': 'Google Cloud',
  gateway: 'Gateway',
};

/**
 * Gemini CLI account from its own non-secret files: the sign-in method in `settings.json`, the active Google account
 * in `google_accounts.json`, and whether `oauth_creds.json` exists. The credential file itself is never opened, and
 * limits are not read: the CLI only shows them inside an interactive session (`/stats`).
 */
export function readGeminiAccount(
  files: { settings: string | null; accounts: string | null; hasOauthCreds: boolean },
  env: NodeJS.ProcessEnv
): Pick<CliUsage, 'loggedIn' | 'email' | 'method' | 'limitsInteractiveOnly'> {
  const parse = (raw: string | null): Record<string, unknown> => {
    try {
      return raw ? record(JSON.parse(raw)) : {};
    } catch {
      return {};
    }
  };
  const selected = text(record(record(parse(files.settings).security).auth).selectedType);
  const email = text(parse(files.accounts).active);
  const loggedIn =
    selected === 'oauth-personal'
      ? Boolean(email) && files.hasOauthCreds
      : selected === 'gemini-api-key'
        ? Boolean(text(env.GEMINI_API_KEY))
        : selected === 'vertex-ai'
          ? Boolean(text(env.GOOGLE_API_KEY) || text(env.GOOGLE_CLOUD_PROJECT))
          : Boolean(selected);
  return {
    loggedIn,
    email: selected === 'oauth-personal' ? email : null,
    method: selected ? (GEMINI_METHODS[selected] ?? selected) : null,
    limitsInteractiveOnly: true,
  };
}

/** Run a short JSON-RPC conversation with `codex app-server` over stdio and return each call's result. */
export function codexAppServerRpc(command: string, calls: RpcCall[], env = cliEnv()): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, ['app-server'], {
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const results: unknown[] = [];
    let buffer = '';
    let done = false;
    const finish = (error?: Error): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      if (error) reject(error);
      else resolve(results);
    };
    const timer = setTimeout(() => finish(new Error('Codex app-server timed out.')), TIMEOUT_MS);
    const send = (body: Record<string, unknown>): void => {
      child.stdin.write(JSON.stringify(body) + '\n');
    };
    child.on('error', (error) => finish(error));
    child.on('close', () => finish(new Error('Codex app-server exited before answering.')));
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let reply: Record<string, unknown>;
        try {
          reply = record(JSON.parse(line));
        } catch {
          continue;
        }
        // Only answers carry a numeric id without a method; skip notifications and server requests.
        if (typeof reply.id !== 'number' || reply.method) continue;
        if (reply.error) return finish(new Error(text(record(reply.error).message) || 'Codex app-server error.'));
        if (reply.id === 0) {
          send({ method: 'initialized' });
          calls.forEach((call, position) => send({ id: position + 1, method: call.method, params: call.params ?? {} }));
          continue;
        }
        results[reply.id - 1] = reply.result;
        if (calls.every((_call, position) => position in results)) finish();
      }
    });
    send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'workbarn', version: '1' } } });
  });
}

/**
 * Reads who is logged in to each CLI and how much of its subscription limits are used.
 * Everything comes from the CLIs themselves; Workbarn never reads or stores their credentials.
 *
 * Asking takes seconds, so it happens in the background (`start`): readers get what was last read at once, also
 * after a restart (it is kept in `usage-cache.json`: account names and percentages). None of it uses tokens.
 */
export class UsageService {
  /** Keyed by engine for the CLIs' own logins and by config folder for extra accounts. */
  private readonly logins: Map<string, Login>;
  private readonly pending = new Map<string, Promise<CliUsage>>();
  private readonly file: string;
  private readonly deps: Deps;
  /** Working directory for the CLI calls so they never run inside a user project. */
  private readonly scratch: string;
  /** The extra logins there are now (set by `start`). */
  private accounts: () => UsageAccount[] = () => [];

  constructor(stateRoot: string, deps: Partial<Deps> = {}) {
    this.scratch = path.join(stateRoot, 'usage-scratch');
    this.file = path.join(stateRoot, 'usage-cache.json');
    this.logins = this.load();
    this.deps = {
      run: runCommand,
      rpc: codexAppServerRpc,
      now: () => new Date(),
      geminiHome: () => text(process.env.GEMINI_CLI_HOME) ?? os.homedir(),
      antigravityCli: () => antigravityPath(),
      cursorLauncher: () => {
        const launcher = path.join(stateRoot, '..', 'cli-home', 'cursor', 'workbarn-cursor-agent.cmd');
        return fs.existsSync(launcher) ? launcher : null;
      },
      ...deps,
    };
  }

  /**
   * What was last read, at once; anything old is read again in the background. Waits for the CLIs only when there
   * is nothing to show yet, or with `force` (the refresh button).
   */
  async read(force = false): Promise<CliUsageState> {
    const launcher = this.deps.cursorLauncher();
    const agy = this.deps.antigravityCli();
    const [claude, codex, gemini, cursor] = await Promise.all([
      this.get('claude', () => this.claude(), force),
      this.get('codex', () => this.codex(), force),
      agy ? this.get(GEMINI_KEY, () => this.antigravity(agy), force) : this.gemini(),
      launcher ? this.get(CURSOR_KEY, () => this.cursor(launcher), force) : undefined,
    ]);
    // The extra logins come from what the background refresh read: asking their CLIs here would hold the reader.
    const accounts = this.accounts().flatMap(({ engine, dir }) => {
      const known = this.logins.get(accountKey(dir));
      return known ? [{ engine, dir, usage: known.usage }] : [];
    });
    return { claude, codex, gemini, ...(cursor ? { cursor } : {}), ...(accounts.length ? { accounts } : {}) };
  }

  /** Workbarn's launcher of Cursor's CLI, or null when Cursor is not set up here. */
  cursorLauncher(): string | null {
    return this.deps.cursorLauncher();
  }

  /** Usage of one extra account: the same CLI calls, pointed at that account's config folder. */
  async readAccount(engine: CliEngine, envName: string, dir: string, force = false): Promise<CliUsage> {
    return this.get(accountKey(dir), this.accountReader({ engine, envName, dir }), force);
  }

  /** Drops what is known about an extra account (it was removed, or is about to sign in again). */
  forget(dir: string): void {
    if (this.logins.delete(accountKey(dir))) this.save();
  }

  /**
   * Keeps the usage of every login up to date in the background, one login after the other; returns the function
   * that stops it. `accounts` lists the extra accounts there are at that moment.
   */
  start(accounts: () => UsageAccount[]): () => void {
    this.accounts = accounts;
    let busy = false;
    const tick = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        await this.refreshDue(accounts());
      } catch (error) {
        console.warn('[Usage] Background refresh failed:', message(error));
      } finally {
        busy = false;
      }
    };
    const first = setTimeout(() => void tick(), FIRST_TICK_MS);
    const timer = setInterval(() => void tick(), TICK_MS);
    first.unref?.();
    timer.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }

  /** Reads every login whose usage is due, and forgets extra accounts that no longer exist. */
  async refreshDue(accounts: UsageAccount[]): Promise<void> {
    const launcher = this.deps.cursorLauncher();
    const agy = this.deps.antigravityCli();
    const readers = new Map<string, () => Promise<CliUsage>>([
      ['claude', () => this.claude()],
      ['codex', () => this.codex()],
      ...(agy ? [[GEMINI_KEY, () => this.antigravity(agy)] as [string, () => Promise<CliUsage>]] : []),
      ...(launcher ? [[CURSOR_KEY, () => this.cursor(launcher)] as [string, () => Promise<CliUsage>]] : []),
      ...accounts.map((account): [string, () => Promise<CliUsage>] => [
        accountKey(account.dir),
        this.accountReader(account),
      ]),
    ]);
    const gone = [...this.logins.keys()].filter((key) => !readers.has(key));
    for (const key of gone) this.logins.delete(key);
    if (gone.length) this.save();
    for (const [key, read] of readers) {
      // One at a time: each read starts a CLI.
      // eslint-disable-next-line no-await-in-loop
      if (this.due(this.logins.get(key))) await this.refresh(key, read);
    }
  }

  private accountReader({ engine, envName, dir }: UsageAccount): () => Promise<CliUsage> {
    const env = cliEnv({ [envName]: dir });
    return () => (engine === 'claude' ? this.claude(env) : this.codex(env));
  }

  private age(login: Login): number {
    const age = this.deps.now().getTime() - login.at;
    // The clock was set back: what is known is of unknown age.
    return age < 0 ? Number.POSITIVE_INFINITY : age;
  }

  private due(login: Login | undefined): boolean {
    return !login || this.age(login) >= Math.min(USAGE_MAX_WAIT_MS, USAGE_REFRESH_MS * 2 ** login.failures);
  }

  private get(key: string, read: () => Promise<CliUsage>, force: boolean): Promise<CliUsage> {
    const login = this.logins.get(key);
    if (force || !login) return this.refresh(key, read);
    const { usage } = login;
    if (!usage.loggedIn && !usage.error && this.age(login) >= SIGNED_OUT_MS) return this.refresh(key, read);
    if (this.due(login)) void this.refresh(key, read);
    return Promise.resolve(usage);
  }

  /** Reads one login now; readers that ask meanwhile share the same read. Never rejects: errors are in the usage. */
  private refresh(key: string, read: () => Promise<CliUsage>): Promise<CliUsage> {
    const running = this.pending.get(key);
    if (running) return running;
    const started = read()
      .then((next) => {
        const previous = this.logins.get(key);
        const usage = mergeUsage(previous?.usage, next);
        const failures = usage.error ? (previous?.failures ?? 0) + 1 : 0;
        this.logins.set(key, { usage, at: this.deps.now().getTime(), failures });
        this.save();
        return usage;
      })
      .finally(() => {
        this.pending.delete(key);
      });
    this.pending.set(key, started);
    return started;
  }

  private load(): Map<string, Login> {
    const logins = new Map<string, Login>();
    try {
      const saved = record(record(JSON.parse(fs.readFileSync(this.file, 'utf8'))).logins);
      for (const [key, value] of Object.entries(saved)) {
        const { usage, at, failures } = record(value);
        if (typeof at !== 'number' || !Array.isArray(record(usage).windows)) continue;
        logins.set(key, { usage: usage as CliUsage, at, failures: typeof failures === 'number' ? failures : 0 });
      }
    } catch {
      // Nothing saved yet, or not readable: everything is simply read again.
    }
    return logins;
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file + '.tmp', JSON.stringify({ logins: Object.fromEntries(this.logins) }));
      fs.renameSync(this.file + '.tmp', this.file);
    } catch (error) {
      console.warn('[Usage] Could not save the last usage:', message(error));
    }
  }

  private async claude(env = cliEnv()): Promise<CliUsage> {
    const usage = blank('claude', this.deps.now().toISOString());
    const command = cliPath('claude');
    try {
      fs.mkdirSync(this.scratch, { recursive: true });
      // Signed out, `auth status` still prints its JSON (`loggedIn: false`) but exits 1.
      const status = await this.deps.run(command, ['auth', 'status', '--json'], this.scratch, {
        timeout: TIMEOUT_MS,
        env,
        okExitCodes: [1],
      });
      Object.assign(usage, parseClaudeAccount(status));
      if (!usage.loggedIn) return usage;
      const output = await this.deps.run(command, CLAUDE_USAGE_ARGS, this.scratch, { timeout: TIMEOUT_MS, env });
      usage.windows = parseClaudeUsage(String(record(JSON.parse(output)).result ?? ''));
    } catch (error) {
      usage.error = message(error);
    }
    return usage;
  }

  /** Two local commands of the Antigravity CLI: neither starts a conversation nor uses any quota. */
  private async antigravity(command: string): Promise<CliUsage> {
    const usage = blank('gemini', this.deps.now().toISOString());
    try {
      fs.mkdirSync(this.scratch, { recursive: true });
      const options = { timeout: TIMEOUT_MS, env: cliEnv() };
      // Signed out, `login --status` exits 1.
      const status = await this.deps.run(command, ['login', '--status'], this.scratch, {
        ...options,
        okExitCodes: [1],
      });
      Object.assign(usage, parseAntigravityAccount(status));
      if (!usage.loggedIn) return usage;
      usage.windows = parseAntigravityUsage(await this.deps.run(command, ['usage', '--json'], this.scratch, options));
    } catch (error) {
      usage.error = message(error);
    }
    return usage;
  }

  /** Gemini CLI, used when Antigravity is not installed. Local files only: no process and no request. */
  private gemini(): CliUsage {
    const usage = blank('gemini', this.deps.now().toISOString());
    try {
      const dir = path.join(this.deps.geminiHome(), '.gemini');
      const read = (name: string): string | null => {
        const file = path.join(dir, name);
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      };
      Object.assign(
        usage,
        readGeminiAccount(
          {
            settings: read('settings.json'),
            accounts: read('google_accounts.json'),
            hasOauthCreds: fs.existsSync(path.join(dir, 'oauth_creds.json')),
          },
          process.env
        )
      );
    } catch (error) {
      usage.error = message(error);
    }
    return usage;
  }

  /** One short CLI call (`about`): account, plan and default model. Cursor's CLI has no usage command. */
  private async cursor(launcher: string): Promise<CliUsage> {
    const usage = blank('cursor', this.deps.now().toISOString());
    try {
      fs.mkdirSync(this.scratch, { recursive: true });
      // A batch file cannot be started directly: it runs through the command interpreter.
      const output = await this.deps.run(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/c', launcher, 'about', '--format', 'json'],
        this.scratch,
        { timeout: TIMEOUT_MS, env: cliEnv({ CURSOR_CONFIG_DIR: path.dirname(launcher) }) }
      );
      Object.assign(usage, parseCursorAbout(output));
    } catch (error) {
      usage.error = message(error);
    }
    return usage;
  }

  private async codex(env = cliEnv()): Promise<CliUsage> {
    const usage = blank('codex', this.deps.now().toISOString());
    try {
      const [account, limits] = await this.deps.rpc(
        cliPath('codex'),
        [{ method: 'account/read' }, { method: 'account/rateLimits/read' }],
        env
      );
      Object.assign(usage, parseCodexAccount(account));
      if (usage.loggedIn) Object.assign(usage, parseCodexRateLimits(limits));
    } catch (error) {
      usage.error = message(error);
    }
    return usage;
  }
}
