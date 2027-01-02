import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI_ACCOUNT_ENV as ACCOUNT_ENV, type CliEngine } from '@/common/platformTypes';
import { copyRules, followsRules } from '../workspace/cliHomes';
import { cliPath } from './CliUpdateService';

export { ACCOUNT_ENV };
/** Login commands, run by the user in a visible terminal; Workbarn never sees the credentials. */
const LOGIN_ARGS: Record<CliEngine, string[]> = { claude: ['auth', 'login'], codex: ['login'] };
const LOGIN_TITLE = 'Workbarn account login';

type Spawn = typeof spawn;

/**
 * Extra logins of Claude Code / Codex. Each account is a private config folder under
 * `<state>/accounts`; the CLI keeps its own login there when started with `ACCOUNT_ENV`.
 */
export class CliAccountService {
  readonly root: string;

  constructor(
    stateRoot: string,
    private readonly deps: { spawn: Spawn; home: () => string } = { spawn, home: os.homedir },
    /** Workbarn's folder: its own CLI folders hold the rules and skills that are kept up to date. */
    private readonly platformRoot?: string
  ) {
    this.root = path.join(stateRoot, 'accounts');
  }

  /** The account folders there are now, with the CLI each belongs to. */
  list(): Array<{ engine: CliEngine; envName: string; dir: string }> {
    if (!fs.existsSync(this.root)) return [];
    return fs.readdirSync(this.root, { withFileTypes: true }).flatMap((entry) => {
      const engine = (['claude', 'codex'] as const).find((name) => entry.name.startsWith(name + '-'));
      if (!engine || !entry.isDirectory()) return [];
      return [{ engine, envName: ACCOUNT_ENV[engine], dir: path.join(this.root, entry.name) }];
    });
  }

  /**
   * Create an empty account folder. The user's global rules and skills are copied only when they
   * opt in: they are sent to the provider under that other account whenever it runs.
   */
  prepare(engine: CliEngine, shareInstructions = false): { dir: string; envName: string } {
    const dir = path.join(this.root, `${engine}-${Date.now().toString(36)}`);
    fs.mkdirSync(dir, { recursive: true });
    if (shareInstructions) this.copyInstructions(engine, dir);
    return { dir, envName: ACCOUNT_ENV[engine] };
  }

  /** Bring an opted-in account's rules and skills up to date with the main account's; never opts one in. */
  refreshInstructions(engine: CliEngine, dir: string): void {
    if (followsRules(engine, this.owned(dir))) this.copyInstructions(engine, dir);
  }

  /** At start-up: every opted-in account gets the current rules; one that cannot be written does not stop the rest. */
  refreshAll(): void {
    for (const { engine, dir } of this.list()) {
      try {
        this.refreshInstructions(engine, dir);
      } catch (error) {
        console.warn('[Workbarn] Account rules unchanged:', dir, error);
      }
    }
  }

  private copyInstructions(engine: CliEngine, dir: string): void {
    copyRules(engine, this.owned(dir), this.deps.home(), this.platformRoot);
  }

  /** Open a terminal window that runs the CLI's own login with this account's folder. */
  login(engine: CliEngine, dir: string): void {
    this.openLogin(engine, { ...process.env, [ACCOUNT_ENV[engine]]: this.owned(dir) });
  }

  /**
   * Sign in the main account: the folder this process points the CLI at (Workbarn's own `cli-home` folder once
   * in use, else the user's). A login typed in an ordinary terminal lands in the user's folder instead, which
   * Workbarn does not read once its own folder is in use.
   */
  loginMain(engine: CliEngine): void {
    this.openLogin(engine, { ...process.env });
  }

  private openLogin(engine: CliEngine, env: NodeJS.ProcessEnv): void {
    const command = ['&', `'${cliPath(engine).replace(/'/g, "''")}'`, ...LOGIN_ARGS[engine]].join(' ');
    delete env.ELECTRON_RUN_AS_NODE;
    // A detached child of the GUI process gets no console at all, so the window must come from
    // `start`, which always opens a new terminal window; the account folder rides along in env.
    const line = `start "${LOGIN_TITLE}" powershell.exe -NoExit -NoProfile -Command "${command}"`;
    const child = this.deps.spawn('cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    child.unref();
  }

  /** Delete an account folder, including that account's login. Only folders this service created. */
  remove(dir: string): void {
    fs.rmSync(this.owned(dir), { recursive: true, force: true });
  }

  /** Every path from the renderer must be one of our own account folders. */
  owned(dir: string): string {
    const resolved = path.resolve(dir);
    const relative = path.relative(this.root, resolved);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.includes(path.sep)) {
      throw new Error('Not a Workbarn account folder.');
    }
    return resolved;
  }
}
