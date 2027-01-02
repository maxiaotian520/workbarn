import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI_ACCOUNT_ENV, DEFAULT_CODEX_EFFORT, DEFAULT_CODEX_MODEL, type CliEngine } from '@/common/platformTypes';

/**
 * Workbarn's own Claude Code / Codex folders. With them, the conversations, history and the CLIs' own memories
 * that Workbarn produces stay inside Workbarn: the terminal CLIs, the Claude and Codex desktop apps and Codex
 * remote control (which all use `~/.claude` / `~/.codex`) never see them.
 *
 * The user's settings (global rules, settings, skills, plugins) are copied one way from the user's own folders on
 * every start, so Workbarn keeps following them. Logins are never copied: the user signs in once in each folder,
 * and until then Workbarn keeps using the user's own folders, so nothing stops working half-way.
 */

const ENGINES: CliEngine[] = ['claude', 'codex'];
/** The file a CLI writes when it is signed in. */
const LOGIN_FILE: Record<CliEngine, string> = { claude: '.credentials.json', codex: 'auth.json' };
const USER_FOLDER: Record<CliEngine, string> = { claude: '.claude', codex: '.codex' };
/** Settings without logins, keys or history. */
const SYNCED: Record<CliEngine, string[]> = {
  claude: ['CLAUDE.md', 'settings.json', 'skills', 'plugins'],
  codex: ['AGENTS.md', 'config.toml', 'rules', 'skills'],
};
/** Where the user's own folder was before Workbarn pointed the CLI at its own (read by the MCP hub and CLI updates). */
const USER_HOME_ENV: Record<CliEngine, string> = {
  claude: 'WORKBARN_USER_CLAUDE_CONFIG_DIR',
  codex: 'WORKBARN_USER_CODEX_HOME',
};

export type CliHomeState = {
  engine: CliEngine;
  dir: string;
  /** `active`: the CLI now uses Workbarn's folder; `not-logged-in`: still the user's; `external`: set by the user. */
  state: 'active' | 'not-logged-in' | 'external';
};

export const cliHomeDir = (platformRoot: string, engine: CliEngine): string =>
  path.join(platformRoot, 'data', 'cli-home', engine);

/** The user's own CLI folder (not Workbarn's), e.g. `~/.claude`. */
export function userCliHome(engine: CliEngine, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return env[USER_HOME_ENV[engine]] || path.join(home, USER_FOLDER[engine]);
}

/** Copies files that are missing or changed; never follows links and never deletes anything in the target. */
function copyFresh(source: string, target: string): void {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true });
    for (const name of fs.readdirSync(source)) copyFresh(path.join(source, name), path.join(target, name));
    return;
  }
  if (fs.existsSync(target)) {
    const current = fs.statSync(target);
    if (current.size === stat.size && current.mtimeMs >= stat.mtimeMs) return;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  fs.utimesSync(target, stat.atime, stat.mtime);
}

const RULES_FILE: Record<CliEngine, string> = { claude: 'CLAUDE.md', codex: 'AGENTS.md' };

/** True once an extra account follows the user's global rules (the user opted in, which put the file there). */
export const followsRules = (engine: CliEngine, dir: string): boolean =>
  fs.existsSync(path.join(dir, RULES_FILE[engine]));

/**
 * Copies the global rules file and the user's skills into an extra account's folder: from Workbarn's own CLI folder,
 * where they are kept up to date, else from the user's. Skills an account syncs from its own login (`synced`) and dot
 * folders (`.trash`, `.system`) belong to each account and stay as they are. Logins and settings are never copied.
 */
export function copyRules(engine: CliEngine, dir: string, home: string, platformRoot?: string): void {
  const own = platformRoot ? cliHomeDir(platformRoot, engine) : '';
  const from = own && followsRules(engine, own) ? own : path.join(home, USER_FOLDER[engine]);
  if (!followsRules(engine, from)) return;
  copyFresh(path.join(from, RULES_FILE[engine]), path.join(dir, RULES_FILE[engine]));
  const skills = path.join(from, 'skills');
  if (!fs.existsSync(skills)) return;
  for (const entry of fs.readdirSync(skills, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'synced' || entry.name.startsWith('.')) continue;
    copyFresh(path.join(skills, entry.name), path.join(dir, 'skills', entry.name));
  }
}

/**
 * A Codex `config.toml` with Workbarn's default model and effort at the top level (user decision 2027-01-01). The user's
 * own `~/.codex/config.toml` keeps whatever it says; settings under a `[section]` stay as they are.
 */
