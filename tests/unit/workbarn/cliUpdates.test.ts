import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addedModels,
  CLI_CHECK_EVERY_MS,
  CliUpdateService,
  compareVersions,
  parseCatalogModels,
  parseClaudeInitModels,
  parseCodexModels,
  parseVersion,
} from '@/process/services/workbarn/updates/CliUpdateService';
import {
  parseClaudeAccount,
  parseClaudeUsage,
  parseCodexAccount,
  parseCodexRateLimits,
  cliEnv,
  parseCursorAbout,
  parseAntigravityAccount,
  parseAntigravityUsage,
  readGeminiAccount,
  UsageService,
  CLAUDE_USAGE_ARGS,
  USAGE_MAX_WAIT_MS,
  USAGE_REFRESH_MS,
  mergeUsage,
} from '@/process/services/workbarn/updates/UsageService';

const CODEX_MODELS = JSON.stringify({
  models: [
    { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide', priority: 0 },
    {
      slug: 'gpt-6-luna',
      display_name: 'GPT-6-Luna',
      visibility: 'list',
      priority: 4,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'max' }],
    },
    {
      slug: 'gpt-6.1-sol',
      display_name: 'GPT-6.1-Sol',
      visibility: 'list',
      priority: 1,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }],
    },
  ],
});

let dir: string;
let versions: Record<string, string>;
let latest: Record<string, string>;
let run: ReturnType<typeof vi.fn>;
let fetch: ReturnType<typeof vi.fn>;
const now = new Date('2026-10-15T17:00:00.000Z');

const json = (value: unknown, ok = true): Response =>
  ({ ok, status: ok ? 200 : 500, json: async () => value }) as unknown as Response;

