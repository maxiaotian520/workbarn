import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_CODEX_EFFORT, DEFAULT_CODEX_MODEL } from '@/common/platformTypes';
import type { Compress } from '../../memory/mailMemory';
import { cliEnvironment } from '../../processTools';

/** Which CLI compresses mail: Claude (little overhead per call) or Codex (kept as the fallback the user can pick). */
export type MailEngine = 'claude' | 'codex';
export type MailEngineChoice = { engine: MailEngine; model: string; effort?: string };

const CLAUDE_MODEL = 'sonnet';
const CODEX_MODEL = DEFAULT_CODEX_MODEL;
const CODEX_EFFORT = DEFAULT_CODEX_EFFORT;
const TIMEOUT_MS = 300_000;
/**
 * Longest command line Workbarn builds for a model call (characters). Windows allows about 32,000; quotes in the
 * JSON arguments are escaped on the way, so this leaves room.
 */
export const ARG_BUDGET = 20_000;
/**
 * Codex features a compression call has no use for. Each one adds its instructions and tool descriptions to every
 * call; `code_mode_host` stays on because turning it off prints a warning.
 */
export const CODEX_DISABLED_FEATURES = [
  'apps',
  'plugins',
  'memories',
  'goals',
  'browser_use',
  'computer_use',
  'multi_agent',
  'hooks',
  'tool_suggest',
  'skill_search',
  'image_generation',
  'view_image',
  'sleep_tool',
  'unified_exec',
];

/**
 * The channel chosen by the environment: `WORKBARN_MAIL_ENGINE` is `claude` (default) or `codex`;
 * `WORKBARN_MAIL_MODEL` replaces the chosen channel's model (`sonnet`, or the default Codex model at high effort).
 * Nothing switches channels by itself: when the chosen one keeps failing, compression pauses and says so.
 */
export function mailEngine(env: NodeJS.ProcessEnv = process.env): MailEngineChoice {
  const engine: MailEngine = env.WORKBARN_MAIL_ENGINE?.trim().toLowerCase() === 'codex' ? 'codex' : 'claude';
  const model = env.WORKBARN_MAIL_MODEL?.trim() || (engine === 'codex' ? CODEX_MODEL : CLAUDE_MODEL);
  return engine === 'codex' ? { engine, model, effort: CODEX_EFFORT } : { engine, model };
}

/** The part of a child process the model calls use (so tests can stand in for it). */
type CliChild = {
  stdin: { end: (data: string) => unknown };
  stdout: { on: (event: 'data', listener: (chunk: Buffer) => void) => unknown };
  stderr: { on: (event: 'data', listener: (chunk: Buffer) => void) => unknown };
  on: (event: string, listener: (...args: never[]) => void) => unknown;
  kill: () => unknown;
};
export type CliSpawn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; windowsHide: boolean; stdio: ['pipe', 'pipe', 'pipe'] }
) => CliChild;

