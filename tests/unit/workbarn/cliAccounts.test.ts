import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  cliAccounts,
  isQuotaError,
  isQuotaFrame,
  nextAccount,
  nextAccountName,
} from '@/renderer/components/workspace/cliAccounts/cliAccounts';
import { CliAccountService } from '@/process/services/workbarn/updates/CliAccountService';
import { UsageService } from '@/process/services/workbarn/updates/UsageService';
import { runCommand } from '@/process/services/workbarn/processTools';
import {
  agentDisplayName,
  CURSOR_DISPLAY_NAME,
  GEMINI_DISPLAY_NAME,
  withAgentDisplayNames,
} from '@/common/types/agent/assistantTypes';

const agent = (
  id: string,
  backend: string | undefined,
  source: 'builtin' | 'custom',
  env: Array<{ name: string; value: string }> = [],
  enabled = true
) => ({ id, name: id, backend, agent_source: source, enabled, env }) as never;

describe('accounts from the agent catalog', () => {
  const catalog = [
    agent('Codex 2', 'codex', 'custom', [{ name: 'CODEX_HOME', value: 'D:/acc/codex-2' }]),
    agent('Claude Code 3', 'claude', 'custom', [{ name: 'CLAUDE_CONFIG_DIR', value: 'D:/acc/claude-3' }]),
    agent('Claude Code', 'claude', 'builtin'),
    agent('Claude Code 2', 'claude', 'custom', [{ name: 'CLAUDE_CONFIG_DIR', value: 'D:/acc/claude-2' }]),
    // Not accounts: an ACP custom agent, one without its own folder, a disabled one, another vendor.
    agent('My ACP', undefined, 'custom'),
    agent('Folderless', 'claude', 'custom', [{ name: 'OTHER', value: 'x' }]),
    agent('Off', 'claude', 'custom', [{ name: 'CLAUDE_CONFIG_DIR', value: 'D:/acc/off' }], false),
    agent('Gemini', 'gemini', 'builtin'),
  ];
  const accounts = cliAccounts(catalog);

  it('lists the main login first, then extra logins by name, per CLI', () => {
    expect(accounts.map((account) => [account.engine, account.name, account.dir])).toEqual([
      ['claude', 'Claude Code', null],
      ['claude', 'Claude Code 2', 'D:/acc/claude-2'],
      ['claude', 'Claude Code 3', 'D:/acc/claude-3'],
      ['codex', 'Codex 2', 'D:/acc/codex-2'],
    ]);
  });

  it('numbers a new account after the existing ones', () => {
    expect(nextAccountName(accounts, 'claude', 'Claude Code')).toBe('Claude Code 4');
    expect(nextAccountName(accounts, 'codex', 'Codex')).toBe('Codex 3');
  });

  it('fails over to the next account of the same CLI and never back to a tried one', () => {
    expect(nextAccount(accounts, 'claude', 'Claude Code', [])?.name).toBe('Claude Code 2');
    expect(nextAccount(accounts, 'claude', 'Claude Code 3', [])?.name).toBe('Claude Code');
    expect(nextAccount(accounts, 'claude', 'Claude Code 2', ['Claude Code'])?.name).toBe('Claude Code 3');
    expect(nextAccount(accounts, 'claude', 'Claude Code 3', ['Claude Code', 'Claude Code 2'])).toBeUndefined();
    expect(nextAccount(accounts, 'codex', 'Codex 2', [])).toBeUndefined();
  });

  it('recognizes quota errors by code or wording, and nothing else', () => {
    expect(isQuotaError({ type: 'error', content: 'x', error: { code: 'USER_LLM_PROVIDER_RATE_LIMITED' } })).toBe(true);
    expect(isQuotaError({ type: 'error', content: "You've hit your usage limit, try again later" })).toBe(true);
    expect(isQuotaError({ type: 'error', content: 'boom', error: { message: 'HTTP 429 Too Many Requests' } })).toBe(
      true
    );
    expect(isQuotaError({ type: 'error', content: 'The model provider endpoint was not found' })).toBe(false);
    expect(isQuotaError({ type: 'warning', content: 'rate limit soon' })).toBe(false);
    expect(isQuotaError(null)).toBe(false);
    expect(isQuotaError({ type: 'error', content: "You've hit your weekly limit · resets Nov 16, 4am" })).toBe(true);
  });

  it('recognises the terminal error frame of a turn that ran out of usage', () => {
    const weekly = "You've hit your weekly limit · resets Nov 16, 4am (America/Los_Angeles)";
    expect(isQuotaFrame({ type: 'error', data: weekly })).toBe(true);
    expect(isQuotaFrame({ type: 'error', data: { message: weekly, code: 'UNKNOWN_UPSTREAM_ERROR' } })).toBe(true);
    expect(isQuotaFrame({ type: 'error', data: { code: 'USER_LLM_PROVIDER_RATE_LIMITED' } })).toBe(true);
    expect(isQuotaFrame({ type: 'tips', data: { type: 'error', content: weekly } })).toBe(true);
    expect(isQuotaFrame({ type: 'error', data: { message: 'connection reset' } })).toBe(false);
    expect(isQuotaFrame({ type: 'text', data: weekly })).toBe(false);
  });
});