const service = (): CliUpdateService =>
  new CliUpdateService(path.join(dir, 'state'), {
    run: run as never,
    fetch: fetch as never,
    now: () => now,
    backendPort: () => 4321,
  });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-cli-'));
  for (const name of ['claude.exe', 'codex.exe']) fs.writeFileSync(path.join(dir, name), '');
  vi.stubEnv('CLAUDE_CLI_PATH', path.join(dir, 'claude.exe'));
  vi.stubEnv('WORKBARN_CODEX_CLI', path.join(dir, 'codex.exe'));
  versions = { 'claude.exe': '2.1.300', 'codex.exe': '0.162.1' };
  latest = { '@anthropic-ai/claude-code': '2.1.301', '@openai/codex': '0.162.1' };
  run = vi.fn(async (command: string, args: string[]) => {
    const name = path.basename(command);
    if (args[0] === '--version')
      return name === 'codex.exe' ? `codex-cli ${versions[name]}` : `${versions[name]} (Claude Code)`;
    if (args[0] === 'update') {
      versions[name] = latest[name === 'codex.exe' ? '@openai/codex' : '@anthropic-ai/claude-code'];
      return 'updated';
    }
    if (args.join(' ') === 'debug models') return CODEX_MODELS;
    throw new Error('unexpected command ' + args.join(' '));
  });
  fetch = vi.fn(async (url: string) => {
    const registry = /registry\.npmjs\.org\/(.+)\/latest$/.exec(url);
    if (registry) return json({ version: latest[registry[1]] });
    if (url.endsWith('/api/agents/management'))
      return json({
        data: [
          {
            backend: 'claude',
            agent_source: 'builtin',
            available_models: { available_models: [{ id: 'opus', label: 'Opus' }] },
          },
        ],
      });
    throw new Error('unexpected fetch ' + url);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('CLI version helpers', () => {
  it('parses versions from both CLIs and orders releases', () => {
    expect(parseVersion('codex-cli 0.162.1')).toBe('0.162.1');
    expect(parseVersion('2.1.301 (Claude Code)')).toBe('2.1.301');
    expect(parseVersion('no version')).toBeNull();
    expect(compareVersions('0.162.1', '0.146.0')).toBeGreaterThan(0);
    expect(compareVersions('0.162.0-alpha.17.2', '0.162.0')).toBeLessThan(0);
    expect(compareVersions('2.1.301', '2.1.301')).toBe(0);
  });
  it('keeps only visible Codex models in CLI priority order', () => {
    expect(parseCodexModels(CODEX_MODELS)).toEqual([
      { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', efforts: ['low', 'ultra'] },
      { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'max'] },
    ]);
  });
  it('reads catalog models from string or nested payloads', () => {
    const agents = [{ backend: 'claude', available_models: JSON.stringify([{ id: 'sonnet' }]) }];
    expect(parseCatalogModels(agents, 'claude')).toEqual([{ id: 'sonnet', label: 'sonnet', efforts: [] }]);
    expect(parseCatalogModels([{ backend: 'claude', available_models: 'bad' }], 'claude')).toEqual([]);
  });
});

describe('hourly CLI update check', () => {
  it('updates an outdated CLI with its official updater and records models', async () => {
    const state = await service().check('schedule');
    const updates = run.mock.calls.filter(([, args]) => args[0] === 'update');
    expect(updates).toHaveLength(1);
    expect(path.basename(updates[0][0])).toBe('claude.exe');
    expect(state.targets.claude).toMatchObject({ current: '2.1.301', latest: '2.1.301', status: 'updated' });
    expect(state.targets.claude.history[0]).toMatchObject({
      from: '2.1.300',
      to: '2.1.301',
      ok: true,
      trigger: 'schedule',
    });
    expect(state.targets.claude.models.map((row) => row.id)).toEqual(['opus']);
    expect(state.targets.codex).toMatchObject({ current: '0.162.1', status: 'current' });
    expect(state.targets.codex.models.map((row) => row.id)).toEqual(['gpt-6.1-sol', 'gpt-6-luna']);
    // WorkbarnCore has no catalog refresh route; nothing calls it.
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/agents/refresh'), expect.anything());
    expect(CLI_CHECK_EVERY_MS).toBe(60 * 60 * 1000);
    expect(state.nextCheck).toBe('2026-10-15T18:00:00.000Z');
    expect(service().due()).toBe(false);
  });
  it('does not wait for the next-day time an older, daily-checking release saved', async () => {
    await service().check('schedule');
    const file = path.join(dir, 'state', 'cli-updates.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const write = (lastCheck: string) =>
      fs.writeFileSync(file, JSON.stringify({ ...saved, lastCheck, nextCheck: '2026-10-16T15:00:00.000Z' }));
    write('2026-10-15T15:00:00.000Z');
    expect(service().due()).toBe(true);
    write('2026-10-15T16:30:00.000Z');
    expect(service().due()).toBe(false);
  });
  it('checks once an hour while running, not every second hour', async () => {
    vi.useFakeTimers({ now });
    try {
      const running = new CliUpdateService(path.join(dir, 'state'), {
        run: run as never,
        fetch: fetch as never,
        now: () => new Date(),
        backendPort: () => 4321,
      });
      const at: number[] = [];
      vi.spyOn(running, 'check').mockImplementation(async () => {
        // The check itself takes 20 seconds, so its next due time falls just after a full hour.
        const done = new Date(Date.now() + 20_000);
        at.push(Math.round((Date.now() - now.getTime()) / 60_000));
        const state = running.read();
        fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'state', 'cli-updates.json'),
          JSON.stringify({
            ...state,
            lastCheck: done.toISOString(),
            nextCheck: new Date(done.getTime() + CLI_CHECK_EVERY_MS).toISOString(),
          })
        );
        return state;
      });
      const stop = running.start();
      await vi.advanceTimersByTimeAsync(4 * CLI_CHECK_EVERY_MS);
      stop();
      expect(at).toEqual([1, 65, 130, 195]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('only reports a newer release when automatic updates are off', async () => {
    service().setAutoUpdate(false);
    const state = await service().check('manual');
    expect(run.mock.calls.some(([, args]) => args[0] === 'update')).toBe(false);
    expect(state.targets.claude.status).toBe('available');
    expect(state.autoUpdate).toBe(false);
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/agents/refresh'), expect.anything());
  });
  it('isolates a failed update from the other CLI and retries on the next check', async () => {
    latest['@openai/codex'] = '0.163.0';
    run.mockImplementation(async (command: string, args: string[]) => {
      const name = path.basename(command);
      if (args[0] === '--version') return `${versions[name]}`;
      if (args[0] === 'update' && name === 'codex.exe') throw new Error('codex.exe exited 1: file in use');
      if (args[0] === 'update') {
        versions[name] = '2.1.301';
        return '';
      }
      return CODEX_MODELS;
    });
    const state = await service().check('manual');
    expect(state.targets.codex.status).toBe('failed');
    expect(state.targets.codex.error).toContain('file in use');
    expect(state.targets.codex.history[0]).toMatchObject({ ok: false, from: '0.162.1' });
    expect(state.targets.codex.models).toHaveLength(2);
    expect(state.targets.claude.status).toBe('updated');
  });
  it('fails verification when the updater leaves the version unchanged', async () => {
    run.mockImplementation(async (command: string, args: string[]) =>
      args[0] === 'debug' ? CODEX_MODELS : args[0] === 'update' ? '' : versions[path.basename(command)]
    );
    const state = await service().check('manual');
    expect(state.targets.claude.status).toBe('failed');
    expect(state.targets.claude.error).toContain('version did not change');
  });
  it('reports a missing executable without touching the other CLI', async () => {
    fs.rmSync(path.join(dir, 'claude.exe'));
    const state = await service().check('manual');
    expect(state.targets.claude.status).toBe('failed');
    expect(state.targets.claude.error).toContain('not found');
    expect(state.targets.codex.status).toBe('current');
  });
  it('shares one in-flight check between concurrent callers', async () => {
    const cli = service();
    const [first, second] = await Promise.all([cli.check('manual'), cli.check('schedule')]);
    expect(first).toEqual(second);
    expect(run.mock.calls.filter(([, args]) => args[0] === 'update')).toHaveLength(1);
  });
  it('rejects a non-boolean automatic update setting', () => {
    expect(() => service().setAutoUpdate('yes' as never)).toThrow('Invalid CLI update setting.');
  });
});

/** Claude Code's stream-json answer to `initialize`, as 2.1.354 prints it (trimmed). */
const claudeInit = (models: Array<[string, string]>): string =>
  JSON.stringify({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'workbarn-models',
      response: {
        models: models.map(([value, displayName]) => ({
          value,
          displayName,
          supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
        })),
      },
    },
  }) + '\n';
const MODELS_55: Array<[string, string]> = [
  ['default', 'Default (recommended)'],
  ['opus', 'Opus 5.5'],
  ['sonnet', 'Sonnet 5.5'],
  ['haiku', 'Haiku 5.5'],
];
const MODELS_56: Array<[string, string]> = [
  ['default', 'Default (recommended)'],
  ['opus', 'Opus 5.6'],
  ['claude-opus-5-5', 'Opus 5.5'],
  ['sonnet', 'Sonnet 5.6'],
  ['claude-sonnet-5-5', 'Sonnet 5.5'],
  ['haiku', 'Haiku 5.5'],
];

describe('new models reach Workbarn without waiting for a conversation', () => {
  it('reads the model list from the initialize answer and skips other lines', () => {
    const output = '{"type":"system","subtype":"warning"}\nnot json\n' + claudeInit(MODELS_56);
    const models = parseClaudeInitModels(output);
    expect(models.map((row) => row.id)).toEqual([
      'default',
      'opus',
      'claude-opus-5-5',
      'sonnet',
      'claude-sonnet-5-5',
      'haiku',
    ]);
    expect(models[1]).toEqual({ id: 'opus', label: 'Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] });
    expect(parseClaudeInitModels('{"type":"result"}\n')).toEqual([]);
  });

  it('finds new models by name, so an alias moving to a newer model counts, and not on the first list', () => {
    const before = parseClaudeInitModels(claudeInit(MODELS_55));
    const after = parseClaudeInitModels(claudeInit(MODELS_56));
    expect(addedModels(before, after).map((row) => row.label)).toEqual(['Opus 5.6', 'Sonnet 5.6']);
    expect(addedModels(after, after)).toEqual([]);
    expect(addedModels([], after)).toEqual([]);
    // `default` only names another entry; it is never reported.
    expect(addedModels(before, [{ id: 'default', label: 'Default · Opus 5.6', efforts: [] }])).toEqual([]);
  });

  it('asks Claude Code itself after an update, saves and announces the new models once', async () => {
    let claudeList = MODELS_55;
    const base = run.getMockImplementation()!;
    run.mockImplementation(async (command: string, args: string[], cwd: string, options?: { input?: string }) => {
      if (path.basename(command) === 'claude.exe' && args[0] === '--print') {
        expect(args).toEqual([
          '--print',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
        ]);
        expect(JSON.parse(options!.input!)).toMatchObject({
          type: 'control_request',
          request: { subtype: 'initialize' },
        });
        return claudeInit(claudeList);
      }
      return base(command, args, cwd, options);
    });
    const notices: Array<[string, string[]]> = [];
    const cli = service();
    cli.onNewModels = (engine, models) => notices.push([engine, models.map((row) => row.label)]);

    // First check: the list is new to Workbarn, nothing is announced; the CLI's list wins over the catalog.
    let state = await cli.check('startup');
    expect(state.targets.claude.models.map((row) => row.label)).toEqual([
      'Default (recommended)',
      'Opus 5.5',
      'Sonnet 5.5',
      'Haiku 5.5',
    ]);
    expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/api/agents/management'), expect.anything());
    expect(notices).toEqual([]);

    // A release adds Opus 5.6 and Sonnet 5.6: the next check sees them at once.
    latest['@anthropic-ai/claude-code'] = '2.1.354';
    claudeList = MODELS_56;
    state = await cli.check('schedule');
    expect(state.targets.claude.current).toBe('2.1.354');
    expect(state.targets.claude.newModels?.map((row) => row.label)).toEqual(['Opus 5.6', 'Sonnet 5.6']);
    expect(state.targets.claude.newModelsAt).toBe(now.toISOString());
    expect(notices).toEqual([['claude', ['Opus 5.6', 'Sonnet 5.6']]]);

    // Nothing new on the next check: no second notice, and the card still shows what arrived last.
    state = await cli.check('schedule');
    expect(notices).toHaveLength(1);
    expect(state.targets.claude.newModels?.map((row) => row.label)).toEqual(['Opus 5.6', 'Sonnet 5.6']);
  });

  it('falls back to the conversation catalog when Claude Code cannot be asked, and a failing notice does not fail the check', async () => {
    const cli = service();
    const notice = vi.fn(() => {
      throw new Error('notification failed');
    });
    cli.onNewModels = notice;
    let state = await cli.check('manual');
    expect(state.targets.claude.models.map((row) => row.id)).toEqual(['opus']);
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/api/agents/management'), expect.anything());
    const base = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url: string) =>
      url.endsWith('/api/agents/management')
        ? json({
            data: [
              {
                backend: 'claude',
                agent_source: 'builtin',
                available_models: [
                  { id: 'opus', label: 'Opus' },
                  { id: 'fable', label: 'Fable' },
                ],
              },
            ],
          })
        : base(url)
    );
    state = await cli.check('manual');
    expect(notice).toHaveBeenCalledWith('claude', [{ id: 'fable', label: 'Fable', efforts: [] }]);
    expect(state.targets.claude.newModels?.map((row) => row.id)).toEqual(['fable']);
    expect(state.lastCheck).toBe(now.toISOString());
  });
});

describe('CLI usage and accounts', () => {
  const CLAUDE_USAGE = [
    'You are currently using your subscription to power your Claude Code usage',
    '',
    'Current session: 20% used · resets Oct 18, 3:40pm (America/Los_Angeles)',
    'Current week (all models): 86% used · resets Oct 19, 5am (America/Los_Angeles)',
    'Current week (Fable): 7% used',
    '  89% of your usage came from subagent-heavy sessions',
  ].join('\n');
  const CODEX_LIMITS = {
    rateLimitsByLimitId: {
      codex: {
        limitId: 'codex',
        primary: { usedPercent: 6, windowDurationMins: 10080, resetsAt: 1792882224 },
        secondary: { usedPercent: 40, windowDurationMins: 300, resetsAt: null },
        credits: { hasCredits: true, unlimited: false, balance: '62500.0000000000' },
      },
      spark: { limitId: 'spark', limitName: 'GPT-Spark', primary: { usedPercent: 12, windowDurationMins: 10080 } },
    },
  };

  it('parses Claude account status without the organization id', () => {
    expect(
      parseClaudeAccount(
        JSON.stringify({
          loggedIn: true,
          authMethod: 'claude.ai',
          email: 'me@example.com',
          orgId: 'secret-org-id',
          orgName: 'Example',
          subscriptionType: 'max',
        })
      )
    ).toEqual({ loggedIn: true, email: 'me@example.com', plan: 'max', method: 'claude.ai', organization: 'Example' });
  });

  it('keeps the weekly line when Claude /usage adds the day of the week', () => {
    const text = [
      'Current week (all models): 91% used · day 5 of 7 · resets Dec 14, 4am (America/Los_Angeles)',
      'Current week (Fable): 39% used · resets Dec 14, 4am (America/Los_Angeles)',
    ].join('\n');
    expect(parseClaudeUsage(text)).toEqual([
      {
        kind: 'week',
        label: 'Current week (all models)',
        usedPercent: 91,
        resetsAt: null,
        resetsText: 'Dec 14, 4am (America/Los_Angeles)',
      },
      {
        kind: 'weekModel',
        label: 'Current week (Fable)',
        model: 'Fable',
        usedPercent: 39,
        resetsAt: null,
        resetsText: 'Dec 14, 4am (America/Los_Angeles)',
      },
    ]);
  });

  it('parses the windows of Claude /usage and ignores the explanation lines', () => {
    expect(parseClaudeUsage(CLAUDE_USAGE)).toEqual([
      {
        kind: 'session',
        label: 'Current session',
        usedPercent: 20,
        resetsAt: null,
        resetsText: 'Oct 18, 3:40pm (America/Los_Angeles)',
      },
      {
        kind: 'week',
        label: 'Current week (all models)',
        usedPercent: 86,
        resetsAt: null,
        resetsText: 'Oct 19, 5am (America/Los_Angeles)',
      },
      { kind: 'weekModel', label: 'Current week (Fable)', model: 'Fable', usedPercent: 7, resetsAt: null },
    ]);
  });

  it('parses Codex account, windows, extra limits and credits without routing ids', () => {
    expect(
      parseCodexAccount({
        account: { type: 'chatgpt', email: 'me@example.com', planType: 'pro' },
        workspaceRouting: { chatgptAccountId: 'secret' },
      })
    ).toEqual({ loggedIn: true, email: 'me@example.com', plan: 'pro', method: 'chatgpt' });
    expect(parseCodexAccount({ account: null }).loggedIn).toBe(false);
    const { windows, credits } = parseCodexRateLimits(CODEX_LIMITS);
    expect(windows).toEqual([
      { kind: 'week', label: '', minutes: 10080, usedPercent: 6, resetsAt: new Date(1792882224000).toISOString() },
      { kind: 'session', label: '', minutes: 300, usedPercent: 40, resetsAt: null },
      { kind: 'window', label: 'GPT-Spark', minutes: 10080, usedPercent: 12, resetsAt: null },
    ]);
    expect(credits).toEqual({ balance: '62500.0000000000', unlimited: false });
  });

  it('reads both CLIs, then answers from what it has and keeps one failure from hiding the other', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-usage-'));
    let now = new Date('2026-10-18T12:00:00Z');
    const run = vi.fn(async (_command: string, args: string[]) =>
      args[0] === 'auth'
        ? JSON.stringify({ loggedIn: true, email: 'me@example.com', subscriptionType: 'max' })
        : JSON.stringify({ type: 'result', result: CLAUDE_USAGE })
    );
    const rpc = vi.fn(async () => {
      throw new Error('Codex app-server timed out.');
    });
    try {
      const usage = new UsageService(dir, { run, rpc, now: () => now, antigravityCli: () => null });
      const first = await usage.read();
      expect(first.claude).toMatchObject({ loggedIn: true, plan: 'max', error: null });
      expect(first.claude.windows).toHaveLength(3);
      // The local /usage command only, and without starting the user's MCP servers or hooks every few minutes.
      expect(run.mock.calls[1][1]).toBe(CLAUDE_USAGE_ARGS);
      expect(CLAUDE_USAGE_ARGS.slice(0, 2)).toEqual(['-p', '/usage']);
      expect(CLAUDE_USAGE_ARGS).toEqual(
        expect.arrayContaining(['--strict-mcp-config', '{"mcpServers":{}}', '{"disableAllHooks":true}'])
      );
      expect(run.mock.calls[1][2]).toBe(path.join(dir, 'usage-scratch'));
      expect(first.codex).toMatchObject({ loggedIn: false, error: 'Codex app-server timed out.' });
      await usage.read();
      expect(run).toHaveBeenCalledTimes(2);
      now = new Date('2026-10-18T12:00:30Z');
      await usage.read(true);
      expect(run).toHaveBeenCalledTimes(4);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips the /usage call when Claude Code is not signed in', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-usage-'));
    const run = vi.fn(async () => JSON.stringify({ loggedIn: false }));
    const rpc = vi.fn(async () => [{ account: null }, {}]);
    try {
      const state = await new UsageService(dir, { run, rpc, antigravityCli: () => null }).read();
      expect(run).toHaveBeenCalledTimes(1);
      expect(state.claude.loggedIn).toBe(false);
      expect(state.codex).toMatchObject({ loggedIn: false, windows: [], error: null });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('usage kept up to date in the background', () => {
  let dir = '';
  let now = 0;
  let percent = 10;
  let claudeFails = false;
  const run = vi.fn(async (_command: string, args: string[], _cwd: string, _options?: { env?: NodeJS.ProcessEnv }) => {
    if (args[0] === 'auth') return JSON.stringify({ loggedIn: true, email: 'me@example.com' });
    if (claudeFails) throw new Error('usage is busy');
    return JSON.stringify({ result: `Current week (all models): ${percent}% used` });
  });
  const rpc = vi.fn(async () => [
    { account: { email: 'c@example.com', type: 'chatgpt' } },
    { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } },
  ]);
  const service = (): UsageService =>
    new UsageService(dir, { run, rpc, now: () => new Date(now), antigravityCli: () => null });
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));
  const week = async (usage: UsageService): Promise<number> => (await usage.read()).claude.windows[0].usedPercent;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-usage-'));
    now = Date.parse('2026-12-01T12:00:00Z');
    percent = 10;
    claudeFails = false;
    run.mockClear();
    rpc.mockClear();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('answers with the old numbers at once and reads the new ones behind them', async () => {
    const usage = service();
    await usage.read();
    percent = 30;
    now += USAGE_REFRESH_MS - 1;
    expect(await week(usage)).toBe(10);
    expect(rpc).toHaveBeenCalledTimes(1);
    now += 1;
    expect(await week(usage)).toBe(10);
    await settle();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(await week(usage)).toBe(30);
  });

  it('shows what was last read right after a restart, without asking the CLIs', async () => {
    await service().read();
    run.mockClear();
    rpc.mockClear();
    const again = await service().read();
    expect([again.claude.windows[0].usedPercent, again.codex.windows[0].usedPercent]).toEqual([10, 5]);
    expect([run.mock.calls.length, rpc.mock.calls.length]).toEqual([0, 0]);
  });

  it('reads everything again when the saved file is damaged', async () => {
    fs.writeFileSync(path.join(dir, 'usage-cache.json'), '{"logins":{"claude":{"usage":null,"at":1},');
    expect(await week(service())).toBe(10);
  });

  it('asks again at once on refresh, and only once for readers that ask together', async () => {
    const usage = service();
    await usage.read();
    percent = 55;
    const [first, second] = await Promise.all([usage.read(true), usage.read(true)]);
    expect([first.claude.windows[0].usedPercent, second.claude.windows[0].usedPercent]).toEqual([55, 55]);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('keeps the last numbers with their own time when a read fails, and asks less often while it keeps failing', async () => {
    const usage = service();
    const good = await usage.read();
    claudeFails = true;
    const asked = (): number => run.mock.calls.filter(([, args]) => args[0] === '-p').length;
    const waits: number[] = [];
    let last = now;
    for (let minute = 0; minute < 120; minute += 1) {
      now += 60_000;
      const before = asked();
      // eslint-disable-next-line no-await-in-loop
      await usage.refreshDue([]);
      if (asked() > before) {
        waits.push(now - last);
        last = now;
      }
    }
    expect(waits.slice(0, 5)).toEqual([
      USAGE_REFRESH_MS,
      2 * USAGE_REFRESH_MS,
      4 * USAGE_REFRESH_MS,
      USAGE_MAX_WAIT_MS,
      USAGE_MAX_WAIT_MS,
    ]);
    const shown = (await usage.read()).claude;
    expect(shown).toMatchObject({ error: 'usage is busy', checkedAt: good.claude.checkedAt });
    expect(shown.windows).toEqual(good.claude.windows);
    // The other login is not slowed down by this one.
    expect(rpc.mock.calls.length).toBeGreaterThan(20);

    claudeFails = false;
    percent = 70;
    expect((await usage.read(true)).claude).toMatchObject({ error: null, windows: [{ usedPercent: 70 }] });
  });

  it('keeps extra accounts up to date in their own folder, and forgets the ones that are gone', async () => {
    const usage = service();
    const account = {
      engine: 'claude' as const,
      envName: 'CLAUDE_CONFIG_DIR',
      dir: path.join(dir, 'accounts', 'claude-a'),
    };
    await usage.refreshDue([account]);
    expect(run.mock.calls.filter(([, , , options]) => options?.env?.CLAUDE_CONFIG_DIR === account.dir)).toHaveLength(2);
    run.mockClear();
    // The page asks for the same folder written differently: no second read on Windows.
    const asked = process.platform === 'win32' ? account.dir.toUpperCase() : account.dir;
    expect((await usage.readAccount('claude', account.envName, asked)).windows[0].usedPercent).toBe(10);
    expect(run).not.toHaveBeenCalled();
    await usage.refreshDue([]);
    expect(fs.readFileSync(path.join(dir, 'usage-cache.json'), 'utf8')).not.toContain('claude-a');
  });

  it('reads by itself soon after the start and stops when told to', async () => {
    vi.useFakeTimers();
    try {
      const stop = service().start(() => []);
      await vi.advanceTimersByTimeAsync(21_000);
      expect(rpc).toHaveBeenCalledTimes(1);
      stop();
      now += USAGE_REFRESH_MS * 3;
      await vi.advanceTimersByTimeAsync(USAGE_REFRESH_MS);
      expect(rpc).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never shows one account’s numbers for another, and follows a sign-out', async () => {
    const { claude } = await service().read();
    const other = { ...claude, email: 'other@example.com', windows: [], error: 'busy' };
    expect(mergeUsage(claude, other)).toBe(other);
    const signedOut = { ...claude, loggedIn: false, email: null, windows: [] };
    expect(mergeUsage(claude, signedOut)).toBe(signedOut);
    expect(mergeUsage(claude, { ...claude, windows: [] })).toMatchObject({
      windows: claude.windows,
      error: expect.stringContaining('without any limits'),
    });
  });
});

describe('Antigravity (Gemini) on the usage page', () => {
  // Captured from agy 1.6.4 (descriptions left out).
  const usageJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-31T06:58:21Z' },
              {
                id: 'gemini-5h',
                window: '5h',
                remaining_fraction: 0.9993800520896912,
                reset_time: '2026-12-24T11:58:21Z',
              },
            ],
          },
          { name: 'Claude and GPT models', buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 1 }] },
        ],
      },
    },
  });

  it('reads the account and turns what remains into what is used', () => {
    expect(parseAntigravityAccount('Signed in as me@gmail.com (Google OAuth).\n')).toEqual({
      loggedIn: true,
      email: 'me@gmail.com',
      method: 'Google OAuth',
    });
    expect(parseAntigravityAccount("Error: not signed in; run 'agy login' to sign in").loggedIn).toBe(false);
    expect(parseAntigravityUsage(usageJson)).toEqual([
      { kind: 'session', label: '', minutes: 300, usedPercent: 0.1, resetsAt: '2026-12-24T11:58:21Z' },
      { kind: 'week', label: '', minutes: 10080, usedPercent: 25, resetsAt: '2026-12-31T06:58:21Z' },
      { kind: 'window', label: 'Claude and GPT models · 7 d', minutes: 10080, usedPercent: 0, resetsAt: null },
    ]);
    expect(parseAntigravityUsage('{}')).toEqual([]);
  });

  it('asks an installed Antigravity CLI and does not ask for limits while signed out', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-agy-usage-'));
    let status = 'Signed in as me@gmail.com (Google OAuth).';
    const run = vi.fn(async (_command: string, args: string[]) => (args[0] === 'usage' ? usageJson : status));
    const rpc = vi.fn(async (): Promise<unknown[]> => [{}, {}]);
    try {
      const service = new UsageService(dir, { run, rpc, antigravityCli: () => 'agy', cursorLauncher: () => null });
      expect((await service.read()).gemini).toMatchObject({ loggedIn: true, email: 'me@gmail.com', error: null });
      expect((await service.read()).gemini?.windows).toHaveLength(3);
      status = 'not signed in';
      run.mockClear();
      expect((await service.read(true)).gemini).toMatchObject({ loggedIn: false, windows: [] });
      expect(run.mock.calls.filter(([, args]) => args[0] === 'usage')).toHaveLength(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Gemini CLI account on the usage page', () => {
  const settings = (selectedType: string): string => JSON.stringify({ security: { auth: { selectedType } } });
  const signedIn = { settings: settings('oauth-personal'), accounts: JSON.stringify({ active: 'me@gmail.com' }) };

  it('reads the signed-in Google account and marks limits as interactive-only', () => {
    expect(readGeminiAccount({ ...signedIn, hasOauthCreds: true }, {})).toEqual({
      loggedIn: true,
      email: 'me@gmail.com',
      method: 'Google',
      limitsInteractiveOnly: true,
    });
  });

  it('is signed out when the Google login has no stored credentials or no active account', () => {
    expect(readGeminiAccount({ ...signedIn, hasOauthCreds: false }, {}).loggedIn).toBe(false);
    expect(readGeminiAccount({ ...signedIn, accounts: '{"active":null}', hasOauthCreds: true }, {}).loggedIn).toBe(
      false
    );
  });

  it('uses the API key environment for key sign-in and tolerates missing or broken files', () => {
    const apiKey = { settings: settings('gemini-api-key'), accounts: null, hasOauthCreds: false };
    expect(readGeminiAccount(apiKey, { GEMINI_API_KEY: 'k' })).toMatchObject({
      loggedIn: true,
      email: null,
      method: 'Gemini API key',
    });
    expect(readGeminiAccount(apiKey, {}).loggedIn).toBe(false);
    expect(readGeminiAccount({ settings: '{not json', accounts: null, hasOauthCreds: false }, {})).toEqual({
      loggedIn: false,
      email: null,
      method: null,
      limitsInteractiveOnly: true,
    });
  });

  it('reads Gemini from its home folder without starting it or opening its credential file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-usage-'));
    const home = path.join(dir, 'home');
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
    fs.writeFileSync(path.join(home, '.gemini', 'settings.json'), signedIn.settings);
    fs.writeFileSync(path.join(home, '.gemini', 'google_accounts.json'), signedIn.accounts);
    fs.writeFileSync(path.join(home, '.gemini', 'oauth_creds.json'), '{"refresh_token":"secret"}');
    const run = vi.fn(async () => JSON.stringify({ loggedIn: false }));
    const rpc = vi.fn(async () => [{ account: null }, {}]);
    const readFile = vi.spyOn(fs, 'readFileSync');
    try {
      const state = await new UsageService(dir, {
        run,
        rpc,
        geminiHome: () => home,
        antigravityCli: () => null,
      }).read();
      expect(state.gemini).toMatchObject({ engine: 'gemini', loggedIn: true, email: 'me@gmail.com', method: 'Google' });
      expect(JSON.stringify(state)).not.toContain('secret');
      expect(readFile.mock.calls.some(([file]) => String(file).endsWith('oauth_creds.json'))).toBe(false);
      // Only the Claude Code status call starts a process; Gemini is read from its files.
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      readFile.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Cursor (Grok Build) account on the usage page', () => {
  const about = JSON.stringify({
    cliVersion: '2026.11.22',
    model: 'Gemini 4 Neon 300K High',
    subscriptionTier: 'Ultra',
    userEmail: 'me@example.com',
    lastRequestId: 'do-not-show',
  });

  it('reads the account, plan and default model, and says the limits are on the website', () => {
    expect(parseCursorAbout('\r\n' + about)).toEqual({
      loggedIn: true,
      email: 'me@example.com',
      plan: 'Ultra',
      model: 'Gemini 4 Neon 300K High',
      limitsOnWeb: 'cursor.com',
    });
    expect(parseCursorAbout(JSON.stringify({ userEmail: 'Not logged in', subscriptionTier: 'Free' }))).toMatchObject({
      loggedIn: false,
      email: null,
      plan: null,
    });
  });

  it('asks the launcher once through the command interpreter, pointed at its own config folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-usage-'));
    const launcher = path.join(dir, 'cursor', 'workbarn-cursor-agent.cmd');
    const run = vi.fn(async (_command: string, args: string[]) =>
      args.includes('about') ? about : JSON.stringify({ loggedIn: false })
    );
    const rpc = vi.fn(async () => [{ account: null }, {}]);
    try {
      const service = new UsageService(dir, {
        run,
        rpc,
        geminiHome: () => dir,
        antigravityCli: () => null,
        cursorLauncher: () => launcher,
      });
      const state = await service.read();
      expect(state.cursor).toMatchObject({ engine: 'cursor', loggedIn: true, plan: 'Ultra', windows: [] });
      expect(JSON.stringify(state)).not.toContain('do-not-show');
      const call = run.mock.calls.find(([, args]) => args.includes('about'))!;
      expect(call[1]).toEqual(['/d', '/c', launcher, 'about', '--format', 'json']);
      expect((call[3] as { env: NodeJS.ProcessEnv }).env.CURSOR_CONFIG_DIR).toBe(path.dirname(launcher));
      // The packaged app's own switches are not passed on: with PREBUILDS_ONLY the Cursor CLI does not start.
      vi.stubEnv('PREBUILDS_ONLY', '1');
      vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
      try {
        const env = cliEnv({ CURSOR_CONFIG_DIR: 'x' });
        expect(env.PREBUILDS_ONLY).toBeUndefined();
        expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
        expect(env.CURSOR_CONFIG_DIR).toBe('x');
      } finally {
        vi.unstubAllEnvs();
      }
      // Read again at once: the answer is remembered, the CLI is not asked twice.
      await service.read();
      expect(run.mock.calls.filter(([, args]) => args.includes('about'))).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('has no card when Cursor is not set up, and reports a failed read on the card', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-usage-'));
    const rpc = vi.fn(async () => [{ account: null }, {}]);
    try {
      const none = new UsageService(dir, {
        run: vi.fn(async () => JSON.stringify({ loggedIn: false })),
        rpc,
        geminiHome: () => dir,
        antigravityCli: () => null,
      });
      expect((await none.read()).cursor).toBeUndefined();
      const run = vi.fn(async (_command: string, args: string[]) => {
        if (args.includes('about')) throw new Error('boom');
        return JSON.stringify({ loggedIn: false });
      });
      const failing = new UsageService(dir, {
        run,
        rpc,
        geminiHome: () => dir,
        antigravityCli: () => null,
        cursorLauncher: () => 'x.cmd',
      });
      expect((await failing.read(true)).cursor).toMatchObject({ loggedIn: false, error: 'boom' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