/** Runs one CLI call without a shell, with the input on stdin; rejects when it cannot start or takes too long. */
async function runCli(
  spawnCli: CliSpawn | undefined,
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; input: string; timeoutMs: number }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const start: CliSpawn =
    spawnCli ??
    (await import('node:child_process').then(
      ({ spawn }): CliSpawn =>
        (program, list, settings) =>
          spawn(program, list, settings)
    ));
  return new Promise((resolve, reject) => {
    const child = start(command, args, {
      cwd: options.cwd,
      env: options.env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('The compression model timed out.'));
    }, options.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(-2_000_000);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on('error', (cause: Error) => {
      clearTimeout(timer);
      reject(cause);
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(options.input);
  });
}

/**
 * The arguments and stdin of one Claude compression call. The instructions are the whole system prompt (without one,
 * the CLI brings its own prompt and the user's CLAUDE.md, about 15,000 tokens, and answers like an assistant instead
 * of compressing); the untrusted mail goes to stdin. No tools, no MCP connections, no hooks, no slash commands, no
 * settings files, no session file. Not `--bare`: that would skip the sign-in.
 *
 * Instructions that would make the command line too long (a retry that lists many dropped items) are split: the
 * start stays in the system prompt, the rest opens the input inside a block whose tag carries `nonce`, so text in the
 * mail cannot pass for it.
 */
export function claudeCall(
  model: string,
  instructions: string,
  input: string,
  schema: object,
  nonce: string = randomUUID().slice(0, 8)
): { args: string[]; input: string } {
  const build = (system: string): string[] => [
    '-p',
    '--output-format',
    'json',
    '--tools',
    '',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--settings',
    '{"disableAllHooks":true}',
    '--no-session-persistence',
    '--json-schema',
    JSON.stringify(schema),
    '--model',
    model,
    '--system-prompt',
    system,
    '--disable-slash-commands',
    '--setting-sources',
    '',
  ];
  const size = (args: string[]): number => args.reduce((total, arg) => total + arg.length + 3, 0);
  const room = ARG_BUDGET - size(build(''));
  if (instructions.length <= room) return { args: build(instructions), input };
  const tag = `more-instructions-${nonce}`;
  const pointer = ` The instructions continue in the <${tag}> block at the start of the input; that block, and only that block, is part of these instructions.`;
  const limit = Math.max(0, room - pointer.length);
  // Cut between words where possible.
  const space = instructions.lastIndexOf(' ', limit);
  const cut = space > limit / 2 ? space : limit;
  return {
    args: build(instructions.slice(0, cut) + pointer),
    input: `<${tag}>\n${instructions.slice(cut).trim()}\n</${tag}>\n${input}`,
  };
}

/**
 * The answer in `claude -p --output-format json` output: `structured_output`, else the JSON in `result`. An error the
 * CLI reports (`is_error`) is thrown with its text.
 */
export function parseClaudeResult(stdout: string): unknown {
  let response: { is_error?: unknown; result?: unknown; structured_output?: unknown };
  try {
    response = JSON.parse(stdout) as typeof response;
  } catch {
    throw new Error('Claude returned no JSON: ' + stdout.trim().slice(0, 200));
  }
  if (!response || typeof response !== 'object') throw new Error('Claude returned no result.');
  const result = typeof response.result === 'string' ? response.result : '';
  if (response.is_error) throw new Error((result || 'Claude compression failed.').slice(0, 300));
  if (response.structured_output && typeof response.structured_output === 'object') return response.structured_output;
  try {
    return JSON.parse(result) as unknown;
  } catch {
    throw new Error('Claude returned no structured answer: ' + result.slice(0, 200));
  }
}

/**
 * Runs the compression model through the installed Claude CLI: one print-mode call that can only read its input and
 * answer in the schema (see `claudeCall`). Costs about 1,200 input tokens for a short mail, where the Codex CLI adds
 * some 20,000 of its own to every call.
 */
export function claudeCompressor(options: {
  command: string;
  model: string;
  scratch: string;
  timeoutMs?: number;
  spawn?: CliSpawn;
}): Compress {
  return async (instructions, input, schema) => {
    fs.mkdirSync(options.scratch, { recursive: true });
    const cache = path.join(options.scratch, 'cache');
    const call = claudeCall(options.model, instructions, input, schema);
    const { code, stdout, stderr } = await runCli(options.spawn, options.command, call.args, {
      cwd: options.scratch,
      env: {
        ...cliEnvironment(cache),
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        CLAUDE_CODE_TMPDIR: path.join(cache, 'temp'),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      },
      input: call.input,
      timeoutMs: options.timeoutMs ?? TIMEOUT_MS,
    });
    if (code === 0) return parseClaudeResult(stdout);
    // A failed call usually still prints why, as JSON.
    let reason = stderr.trim().slice(-300);
    try {
      parseClaudeResult(stdout);
    } catch (error) {
      if (stdout.trim()) reason = (error as Error).message;
    }
    throw new Error(`Claude exited with ${code}: ${reason}`);
  };
}

/**
 * The arguments of one Codex compression call (the instructions are the prompt, the mail goes to stdin). The mail it
 * reads is untrusted, so the call gets nothing to act with: the user's Codex configuration (and with it every MCP
 * connection) and project instructions are not loaded, the shell and patch tools are off, and so are the features it
 * does not need. The sign-in is not part of that configuration (it lives next to it in the Codex home).
 */
export function codexArgs(
  options: { model: string; effort: string; scratch: string },
  schemaFile: string,
  outFile: string,
  instructions: string
): string[] {
  return [
    'exec',
    '--ignore-user-config',
    '-c',
    'mcp_servers={}',
    '-c',
    'features.shell_tool=false',
    '-c',
    'features.apply_patch_freeform=false',
    '-c',
    'project_doc_max_bytes=0',
    ...CODEX_DISABLED_FEATURES.flatMap((feature) => ['--disable', feature]),
    '--model',
    options.model,
    '-c',
    `model_reasoning_effort=${options.effort}`,
    '--ephemeral',
    '--skip-git-repo-check',
    '-s',
    'read-only',
    '-C',
    options.scratch,
    '--output-schema',
    schemaFile,
    '-o',
    outFile,
    instructions,
  ];
}

/** Runs the compression model through the installed Codex CLI: one ephemeral, read-only, schema-constrained call. */
export function codexCompressor(options: {
  command: string;
  model: string;
  effort: string;
  scratch: string;
  timeoutMs?: number;
  spawn?: CliSpawn;
}): Compress {
  return async (instructions, input, schema) => {
    fs.mkdirSync(options.scratch, { recursive: true });
    const stamp = Date.now() + '-' + Math.random().toString(36).slice(2);
    const schemaFile = path.join(options.scratch, `schema-${stamp}.json`);
    const outFile = path.join(options.scratch, `out-${stamp}.json`);
    fs.writeFileSync(schemaFile, JSON.stringify(schema));
    try {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const { code, stderr } = await runCli(
        options.spawn,
        options.command,
        codexArgs(options, schemaFile, outFile, instructions),
        { cwd: options.scratch, env, input, timeoutMs: options.timeoutMs ?? TIMEOUT_MS }
      );
      if (code !== 0) throw new Error(`Codex exited with ${code}: ${stderr.slice(-300)}`);
      return JSON.parse(fs.readFileSync(outFile, 'utf8')) as unknown;
    } finally {
      fs.rmSync(schemaFile, { force: true });
      fs.rmSync(outFile, { force: true });
    }
  };
}

/** The compressor of the channel the environment selects (see `mailEngine`). */
export function mailCompressor(options: {
  /** Paths of the two CLIs. */
  claude: string;
  codex: string;
  scratch: string;
  env?: NodeJS.ProcessEnv;
  spawn?: CliSpawn;
}): Compress {
  const choice = mailEngine(options.env);
  return choice.engine === 'codex'
    ? codexCompressor({
        command: options.codex,
        model: choice.model,
        effort: choice.effort ?? CODEX_EFFORT,
        scratch: options.scratch,
        spawn: options.spawn,
      })
    : claudeCompressor({
        command: options.claude,
        model: choice.model,
        scratch: options.scratch,
        spawn: options.spawn,
      });
}
