import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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

/** Asks Windows (Restart Manager) which processes hold each file open. Prints one JSON array of {path, pids}. */
const FILE_HOLDERS_SCRIPT = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class WorkbarnFileHolders {
  [StructLayout(LayoutKind.Sequential)] struct UNIQUE_PROCESS { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PROCESS_INFO {
    public UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType; public uint AppStatus; public uint TSSessionId; [MarshalAs(UnmanagedType.Bool)] public bool bRestartable; }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int f, string key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint n, string[] files, uint a, IntPtr b, uint c, string[] d);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint n, [In, Out] PROCESS_INFO[] info, ref uint reasons);
  public static int[] Of(string path) {
    uint h; var list = new List<int>();
    if (RmStartSession(out h, 0, Guid.NewGuid().ToString()) != 0) return list.ToArray();
    try {
      if (RmRegisterResources(h, 1, new[] { path }, 0, IntPtr.Zero, 0, null) != 0) return list.ToArray();
      uint needed = 0, n = 0, reasons = 0;
      if (RmGetList(h, out needed, ref n, null, ref reasons) == 234 && needed > 0) {
        var info = new PROCESS_INFO[needed]; n = needed;
        if (RmGetList(h, out needed, ref n, info, ref reasons) == 0) for (int i = 0; i < n; i++) list.Add(info[i].Process.dwProcessId);
      }
    } finally { RmEndSession(h); }
    return list.ToArray();
  }
}
'@
@(foreach ($p in $Paths) { [pscustomobject]@{ path = $p; pids = @([WorkbarnFileHolders]::Of($p)) } }) | ConvertTo-Json -Compress -Depth 3
`;

/**
 * Where agent CLIs write the output of commands they run in the background
 * (`<TEMP>\claude\<hash>\<session>\tasks\<id>.output`). Only files there are checked or stopped.
 */
export const backgroundOutputRoot = (): string => path.join(process.env.TEMP ?? os.tmpdir(), 'claude');

/** The path when it is an existing background-command output file under `root`, otherwise undefined. */
export function backgroundOutputPath(candidate: unknown, root = backgroundOutputRoot()): string | undefined {
  if (typeof candidate !== 'string' || !candidate.toLowerCase().endsWith('.output') || /['"\r\n]/.test(candidate))
    return undefined;
  const absolute = path.resolve(candidate);
  const relative = path.relative(path.resolve(root), absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  return fs.existsSync(absolute) ? absolute : undefined;
}

/** Parses the holders script output; processes of this app itself are never reported. */
export function parseFileHolders(output: string, own: number[] = [process.pid, process.ppid]): Map<string, number[]> {
  const holders = new Map<string, number[]>();
  const trimmed = output.trim();
  if (!trimmed) return holders;
  const parsed = JSON.parse(trimmed) as unknown;
  for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
    const item = row as { path?: unknown; pids?: unknown };
    if (typeof item.path !== 'string') continue;
    const pids = (Array.isArray(item.pids) ? item.pids : [item.pids]).filter(
      (pid): pid is number => typeof pid === 'number' && pid > 0 && !own.includes(pid)
    );
    holders.set(item.path, pids);
  }
  return holders;
}

/** Which processes still hold each background-command output file: such a command still runs. */
export async function backgroundSurvivors(paths: unknown[]): Promise<Map<string, number[]>> {
  const valid = [...new Set(paths.map((candidate) => backgroundOutputPath(candidate)).filter(Boolean))] as string[];
  if (process.platform !== 'win32' || !valid.length) return new Map();
  const list = valid.map((file) => `'${file}'`).join(',');
  const script = `$Paths = @(${list})\n${FILE_HOLDERS_SCRIPT}`;
  const output = await runCommand(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    os.tmpdir(),
    { timeout: 30_000 }
  );
  return parseFileHolders(output);
}

/**
 * Ends background commands that outlived the agent that started them: every process still holding one of the given
 * output files (looked up again here, never taken from the caller), with its child processes.
 */
export async function stopBackgroundSurvivors(paths: unknown[]): Promise<{ stopped: number; left: number }> {
  const pids = [...new Set([...(await backgroundSurvivors(paths)).values()].flat())];
  for (const pid of pids) {
    await runCommand('taskkill.exe', ['/PID', String(pid), '/T', '/F'], os.tmpdir(), { timeout: 15_000 }).catch(
      (): string => ''
    );
  }
  if (!pids.length) return { stopped: 0, left: 0 };
  const left = [...(await backgroundSurvivors(paths)).values()].filter((holders) => holders.length > 0).length;
  return { stopped: pids.length, left };
}