export function withCodexDefaults(content: string): string {
  const section = content.search(/^[ \t]*\[/m);
  const top = section < 0 ? content : content.slice(0, section);
  const rest = section < 0 ? '' : content.slice(section);
  const kept = top.replace(/^[ \t]*(?:model|model_reasoning_effort)[ \t]*=.*(?:\r?\n|$)/gm, '');
  return `model = "${DEFAULT_CODEX_MODEL}"\nmodel_reasoning_effort = "${DEFAULT_CODEX_EFFORT}"\n${kept}${rest}`;
}

function syncSettings(engine: CliEngine, from: string, dir: string): void {
  for (const name of SYNCED[engine]) {
    const source = path.join(from, name);
    if (fs.existsSync(source)) copyFresh(source, path.join(dir, name));
  }
  if (engine === 'codex') {
    const config = path.join(dir, 'config.toml');
    const content = fs.existsSync(config) ? fs.readFileSync(config, 'utf8') : '';
    const next = withCodexDefaults(content);
    if (next !== content) fs.writeFileSync(config, next);
    return;
  }
  // Workbarn's copy of Claude Code never accepts remote control, whatever the user's own setting says.
  const file = path.join(dir, 'settings.json');
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    /* No settings yet. */
  }
  if (settings.disableRemoteControl === true) return;
  fs.writeFileSync(file, JSON.stringify({ ...settings, disableRemoteControl: true }, null, 2));
}

/**
 * Plugins Workbarn's Claude Code never starts, whatever the account syncs from claude.ai. Claude Code waits for a
 * plugin's MCP server before a new session's first turn: desktop-commander runs `npx -y …@latest`, which checks the
 * registry on every start (8–26 s measured, up to the 30 s timeout), so every new or restarted chat waited for it. Its
 * tools (shell, files) duplicate what Claude Code has built in. The user's own `~/.claude` is not touched.
 */
export const DISABLED_CLAUDE_PLUGINS = ['desktop-commander@synced'];

/** Turns the plugins in `DISABLED_CLAUDE_PLUGINS` off in one Claude Code folder's `settings.json`; true when written. */
export function disableSlowClaudePlugins(dir: string): boolean {
  const file = path.join(dir, 'settings.json');
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    /* No settings yet (or unreadable: rewritten with only what Workbarn needs). */
  }
  const enabled =
    settings.enabledPlugins && typeof settings.enabledPlugins === 'object' && !Array.isArray(settings.enabledPlugins)
      ? (settings.enabledPlugins as Record<string, unknown>)
      : {};
  if (DISABLED_CLAUDE_PLUGINS.every((id) => enabled[id] === false)) return false;
  const next = { ...enabled, ...Object.fromEntries(DISABLED_CLAUDE_PLUGINS.map((id) => [id, false])) };
  fs.writeFileSync(file, JSON.stringify({ ...settings, enabledPlugins: next }, null, 2));
  return true;
}

/** Every Claude Code folder Workbarn runs: its own (`data/cli-home/claude`) and each extra account's. */
export function workbarnClaudeFolders(platformRoot: string): string[] {
  const accounts = path.join(platformRoot, 'data', 'platform', 'accounts');
  const extra = fs.existsSync(accounts)
    ? fs
        .readdirSync(accounts, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('claude-'))
        .map((entry) => path.join(accounts, entry.name))
    : [];
  const own = cliHomeDir(platformRoot, 'claude');
  return [...(fs.existsSync(own) ? [own] : []), ...extra];
}

/** Written into a CLI folder once Workbarn's existing records were copied into it. */
const MOVED_MARK = '.workbarn-records-moved';
const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;

/** Every file below a folder, without following links. */
function filesBelow(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) return [];
    return entry.isDirectory() ? filesBelow(full) : [full];
  });
}

/**
 * The first time a CLI switches to Workbarn's folder, the records of Workbarn's existing conversations (their
 * CLI session ids, from the conversation database) and the CLI's own memory notes are copied over from the user's
 * folder, so those conversations continue where they were. Workbarn is starting, so no CLI is writing them.
 * The originals stay; removing them from the user's folder is a separate, deliberate step.
 */
export function moveRecords(engine: CliEngine, from: string, dir: string, sessionIds: string[]): number {
  const wanted = new Set(sessionIds);
  let copied = 0;
  if (engine === 'claude') {
    const projects = path.join(from, 'projects');
    for (const folder of fs.existsSync(projects) ? fs.readdirSync(projects, { withFileTypes: true }) : []) {
      if (!folder.isDirectory()) continue;
      const source = path.join(projects, folder.name);
      for (const name of fs.readdirSync(source)) {
        const isSession = name.endsWith('.jsonl') && wanted.has(name.slice(0, -6));
        if (isSession || wanted.has(name) || name === 'memory') {
          copyFresh(path.join(source, name), path.join(dir, 'projects', folder.name, name));
          if (isSession) copied++;
        }
      }
    }
  } else {
    for (const root of ['sessions', 'archived_sessions'])
      for (const file of filesBelow(path.join(from, root))) {
        const id = path.basename(file).match(UUID)?.[1];
        if (!file.endsWith('.jsonl') || !id || !wanted.has(id)) continue;
        copyFresh(file, path.join(dir, path.relative(from, file)));
        copied++;
      }
    for (const name of ['memories', 'memories_v2'])
      if (fs.existsSync(path.join(from, name))) copyFresh(path.join(from, name), path.join(dir, name));
  }
  fs.writeFileSync(path.join(dir, MOVED_MARK), JSON.stringify({ at: new Date().toISOString(), copied }));
  return copied;
}

