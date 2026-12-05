import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ARG_BUDGET,
  claudeCall,
  claudeCompressor,
  codexArgs,
  CODEX_DISABLED_FEATURES,
  mailCompressor,
  mailEngine,
  parseClaudeResult,
  type CliSpawn,
} from '@/process/services/workbarn/updates/inbox/mailEngine';
import { harness } from './fixtures';

const SCHEMA = { type: 'object', required: ['summary'], properties: { summary: { type: 'string' } } };

type Call = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: string;
  killed: boolean;
};
type Reply = { code?: number | null; stdout?: string; stderr?: string; hang?: boolean; error?: Error };

/** Stands in for the CLI: records how it was started and answers as told. Nothing real is run. */
function fakeCli(reply: (call: Call) => Reply): { spawn: CliSpawn; calls: Call[] } {
  const calls: Call[] = [];
  const spawn: CliSpawn = (command, args, options) => {
    const child = new EventEmitter();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    const call: Call = { command, args, cwd: options.cwd, env: options.env, input: '', killed: false };
    calls.push(call);
    return {
      stdin: {
        end: (data: string): void => {
          call.input = data;
          const answer = reply(call);
          if (answer.hang) return;
          queueMicrotask(() => {
            if (answer.error) return child.emit('error', answer.error);
            if (answer.stdout) stdout.emit('data', Buffer.from(answer.stdout));
            if (answer.stderr) stderr.emit('data', Buffer.from(answer.stderr));
            return child.emit('close', answer.code ?? 0);
          });
        },
      },
      stdout,
      stderr,
      on: (event, listener) => child.on(event, listener as (...args: unknown[]) => void),
      kill: (): void => {
        call.killed = true;
      },
    };
  };
  return { spawn, calls };
}

describe('mail compression channel', () => {
  it('uses Claude with sonnet unless the environment says otherwise', () => {
    expect(mailEngine({})).toEqual({ engine: 'claude', model: 'sonnet' });
    expect(mailEngine({ WORKBARN_MAIL_ENGINE: 'claude' })).toEqual({ engine: 'claude', model: 'sonnet' });
    expect(mailEngine({ WORKBARN_MAIL_ENGINE: ' Codex ' })).toEqual({
      engine: 'codex',
      model: 'gpt-6.1-sol',
      effort: 'medium',
    });
    // Anything unknown is the default, not a guess.
    expect(mailEngine({ WORKBARN_MAIL_ENGINE: 'gemini' })).toEqual({ engine: 'claude', model: 'sonnet' });
  });

  it('lets WORKBARN_MAIL_MODEL replace the model of the chosen channel', () => {
    expect(mailEngine({ WORKBARN_MAIL_MODEL: 'haiku' })).toEqual({ engine: 'claude', model: 'haiku' });
    expect(mailEngine({ WORKBARN_MAIL_ENGINE: 'codex', WORKBARN_MAIL_MODEL: 'gpt-x' })).toEqual({
      engine: 'codex',
      model: 'gpt-x',
      effort: 'medium',
    });
    expect(mailEngine({ WORKBARN_MAIL_MODEL: '  ' })).toEqual({ engine: 'claude', model: 'sonnet' });
  });
});

