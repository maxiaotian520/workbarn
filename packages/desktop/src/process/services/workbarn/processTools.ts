import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export async function runCommand(
  command: string,
  args: string[],
  cwd: string,
  options: {
    timeout?: number;
    /** Also fail when the command prints nothing for this long; any output restarts the wait. */
    idleTimeout?: number;
    input?: string;
    log?: string;
    env?: NodeJS.ProcessEnv;
    /** Exit codes that still carry the answer (e.g. a status command reporting "logged out"). */
    okExitCodes?: number[];
  } = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    let error = '';
    let settled = false;
    const expire = (reason: string): void => {
      child.kill();
      if (!settled) {
        settled = true;
        reject(new Error(reason + path.basename(command)));
      }
    };
    const timer = setTimeout(() => expire('Command timed out: '), options.timeout ?? 120000);
    let idle: NodeJS.Timeout | undefined;
    const touch = (): void => {
      if (options.idleTimeout === undefined) return;
      clearTimeout(idle);
      idle = setTimeout(() => expire('Command stalled without output: '), options.idleTimeout);
    };
    touch();
    const stop = (): void => {
      clearTimeout(timer);
      clearTimeout(idle);
    };
    const record = (chunk: Buffer): void => {
      touch();
      const text = chunk.toString();
      if (options.log) fs.appendFileSync(options.log, text);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-8_000_000);
      record(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      error = (error + chunk.toString()).slice(-8000);
      record(chunk);
    });
    child.on('error', (cause) => {
      stop();
      if (!settled) {
        settled = true;
        reject(cause);
      }
    });
    child.on('close', (code) => {
      stop();
      if (!settled) {
        settled = true;
        if (code === 0 || (code !== null && options.okExitCodes?.includes(code))) resolve(output);
        else reject(new Error(path.basename(command) + ' exited ' + code + ': ' + error.slice(-3000)));
      }
    });
    child.stdin.end(options.input ?? '');
  });
}

export function inside(parent: string, target: string): string {
  const absolute = path.resolve(target);
  const relative = path.relative(path.resolve(parent), absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('Path is outside the selected workspace.');
  return absolute;
}

export function cliEnvironment(cache: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    TEMP: path.join(cache, 'temp'),
    TMP: path.join(cache, 'temp'),
    npm_config_cache: path.join(cache, 'npm'),
    BUN_INSTALL_CACHE_DIR: path.join(cache, 'bun'),
    HUSKY: '0',
    WORKBARN_DISABLE_AUTO_UPDATE: '1',
  };
  delete environment.ELECTRON_RUN_AS_NODE;
  fs.mkdirSync(environment.TEMP, { recursive: true });
  return environment;
}