describe('account folders in the main process', () => {
  const setup = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-accounts-'));
    const home = path.join(root, 'home');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# my rules');
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), 'secret');
    const unref = vi.fn();
    const spawn = vi.fn(() => ({ unref }));
    const service = new CliAccountService(path.join(root, 'state'), { spawn: spawn as never, home: () => home });
    return { root, service, spawn, unref };
  };

  it('creates an empty private folder unless the user opts in to sharing their rules file', () => {
    const { root, service } = setup();
    try {
      const { dir, envName } = service.prepare('claude');
      expect(envName).toBe('CLAUDE_CONFIG_DIR');
      expect(path.dirname(dir)).toBe(service.root);
      expect(fs.readdirSync(dir)).toEqual([]);
      // Logging in later must not sneak a copy in either.
      service.refreshInstructions('claude', dir);
      expect(fs.readdirSync(dir)).toEqual([]);

      const shared = service.prepare('claude', true).dir;
      expect(fs.readdirSync(shared)).toEqual(['CLAUDE.md']);
      fs.writeFileSync(path.join(root, 'home', '.claude', 'CLAUDE.md'), '# my rules v2');
      service.refreshInstructions('claude', shared);
      expect(fs.readFileSync(path.join(shared, 'CLAUDE.md'), 'utf8')).toBe('# my rules v2');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('takes the rules and skills from Workbarn’s own folder, without logins or the skills each account syncs', () => {
    const { root, spawn } = setup();
    try {
      const own = path.join(root, 'data', 'cli-home', 'claude');
      for (const skill of ['lead', 'synced', '.trash']) {
        fs.mkdirSync(path.join(own, 'skills', skill), { recursive: true });
        fs.writeFileSync(path.join(own, 'skills', skill, 'SKILL.md'), skill);
      }
      fs.writeFileSync(path.join(own, 'CLAUDE.md'), '# current rules');
      fs.writeFileSync(path.join(own, '.credentials.json'), 'secret');
      fs.writeFileSync(path.join(own, 'settings.json'), '{}');
      const state = path.join(root, 'data', 'platform');
      const service = new CliAccountService(
        state,
        { spawn: spawn as never, home: () => path.join(root, 'home') },
        root
      );
      const plain = path.join(service.root, 'claude-plain');
      const shared = path.join(service.root, 'claude-shared');
      fs.mkdirSync(path.join(shared, 'skills', 'synced'), { recursive: true });
      fs.writeFileSync(path.join(shared, 'skills', 'synced', 'own.md'), 'kept');
      fs.writeFileSync(path.join(shared, 'CLAUDE.md'), '# old');
      fs.mkdirSync(plain);

      service.refreshAll();
      expect(fs.readdirSync(plain)).toEqual([]);
      expect(fs.readdirSync(shared).toSorted()).toEqual(['CLAUDE.md', 'skills']);
      expect(fs.readFileSync(path.join(shared, 'CLAUDE.md'), 'utf8')).toBe('# current rules');
      expect(fs.readdirSync(path.join(shared, 'skills')).toSorted()).toEqual(['lead', 'synced']);
      expect(fs.readdirSync(path.join(shared, 'skills', 'synced'))).toEqual(['own.md']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('opens the CLI login in its own window, pointed at the account folder', () => {
    const { root, service, spawn, unref } = setup();
    try {
      const { dir } = service.prepare('codex');
      service.login('codex', dir);
      const [command, args, options] = spawn.mock.calls[0] as unknown as [
        string,
        string[],
        { env: NodeJS.ProcessEnv; detached: boolean },
      ];
      // A detached child of a GUI process has no console; `start` is what opens a visible window.
      expect(command).toBe('cmd.exe');
      expect(args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(args[3]).toMatch(
        /^"start "Workbarn account login" powershell\.exe -NoExit -NoProfile -Command "& '.+codex(\.exe)?' login""$/
      );
      expect(options.env.CODEX_HOME).toBe(dir);
      expect(options.detached).toBe(true);
      expect(unref).toHaveBeenCalled();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('signs the main account in to the folder Workbarn itself uses', () => {
    const { root, service, spawn } = setup();
    const before = process.env.CLAUDE_CONFIG_DIR;
    const own = path.join(root, 'data', 'cli-home', 'claude');
    process.env.CLAUDE_CONFIG_DIR = own;
    try {
      service.loginMain('claude');
      const [, args, options] = spawn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }];
      expect(args[3]).toMatch(/'.+claude(\.exe)?' auth login""$/);
      // Not the user's own ~/.claude: a login there is never read while Workbarn's folder is in use.
      expect(options.env.CLAUDE_CONFIG_DIR).toBe(own);
      expect(options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('lists its account folders with their CLI, and nothing else', () => {
    const { service, root } = setup();
    try {
      expect(service.list()).toEqual([]);
      const claude = service.prepare('claude');
      const codex = service.prepare('codex');
      fs.mkdirSync(path.join(service.root, 'notes'));
      fs.writeFileSync(path.join(service.root, 'claude-file.txt'), '');
      expect(service.list().toSorted((a, b) => a.engine.localeCompare(b.engine))).toEqual([
        { engine: 'claude', ...claude },
        { engine: 'codex', ...codex },
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('only ever touches its own account folders', () => {
    const { root, service } = setup();
    try {
      const { dir } = service.prepare('claude');
      for (const outside of [root, service.root, path.join(service.root, '..', 'home'), path.join(dir, 'nested')]) {
        expect(() => service.remove(outside)).toThrow('Not a Workbarn account folder.');
        expect(() => service.login('claude', outside)).toThrow('Not a Workbarn account folder.');
      }
      expect(fs.existsSync(path.join(root, 'home', '.claude', '.credentials.json'))).toBe(true);
      service.remove(dir);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('usage of an extra account', () => {
  it('runs the same CLI calls with the account folder and caches per account', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-usage-'));
    const run = vi.fn(async (_command: string, args: string[]) =>
      args[0] === 'auth'
        ? JSON.stringify({ loggedIn: true, email: 'two@example.com' })
        : JSON.stringify({ result: 'Current session: 100% used · resets 3pm' })
    );
    const rpc = vi.fn(async () => [{ account: { type: 'chatgpt', email: 'c2@example.com' } }, {}]);
    try {
      const usage = new UsageService(dir, { run, rpc, antigravityCli: () => null });
      const claude = await usage.readAccount('claude', 'CLAUDE_CONFIG_DIR', 'D:/acc/claude-2');
      expect(claude).toMatchObject({ loggedIn: true, email: 'two@example.com' });
      expect(claude.windows[0]).toMatchObject({ kind: 'session', usedPercent: 100 });
      const env = (run.mock.calls[0] as unknown as [string, string[], string, { env: NodeJS.ProcessEnv }])[3].env;
      expect(env.CLAUDE_CONFIG_DIR).toBe('D:/acc/claude-2');
      await usage.readAccount('claude', 'CLAUDE_CONFIG_DIR', 'D:/acc/claude-2');
      expect(run).toHaveBeenCalledTimes(2);

      const codex = await usage.readAccount('codex', 'CODEX_HOME', 'D:/acc/codex-2');
      expect(codex).toMatchObject({ loggedIn: true, email: 'c2@example.com' });
      expect((rpc.mock.calls[0] as unknown as [string, unknown[], NodeJS.ProcessEnv])[2].CODEX_HOME).toBe(
        'D:/acc/codex-2'
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a signed-out account', () => {
  const script = 'console.log(JSON.stringify({ loggedIn: false })); process.exit(1)';

  it('reads a status command that prints its answer and exits 1, without changing the default', async () => {
    const cwd = os.tmpdir();
    await expect(runCommand(process.execPath, ['-e', script], cwd, { okExitCodes: [1] })).resolves.toContain(
      '"loggedIn":false'
    );
    await expect(runCommand(process.execPath, ['-e', script], cwd)).rejects.toThrow(/exited 1/);
    await expect(runCommand(process.execPath, ['-e', 'process.exit(2)'], cwd, { okExitCodes: [1] })).rejects.toThrow(
      /exited 2/
    );
  });

  it('shows "not signed in" instead of an error', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-usage-'));
    const run = vi.fn(async (command: string, args: string[], cwd: string, options?: { okExitCodes?: number[] }) => {
      expect(options?.okExitCodes).toEqual([1]);
      return runCommand(process.execPath, ['-e', script], cwd, options);
    });
    try {
      const usage = await new UsageService(dir, { run: run as never, rpc: vi.fn() }).readAccount(
        'claude',
        'CLAUDE_CONFIG_DIR',
        'D:/acc/claude-2'
      );
      expect(usage).toMatchObject({ loggedIn: false, error: null, windows: [] });
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the built-in Cursor agent is shown as Grok Build', () => {
  const row = (name: string, backend: string | undefined, agentSource: 'builtin' | 'custom', source = 'generated') =>
    ({
      name,
      name_i18n: { 'zh-CN': name },
      source,
      agent: { type: 'acp', source: agentSource, acp_backend: backend },
    }) as never;

  it('renames only the built-in Cursor row and drops its translated names', () => {
    const [cursor, claude, custom, preset] = withAgentDisplayNames([
      row('Cursor', 'cursor', 'builtin'),
      row('Claude Code', 'claude', 'builtin'),
      row('My Cursor', 'cursor', 'custom'),
      row('Cursor helper', 'cursor', 'builtin', 'builtin'),
    ]) as Array<{ name: string; name_i18n: Record<string, string> }>;
    expect(cursor).toMatchObject({ name: CURSOR_DISPLAY_NAME, name_i18n: {} });
    expect(claude).toMatchObject({ name: 'Claude Code', name_i18n: { 'zh-CN': 'Claude Code' } });
    // A user's own agent and an assistant built on Cursor keep the names they were given.
    expect(custom.name).toBe('My Cursor');
    expect(preset.name).toBe('Cursor helper');
  });

  it('shows the built-in Antigravity agent as Gemini', () => {
    const [gemini, own] = withAgentDisplayNames([
      row('Antigravity', 'antigravity', 'builtin'),
      row('My Antigravity', 'antigravity', 'custom'),
    ]) as Array<{ name: string }>;
    expect(gemini.name).toBe(GEMINI_DISPLAY_NAME);
    expect(own.name).toBe('My Antigravity');
    expect(agentDisplayName('Antigravity', 'antigravity', 'builtin')).toBe('Gemini');
  });

  it('names agent-management rows the same way', () => {
    expect(agentDisplayName('Cursor', 'cursor', 'builtin')).toBe('Grok Build（Cursor）');
    expect(agentDisplayName('Grok Build', 'grok', 'builtin')).toBe('Grok Build');
    expect(agentDisplayName('Cursor', undefined, 'custom')).toBe('Cursor');
  });
});