describe('Claude compression call', () => {
  it('puts the instructions in the system prompt, the mail on stdin, and gives the model nothing to act with', () => {
    const call = claudeCall('sonnet', 'Compress the email.', '<email>hello</email>', SCHEMA);
    expect(call.args).toEqual([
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
      JSON.stringify(SCHEMA),
      '--model',
      'sonnet',
      '--system-prompt',
      'Compress the email.',
      '--disable-slash-commands',
      '--setting-sources',
      '',
    ]);
    expect(call.input).toBe('<email>hello</email>');
    expect(call.args).not.toContain('--bare');
  });

  it('keeps the command line within the budget: overlong instructions continue at the start of the input', () => {
    const words = Array.from({ length: 6000 }, (_, index) => `item${index}`);
    const instructions = 'Compress the email. You dropped these items: ' + words.join(' ');
    const call = claudeCall('sonnet', instructions, '<email>hello</email>', SCHEMA, 'abc123');
    expect(call.args.join(' ').length).toBeLessThanOrEqual(ARG_BUDGET);
    const system = call.args[call.args.indexOf('--system-prompt') + 1];
    expect(system.startsWith('Compress the email. You dropped these items: item0 ')).toBe(true);
    expect(system).toContain('<more-instructions-abc123>');
    expect(call.input.startsWith('<more-instructions-abc123>\n')).toBe(true);
    expect(call.input.endsWith('</more-instructions-abc123>\n<email>hello</email>')).toBe(true);
    // Nothing is lost and no word is cut in two.
    const head = system.slice(0, system.indexOf(' The instructions continue'));
    const rest = call.input.slice(call.input.indexOf('\n') + 1, call.input.indexOf('\n</more-instructions-abc123>'));
    expect(`${head} ${rest}`).toBe(instructions);
  });

  it('fits the real instructions and schema of a mail compression in one piece', async () => {
    const h = harness({ now: '2026-11-20T12:00:00Z' });
    try {
      h.mails.push({ id: 'm1', from: 'Alice <alice@partner.example>', subject: 'Quote', date: '2026-11-19T10:00:00Z' });
      await h.mail.ingest('gmail-me:m1');
      const [instructions, , schema] = (h.compress as unknown as { mock: { calls: [string, string, object][] } }).mock
        .calls[0];
      const call = claudeCall('sonnet', instructions, 'mail', schema);
      expect(call.args[call.args.indexOf('--system-prompt') + 1]).toBe(instructions);
      expect(call.input).toBe('mail');
      expect(instructions.length).toBeLessThan(5000);
      expect(call.args.join(' ').length).toBeLessThan(ARG_BUDGET / 2);
    } finally {
      h.close();
    }
  });

  it('reads the structured answer first, then the result text, and throws what the CLI reports as an error', () => {
    expect(
      parseClaudeResult(JSON.stringify({ result: '{"summary":"b"}', structured_output: { summary: 'a' } }))
    ).toEqual({ summary: 'a' });
    expect(parseClaudeResult(JSON.stringify({ is_error: false, result: '{"summary":"b"}' }))).toEqual({ summary: 'b' });
    expect(() => parseClaudeResult(JSON.stringify({ is_error: true, result: 'Credit balance is too low' }))).toThrow(
      'Credit balance is too low'
    );
    expect(() => parseClaudeResult(JSON.stringify({ is_error: true }))).toThrow('Claude compression failed.');
    expect(() => parseClaudeResult(JSON.stringify({ result: 'Sure, here is a summary.' }))).toThrow(
      'no structured answer'
    );
    expect(() => parseClaudeResult('Not logged in')).toThrow('Claude returned no JSON: Not logged in');
  });
});