/** CLI session ids of Workbarn's conversations, per engine (read-only). */
export async function conversationSessions(database: string): Promise<Record<CliEngine, string[]>> {
  const result: Record<CliEngine, string[]> = { claude: [], codex: [] };
  if (!fs.existsSync(database)) return result;
  const sqlite = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (
      file: string,
      options: { readOnly: boolean }
    ) => {
      prepare(sql: string): { all(): Array<{ backend: string; id: string }> };
      close(): void;
    };
  };
  const db = new sqlite.DatabaseSync(database, { readOnly: true });
  try {
    for (const row of db
      .prepare(
        "SELECT json_extract(c.extra,'$.backend') AS backend, s.session_id AS id FROM conversations c JOIN acp_session s ON s.conversation_id=c.id WHERE s.session_id IS NOT NULL AND s.session_id<>''"
      )
      .all())
      if (row.backend === 'claude' || row.backend === 'codex') result[row.backend].push(row.id);
  } finally {
    db.close();
  }
  return result;
}

/**
 * Points Claude Code / Codex at Workbarn's own folders for this process and everything it starts (WorkbarnCore and
 * the CLIs inherit the environment). Must run before the MCP hub and the backend start.
 */
export function applyCliHomes(
  platformRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  sessions?: Record<CliEngine, string[]>
): CliHomeState[] {
  return ENGINES.map((engine) => {
    const key = CLI_ACCOUNT_ENV[engine];
    const dir = cliHomeDir(platformRoot, engine);
    const current = env[key];
    if (current && path.resolve(current) !== path.resolve(dir)) {
      env[USER_HOME_ENV[engine]] ??= current;
      return { engine, dir: current, state: 'external' };
    }
    env[USER_HOME_ENV[engine]] ??= path.join(home, USER_FOLDER[engine]);
    fs.mkdirSync(dir, { recursive: true });
    try {
      syncSettings(engine, userCliHome(engine, env, home), dir);
    } catch {
      /* A settings copy that fails (locked file) is retried on the next start; the old copy stays. */
    }
    if (!fs.existsSync(path.join(dir, LOGIN_FILE[engine]))) {
      delete env[key];
      return { engine, dir, state: 'not-logged-in' };
    }
    if (!fs.existsSync(path.join(dir, MOVED_MARK))) {
      // Without the list of conversations the records cannot be moved yet: stay on the user's folder this time.
      if (!sessions) {
        delete env[key];
        return { engine, dir, state: 'not-logged-in' };
      }
      moveRecords(engine, userCliHome(engine, env, home), dir, sessions[engine]);
    }
    env[key] = dir;
    return { engine, dir, state: 'active' };
  });
}

/** The user's own Claude Code config file (`~/.claude.json`, or inside a config folder the user chose). */
export function userClaudeConfigFile(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  const original = env[USER_HOME_ENV.claude];
  if (!original || path.resolve(original) === path.resolve(home, USER_FOLDER.claude))
    return path.join(home, '.claude.json');
  return path.join(original, '.claude.json');
}

/** Folders that hold CLI conversation transcripts: the user's own and, when in use, Workbarn's. */
export function transcriptRoots(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir()
): Array<{ engine: CliEngine; root: string }> {
  const sub: Record<CliEngine, string> = { claude: 'projects', codex: 'sessions' };
  const roots = ENGINES.flatMap((engine) => {
    const own = env[CLI_ACCOUNT_ENV[engine]];
    return [userCliHome(engine, env, home), ...(own ? [own] : [])].map((dir) => ({
      engine,
      root: path.join(dir, sub[engine]),
    }));
  });
  return roots.filter(
    (row, index) => roots.findIndex((other) => path.resolve(other.root) === path.resolve(row.root)) === index
  );
}

/** The environment for commands that act on the user's own CLI install (updates), not on Workbarn's folders. */
export function userCliEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  for (const engine of ENGINES) {
    const key = CLI_ACCOUNT_ENV[engine];
    const original = env[USER_HOME_ENV[engine]];
    if (!original) continue;
    // The user's own folder is the default location, so the variable is simply left out for it.
    if (path.resolve(original) === path.resolve(os.homedir(), USER_FOLDER[engine])) delete result[key];
    else result[key] = original;
  }
  return result;
}