describe('compressors (the CLI is faked)', () => {
  let scratch: string;
  beforeEach(() => {
    const reports = path.join(process.cwd(), 'reports');
    fs.mkdirSync(reports, { recursive: true });
    scratch = fs.mkdtempSync(path.join(reports, 'mail-engine-'));
  });
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  it('Claude: starts the CLI in the scratch folder without a shell and returns its structured answer', async () => {
    const cli = fakeCli(() => ({ stdout: JSON.stringify({ is_error: false, structured_output: { summary: 'ok' } }) }));
    const compress = claudeCompressor({ command: 'C:/bin/claude.exe', model: 'sonnet', scratch, spawn: cli.spawn });
    expect(await compress('Compress the email.', '<email>hi</email>', SCHEMA)).toEqual({ summary: 'ok' });
    expect(cli.calls).toHaveLength(1);
    const [call] = cli.calls;
    expect(call.command).toBe('C:/bin/claude.exe');
    expect(call.cwd).toBe(scratch);
    expect(call.input).toBe('<email>hi</email>');
    expect(call.args[call.args.indexOf('--system-prompt') + 1]).toBe('Compress the email.');
    expect(call.args[call.args.indexOf('--model') + 1]).toBe('sonnet');
    expect(call.env).toMatchObject({
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_TMPDIR: path.join(scratch, 'cache', 'temp'),
    });
    expect(call.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it('Claude: fails on a reported error, a non-zero exit, a CLI that cannot start and a timeout', async () => {
    const run = (reply: Reply, timeoutMs?: number): { result: Promise<unknown>; calls: Call[] } => {
      const cli = fakeCli(() => reply);
      const compress = claudeCompressor({
        command: 'claude.exe',
        model: 'sonnet',
        scratch,
        spawn: cli.spawn,
        timeoutMs,
      });
      return { result: compress('Compress.', 'mail', SCHEMA), calls: cli.calls };
    };
    await expect(run({ stdout: JSON.stringify({ is_error: true, result: 'Invalid API key' }) }).result).rejects.toThrow(
      'Invalid API key'
    );
    await expect(run({ code: 1, stderr: 'boom on stderr' }).result).rejects.toThrow(
      'Claude exited with 1: boom on stderr'
    );
    // A failed call that still printed its reason as JSON says that reason.
    await expect(
      run({ code: 1, stdout: JSON.stringify({ is_error: true, result: 'Please run /login' }), stderr: 'noise' }).result
    ).rejects.toThrow('Claude exited with 1: Please run /login');
    await expect(run({ error: new Error('spawn claude.exe ENOENT') }).result).rejects.toThrow('ENOENT');
    const slow = run({ hang: true }, 20);
    await expect(slow.result).rejects.toThrow('The compression model timed out.');
    expect(slow.calls[0].killed).toBe(true);
  });

  it('Codex: turns off what a compression does not need and keeps the read-only, schema-bound call', async () => {
    const args = codexArgs({ model: 'gpt-6.1-sol', effort: 'medium', scratch }, 'schema.json', 'out.json', 'Compress.');
    expect(args.slice(0, 2)).toEqual(['exec', '--ignore-user-config']);
    for (const setting of [
      'mcp_servers={}',
      'features.shell_tool=false',
      'features.apply_patch_freeform=false',
      'project_doc_max_bytes=0',
      'model_reasoning_effort=medium',
    ])
      expect(args[args.indexOf(setting) - 1]).toBe('-c');
    const disabled = args.flatMap((arg, index) => (arg === '--disable' ? [args[index + 1]] : []));
    expect(disabled).toEqual(CODEX_DISABLED_FEATURES);
    expect(disabled).toEqual(expect.arrayContaining(['apps', 'plugins', 'memories', 'multi_agent', 'unified_exec']));
    expect(disabled).not.toContain('code_mode_host');
    expect(args).toEqual(
      expect.arrayContaining(['--ephemeral', '--skip-git-repo-check', 'read-only', '--output-schema'])
    );
    expect(args.at(-1)).toBe('Compress.');
  });

  it('builds the compressor of the chosen channel and never tries the other one when it fails', async () => {
    const answer = (call: Call): Reply => {
      if (call.command === 'claude.exe')
        return { stdout: JSON.stringify({ structured_output: { summary: 'claude' } }) };
      // Codex writes its answer to the file named after `-o`.
      fs.writeFileSync(call.args[call.args.indexOf('-o') + 1], JSON.stringify({ summary: 'codex' }));
      return { code: 0 };
    };
    const paths = { claude: 'claude.exe', codex: 'codex.exe', scratch };

    const byDefault = fakeCli(answer);
    expect(await mailCompressor({ ...paths, env: {}, spawn: byDefault.spawn })('Compress.', 'mail', SCHEMA)).toEqual({
      summary: 'claude',
    });
    expect(byDefault.calls.map((call) => [call.command, call.args[call.args.indexOf('--model') + 1]])).toEqual([
      ['claude.exe', 'sonnet'],
    ]);

    const chosen = fakeCli(answer);
    const env = { WORKBARN_MAIL_ENGINE: 'codex', WORKBARN_MAIL_MODEL: 'gpt-x' };
    expect(await mailCompressor({ ...paths, env, spawn: chosen.spawn })('Compress.', 'mail', SCHEMA)).toEqual({
      summary: 'codex',
    });
    expect(chosen.calls.map((call) => [call.command, call.args[call.args.indexOf('--model') + 1], call.input])).toEqual(
      [['codex.exe', 'gpt-x', 'mail']]
    );
    // The schema and answer files of the call are removed again.
    expect(fs.readdirSync(scratch).filter((name) => /^(schema|out)-/.test(name))).toEqual([]);

    const failing = fakeCli(() => ({ code: 1, stderr: 'not signed in' }));
    await expect(
      mailCompressor({ ...paths, env: {}, spawn: failing.spawn })('Compress.', 'mail', SCHEMA)
    ).rejects.toThrow('Claude exited with 1');
    expect(failing.calls.map((call) => call.command)).toEqual(['claude.exe']);
  });
});
