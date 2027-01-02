import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoRouteRequest, CliUsageState } from '@/common/platformTypes';
import {
  AUTO_BRAIN_SCHEMA,
  AUTO_BRAIN_SYSTEM_PROMPT,
  brainArgs,
  brainInput,
  validateAutoBrainResult,
  validateBrainResult,
  type BrainRequest,
} from '@/process/services/workbarn/updates/routing/brain';
import {
  AUTO_BRAIN_SETTINGS,
  AUTO_KEEP_MAX_CHARS,
  dispatcherSettings,
  isFollowUp,
  isProgressCheck,
  usedPercent,
  wantsImage,
} from '@/process/services/workbarn/updates/routing/autoRules';
import {
  DEFAULT_AUTO_PROFILES,
  DEFAULT_AUTO_SCENARIOS,
  GEMINI_SCENARIOS,
  GROK_SCENARIOS,
  profilesFor,
  loadAutoProfiles,
  scenarioText,
} from '@/process/services/workbarn/updates/routing/autoProfiles';
import { TaskRouter } from '@/process/services/workbarn/updates/routing/TaskRouter';
import { SessionRouter, sessionOptions } from '@/process/services/workbarn/updates/routing/targets';
import {
  MAX_TURN_SETTINGS,
  TurnSettingsStore,
  cleanTurnSetting,
} from '@/process/services/workbarn/updates/routing/turnSettings';

const request = (overrides: Partial<BrainRequest> = {}): BrainRequest => ({
  kind: 'chat',
  engine: 'claude',
  task: 'Translate this sentence into English.',
  models: [
    { value: 'opus', label: 'Opus 5.5' },
    { value: 'sonnet', label: 'Sonnet 5.5', efforts: ['low', 'medium'] },
    { value: 'haiku', label: 'Haiku 5.5' },
  ],
  efforts: ['low', 'medium', 'high', 'xhigh'],
  current: { model: 'opus', effort: 'high' },
  ...overrides,
});
const brainReply = (value: Record<string, unknown>): string =>
  JSON.stringify({ is_error: false, result: '', structured_output: value });

let dir: string;
let run: ReturnType<typeof vi.fn>;
let now: Date;
const router = (): TaskRouter => new TaskRouter(dir, { run: run as never, now: () => now });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-routing-'));
  now = new Date('2026-10-18T12:00:00.000Z');
  run = vi.fn(async () => brainReply({ model: 'haiku', effort: 'low', complexity: 'trivial', reason: '简单翻译' }));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('allocation brain contract', () => {
  it('runs Opus 5.5 at medium as a tool-less, session-less structured call', () => {
    const args = brainArgs({ model: 'opus', effort: 'medium' });
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'opus']);
    expect(args.slice(args.indexOf('--effort'), args.indexOf('--effort') + 2)).toEqual(['--effort', 'medium']);
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).toContain('--no-session-persistence');
    expect(args).toContain('--strict-mcp-config');
    expect(args[args.indexOf('--system-prompt') + 1]).toContain('cheapest model');
  });
  it('keeps the goal and the latest detail of very long tasks', () => {
    const input = JSON.parse(brainInput(request({ task: 'GOAL ' + 'x'.repeat(20000) + ' LATEST' }))) as {
      task: string;
    };
    expect(input.task.length).toBeLessThan(6100);
    expect(input.task.startsWith('GOAL')).toBe(true);
    expect(input.task.endsWith('LATEST')).toBe(true);
  });
  it('accepts only offered values and respects per-model effort lists', () => {
    expect(
      validateBrainResult({ model: 'haiku', effort: 'low', complexity: 'trivial', reason: 'ok' }, request())
    ).toEqual({ model: 'haiku', effort: 'low', complexity: 'trivial', reason: 'ok' });
    // Sonnet only offers low/medium, so "high" is dropped while the model is kept.
    expect(validateBrainResult({ model: 'sonnet', effort: 'high', complexity: 'simple' }, request())).toMatchObject({
      model: 'sonnet',
      effort: undefined,
    });
    // An invented model is ignored; a valid effort alone is still applied.
    expect(validateBrainResult({ model: 'gpt-x', effort: 'medium', complexity: 'odd' }, request())).toMatchObject({
      model: undefined,
      effort: 'medium',
      complexity: 'moderate',
    });
    expect(() => validateBrainResult({ model: 'gpt-x', effort: 'turbo' }, request())).toThrow(/no usable/);
  });
});

describe('TaskRouter', () => {
  it('records each live decision with the previous allocation', async () => {
    const result = await router().decide(request());
    expect(result).toMatchObject({ model: 'haiku', effort: 'low' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(JSON.parse(run.mock.calls[0][3].input as string)).toMatchObject({
      kind: 'chat',
      current: { model: 'opus' },
    });
    const [decision] = router().status().decisions;
    expect(decision).toMatchObject({
      source: 'brain',
      model: 'haiku',
      effort: 'low',
      previousModel: 'opus',
      previousEffort: 'high',
      reason: '简单翻译',
    });
  });
  it('never blocks the task: brain failures fall back to "unchanged" and are logged', async () => {
    run.mockRejectedValueOnce(new Error('Command timed out: claude.exe'));
    expect(await router().decide(request())).toBeNull();
    expect(router().status().decisions[0]).toMatchObject({
      source: 'fallback',
      reason: expect.stringContaining('timed out'),
    });
  });
  it('does nothing when disabled', async () => {
    router().configure({ enabled: false });
    expect(await router().decide(request())).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });
  it('validates brain settings', () => {
    expect(() => router().configure({ effort: 'max' })).toThrow(/Invalid allocation settings/);
    expect(() => router().configure({ model: '--evil' })).toThrow(/Invalid allocation settings/);
    expect(router().configure({ model: 'sonnet', effort: 'high' }).settings).toMatchObject({
      model: 'sonnet',
      effort: 'high',
      enabled: true,
    });
  });
  it('routes a recurring job once a day instead of per run', async () => {
    fs.writeFileSync(
      path.join(dir, 'cli-updates.json'),
      JSON.stringify({
        targets: {
          claude: {
            models: [
              { id: 'default', label: 'Default', efforts: ['low'] },
              { id: 'haiku', label: 'Haiku 5.5', efforts: ['low', 'medium', 'ultracode'] },
            ],
          },
        },
      })
    );
    const first = await router().routine('memory-extraction', 'extract facts', 'claude');
    const second = await router().routine('memory-extraction', 'extract facts', 'claude');
    expect(first).toEqual({ model: 'haiku', effort: 'low' });
    expect(second).toEqual(first);
    expect(run).toHaveBeenCalledTimes(1);
    const input = JSON.parse(run.mock.calls[0][3].input as string) as {
      kind: string;
      models: { value: string; efforts: string[] }[];
    };
    expect(input.kind).toBe('routine');
    // The "default" alias is hidden and efforts are limited to what Workbarn can pass to the CLI.
    expect(input.models).toEqual([{ value: 'haiku', label: 'Haiku 5.5', efforts: ['low', 'medium'] }]);
    now = new Date(now.getTime() + 25 * 60 * 60 * 1000);
    await router().routine('memory-extraction', 'extract facts', 'claude');
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('lets an explicit user choice win over the brain', async () => {
    expect(await router().select({ kind: 'improvement', engine: 'codex', task: 'x' }, { effort: 'xhigh' })).toEqual({
      effort: 'xhigh',
    });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('SessionRouter', () => {
  const modelOption = {
    id: 'model',
    category: 'model',
    type: 'select' as const,
    current_value: 'opus',
    options: [
      { value: 'opus', name: 'Opus 5.5' },
      { value: 'haiku', name: 'Haiku 5.5' },
    ],
  };
  const effortOption = {
    id: 'effort',
    category: 'thought_level',
    type: 'select' as const,
    current_value: 'high',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
  };
  const reply = (data: unknown): Response => ({ ok: true, status: 200, json: async () => ({ data }) }) as Response;
  let calls: { method: string; url: string; body?: unknown }[];
  const sessions = (routes: Record<string, unknown>): SessionRouter =>
    new SessionRouter(router(), {
      backendPort: () => 4321,
      sleep: async () => {},
      fetch: (async (url: string, init?: RequestInit) => {
        const relative = url.replace('http://127.0.0.1:4321', '');
        calls.push({ method: init?.method || 'GET', url: relative, body: init?.body && JSON.parse(String(init.body)) });
        return reply(routes[(init?.method || 'GET') + ' ' + relative] ?? {});
      }) as never,
    });
  beforeEach(() => {
    calls = [];
  });

  it('finds model and effort options by ACP category', () => {
    expect(sessionOptions([modelOption, effortOption])).toEqual({ model: modelOption, effort: effortOption });
    expect(sessionOptions([{ ...effortOption, category: null, id: 'reasoning_effort' }]).effort?.id).toBe(
      'reasoning_effort'
    );
  });
  const team = {
    assistants: [
      { slot_id: 'lead-1', role: 'lead', conversation_id: 'cl', name: 'Lead', backend: 'claude' },
      { slot_id: 'w1', role: 'teammate', conversation_id: 'cw', name: 'Reviewer', backend: 'claude' },
    ],
  };
  const memberRoutes = (options: unknown[]) => ({
    'GET /api/teams/t1': team,
    'GET /api/teams/t1/conversations/cw/config-options': { config_options: options },
    'GET /api/teams/t1/conversations/cl/config-options': { config_options: [modelOption, effortOption] },
  });
  it('never changes the model of an ordinary chat or the team lead the user talks to', async () => {
    const instance = sessions(memberRoutes([modelOption, effortOption]));
    expect(await instance.prepare('POST', '/api/conversations/c1/messages', { content: 'hello' })).toBeNull();
    expect(await instance.prepare('POST', '/api/teams/t1/messages', { content: 'Build the login page' })).toBeNull();
    expect(await instance.prepare('POST', '/api/teams/t1/agents/lead-1/messages', { content: 'plan it' })).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.method === 'PUT')).toEqual([]);
  });
  it('sizes a teammate before a direct message reaches it', async () => {
    const routed = await sessions(memberRoutes([modelOption, effortOption])).prepare(
      'POST',
      '/api/teams/t1/agents/w1/messages',
      { content: '把这句话翻译成英文' }
    );
    expect(routed).toEqual({ model: 'haiku', modelLabel: 'Haiku 5.5', effort: 'low', reason: '简单翻译' });
    expect(JSON.parse(run.mock.calls[0][3].input as string)).toMatchObject({ kind: 'team-member', role: 'Reviewer' });
    expect(calls.filter((call) => call.method === 'PUT')).toEqual([
      { method: 'PUT', url: '/api/teams/t1/conversations/cw/config-options/model', body: { value: 'haiku' } },
      { method: 'PUT', url: '/api/teams/t1/conversations/cw/config-options/effort', body: { value: 'low' } },
    ]);
  });
  it('waits for a brand-new teammate session to report its options', async () => {
    let reads = 0;
    const instance = new SessionRouter(router(), {
      backendPort: () => 4321,
      sleep: async () => {},
      fetch: (async (url: string, init?: RequestInit) => {
        const relative = url.replace('http://127.0.0.1:4321', '');
        if (relative === '/api/teams/t1/conversations/cw/config-options')
          return reply({ config_options: ++reads < 3 ? [] : [modelOption, effortOption] });
        return reply(relative === '/api/teams/t1' ? team : {});
      }) as never,
    });
    expect(await instance.prepare('POST', '/api/teams/t1/agents/w1/messages', { content: 'hi' })).toMatchObject({
      effort: 'low',
    });
    expect(reads).toBe(3);
  });
  it('logs a visible "not allocated" entry when a teammate never reports options', async () => {
    const instance = sessions(memberRoutes([]));
    expect(await instance.prepare('POST', '/api/teams/t1/agents/w1/messages', { content: 'hi' })).toBeNull();
    expect(calls.filter((call) => call.url === '/api/teams/t1/conversations/cw/config-options')).toHaveLength(5);
    expect(run).not.toHaveBeenCalled();
    expect(instance.router.status().decisions[0]).toMatchObject({
      source: 'fallback',
      kind: 'team-member',
      reason: expect.stringContaining('not reported'),
    });
  });
  it('skips slash commands', async () => {
    const instance = sessions(memberRoutes([modelOption, effortOption]));
    expect(await instance.prepare('POST', '/api/teams/t1/agents/w1/messages', { content: '/compact' })).toBeNull();
    expect(calls).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
  it('routes each task assignment to its owner once, never to the lead', async () => {
    const instance = sessions(memberRoutes([effortOption]));
    const event = { team_id: 't1', task: { id: 'task-1', owner: 'w1', status: 'pending', subject: 'Review the diff' } };
    await instance.teamEvent('team.taskChanged', event);
    await instance.teamEvent('team.taskChanged', event);
    await instance.teamEvent('team.taskChanged', {
      team_id: 't1',
      task: { id: 'task-2', owner: 'lead-1', subject: 'x' },
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(JSON.parse(run.mock.calls[0][3].input as string)).toMatchObject({
      kind: 'team-member',
      role: 'Reviewer',
      task: 'Review the diff',
    });
    expect(calls.filter((call) => call.method === 'PUT')).toEqual([
      { method: 'PUT', url: '/api/teams/t1/conversations/cw/config-options/effort', body: { value: 'low' } },
    ]);
  });
  it('leaves the session alone when routing is disabled', async () => {
    const instance = sessions({});
    instance.router.configure({ enabled: false });
    expect(await instance.prepare('POST', '/api/teams/t1/agents/w1/messages', { content: 'hi' })).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('Auto agent rules', () => {
  it('recognises drawing and image-editing requests, but not charts or ordinary code', () => {
    expect(wantsImage('帮我画一只猫')).toBe(true);
    expect(wantsImage('把这张图片的背景去掉')).toBe(true);
    expect(wantsImage('Generate a logo for my bakery')).toBe(true);
    expect(wantsImage('draw me a sunset over the sea')).toBe(true);
    expect(wantsImage('做个图表统计销量')).toBe(false);
    expect(wantsImage('Fix the null check in the inbox parser')).toBe(false);
  });
  it('treats short follow-ups as follow-ups and longer requests as new work', () => {
    expect(isFollowUp('继续')).toBe(true);
    expect(isFollowUp('OK!')).toBe(true);
    expect(isFollowUp('why?')).toBe(true);
    expect(isFollowUp('Please refactor the routing module into smaller files')).toBe(false);
  });
  it('reads the highest usage window and ignores CLIs without windows', () => {
    const usage = {
      claude: { windows: [{ usedPercent: 40 }, { usedPercent: 93 }] },
      codex: { windows: [] },
    } as unknown as CliUsageState;
    expect(usedPercent(usage, 'claude')).toBe(93);
    expect(usedPercent(usage, 'codex')).toBeUndefined();
    expect(usedPercent(null, 'claude')).toBeUndefined();
  });
});

describe('Auto agent brain contract', () => {
  const autoRequest = (): BrainRequest => ({
    kind: 'auto',
    engine: 'claude',
    task: 'Draw a diagram',
    models: [],
    efforts: [],
    current: { model: 'opus', effort: 'high' },
    candidates: [
      {
        brand: 'claude',
        models: [{ value: 'sonnet', efforts: ['low', 'medium'] }],
        efforts: ['low', 'medium', 'high'],
      },
      { brand: 'codex', models: [{ value: 'gpt-6-sol' }], efforts: ['low', 'medium', 'high'] },
    ],
    profiles: { codex: { canDrawImages: true } },
  });
  it('sends both brands, the strengths table and the current agent to the brain', () => {
    const input = JSON.parse(brainInput(autoRequest())) as Record<string, unknown>;
    expect(input).toMatchObject({
      kind: 'auto',
      current: { brand: 'claude', model: 'opus', effort: 'high' },
      profiles: { codex: { canDrawImages: true } },
    });
    expect((input.candidates as Array<{ brand: string }>).map((row) => row.brand)).toEqual(['claude', 'codex']);
  });
  it('asks sonnet at low effort with the Auto schema', () => {
    const args = brainArgs(AUTO_BRAIN_SETTINGS, AUTO_BRAIN_SYSTEM_PROMPT, AUTO_BRAIN_SCHEMA);
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual(['--model', 'sonnet']);
    expect(args[args.indexOf('--effort') + 1]).toBe('low');
    expect(JSON.parse(args[args.indexOf('--json-schema') + 1]).required).toContain('brand');
  });
  it('accepts an offered brand and drops models or efforts that brand does not offer', () => {
    expect(
      validateAutoBrainResult({ brand: 'codex', model: 'gpt-6-sol', effort: 'medium', reason: '画图' }, autoRequest())
    ).toEqual({
      brand: 'codex',
      model: 'gpt-6-sol',
      effort: 'medium',
      parallel: false,
      complexity: 'moderate',
      reason: '画图',
    });
    // Sonnet only offers low/medium; an invented model is dropped but the brand stays.
    expect(validateAutoBrainResult({ brand: 'claude', model: 'sonnet', effort: 'high' }, autoRequest())).toMatchObject({
      brand: 'claude',
      model: 'sonnet',
      effort: undefined,
    });
    expect(validateAutoBrainResult({ brand: 'claude', model: 'gpt-x', effort: 'low' }, autoRequest())).toMatchObject({
      model: undefined,
      effort: 'low',
    });
  });
  it('marks a big job for parallel workers only when the brain says so', () => {
    expect(
      validateAutoBrainResult({ brand: 'claude', model: 'sonnet', effort: 'low', mode: 'parallel' }, autoRequest())
        .parallel
    ).toBe(true);
    expect(
      validateAutoBrainResult({ brand: 'claude', model: 'sonnet', effort: 'low', mode: 'whatever' }, autoRequest())
        .parallel
    ).toBe(false);
    expect(AUTO_BRAIN_SCHEMA.required).toContain('mode');
  });
  it('gives the dispatcher of a big job the strongest Claude model at high effort', () => {
    const catalog = [
      { value: 'sonnet', efforts: ['low', 'medium'] },
      { value: 'opus', efforts: ['low', 'medium', 'high', 'max'] },
    ];
    expect(dispatcherSettings('claude', catalog)).toEqual({ model: 'opus', effort: 'high' });
    expect(dispatcherSettings('claude', [{ value: 'sonnet', efforts: ['low'] }])).toEqual({
      model: undefined,
      effort: 'high',
    });
    expect(dispatcherSettings('codex', [{ value: 'gpt-6.2-sol' }])).toEqual({ model: undefined, effort: 'high' });
  });
  it('never lets a light model answer and never raises effort above high', () => {
    const request = {
      ...autoRequest(),
      candidates: [
        {
          brand: 'claude' as const,
          models: [
            { value: 'haiku', efforts: ['low', 'medium', 'high', 'xhigh'] },
            { value: 'sonnet', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
          ],
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          brand: 'codex' as const,
          models: [{ value: 'gpt-6-luna' }, { value: 'gpt-6.1-sol' }],
          efforts: ['low', 'medium', 'high', 'xhigh'],
        },
      ],
    };
    expect(validateAutoBrainResult({ brand: 'claude', model: 'haiku', effort: 'low' }, request)).toMatchObject({
      model: 'sonnet',
      effort: 'low',
    });
    expect(validateAutoBrainResult({ brand: 'claude', model: 'sonnet', effort: 'max' }, request)).toMatchObject({
      model: 'sonnet',
      effort: 'high',
    });
    expect(
      validateAutoBrainResult({ brand: 'codex', model: 'gpt-6-luna', effort: 'xhigh', complexity: 'trivial' }, request)
    ).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });
  });
  it('tells the brain to follow the scenario table and sends it along', () => {
    expect(AUTO_BRAIN_SYSTEM_PROMPT).toMatch(/Scenarios is the table the user decided/);
    expect(AUTO_BRAIN_SYSTEM_PROMPT).toMatch(/Never choose these efforts: xhigh, max, ultracode, ultra/);
    const input = JSON.parse(brainInput({ ...autoRequest(), scenarios: DEFAULT_AUTO_SCENARIOS })) as {
      scenarios: Array<{ model: string }>;
    };
    expect(input.scenarios.map((row) => row.model)).toContain('fable');
  });
  it('writes the scenario table as one line per row', () => {
    const text = scenarioText();
    expect(text.split('\n')).toHaveLength(DEFAULT_AUTO_SCENARIOS.length);
    expect(text).toContain('multi-file change, refactor, hard bug → claude opus high');
    expect(text).toContain('→ codex (image model)');
  });
  it('rejects a brand that is not a candidate', () => {
    expect(() => validateAutoBrainResult({ brand: 'gemini', model: '', effort: '' }, autoRequest())).toThrow(
      /no offered brand/
    );
  });
});

describe('TaskRouter.autoRoute', () => {
  const LONG = 'Please review the whole inbox module and explain the threading model in detail. '.repeat(4);
  const ask = (overrides: Partial<AutoRouteRequest> = {}): AutoRouteRequest => ({
    rootId: 'root-1',
    backend: 'claude',
    model: 'opus',
    effort: 'high',
    text: LONG,
    hasImage: false,
    ...overrides,
  });
  const usageOf = (claude: number, codex: number) => async () =>
    ({
      claude: { windows: [{ usedPercent: claude }] },
      codex: { windows: [{ usedPercent: codex }] },
    }) as unknown as CliUsageState;
  beforeEach(() => {
    run = vi.fn(async () => brainReply({ brand: 'codex', model: '', effort: 'medium', reason: '截图分析' }));
  });

  it('sends an image attachment to Codex at once, without the brain', async () => {
    const decision = await router().autoRoute(ask({ text: 'what is this?', hasImage: true }));
    expect(decision).toMatchObject({ backend: 'codex', ruleHit: 'image' });
    expect(run).not.toHaveBeenCalled();
  });
  it('keeps the current agent and model for a short follow-up', async () => {
    const decision = await router().autoRoute(ask({ text: '继续' }));
    expect(decision).toMatchObject({ backend: 'claude', ruleHit: 'followUp' });
    expect(decision.model).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });
  it('answers a progress question with the standard model at low effort, then goes back (2026-12-06)', async () => {
    const instance = router();
    const asked = await instance.autoRoute(ask({ text: '做完了吗？' }));
    expect(asked).toMatchObject({ backend: 'claude', model: 'sonnet', effort: 'low', ruleHit: 'progress' });
    expect(asked).not.toHaveProperty('returnTo');
    expect(instance.status().decisions[0]).toMatchObject({ returnTo: { model: 'opus', effort: 'high' } });
    // A second progress question keeps the way back to the original settings.
    await instance.autoRoute(ask({ text: '进度怎么样', model: 'sonnet', effort: 'low' }));
    expect(instance.status().decisions[0]).toMatchObject({ returnTo: { model: 'opus', effort: 'high' } });
    const next = await instance.autoRoute(ask({ text: '继续', model: 'sonnet', effort: 'low' }));
    expect(next).toMatchObject({ backend: 'claude', model: 'opus', effort: 'high', ruleHit: 'followUp' });
    // Only once: the follow-up after that keeps whatever is current.
    const later = await instance.autoRoute(ask({ text: '好的' }));
    expect(later.model).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });
  it('gives a Codex progress question the main Codex model at its default high effort', async () => {
    const decision = await router().autoRoute(
      ask({ backend: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', text: 'is it done?' })
    );
    expect(decision).toMatchObject({ backend: 'codex', model: 'gpt-6.3-astra', effort: 'high', ruleHit: 'progress' });
  });
  it('applies the Codex model rule when a rule keeps the current agent (weekly maintenance 2026-12-14)', async () => {
    // gpt-6.3-astra is the main Codex model; the default catalog fixture is empty, so it is used as is.
    const blocked = await router().autoRoute(ask({ backend: 'codex', model: 'gpt-6.2-sol', text: '继续' }));
    expect(blocked).toMatchObject({ backend: 'codex', model: 'gpt-6.3-astra', ruleHit: 'followUp' });
    expect(blocked.reason).toContain('gpt-6.2-sol → gpt-6.3-astra');
    const legacy = await router().autoRoute(ask({ backend: 'codex', model: 'gpt-6-sol', text: '好' }));
    expect(legacy).toMatchObject({ model: 'gpt-6.3-astra' });
    const allowed = await router().autoRoute(ask({ backend: 'codex', model: 'gpt-6.3-astra', text: '继续' }));
    expect(allowed.model).toBeUndefined();
    const unknown = await router().autoRoute(ask({ backend: 'codex', model: undefined, text: '继续' }));
    expect(unknown.model).toBeUndefined();
    run.mockRejectedValueOnce(new Error('Command timed out: claude.exe'));
    const fallback = await router().autoRoute(ask({ backend: 'codex', model: 'gpt-6.2-sol' }));
    expect(fallback).toMatchObject({ ruleHit: 'fallback', model: 'gpt-6.3-astra' });
  });
  it('treats only short questions about the state as progress questions', () => {
    for (const text of [
      '做完了吗',
      '好了没',
      '装好了吗？',
      '进度怎么样',
      '到哪一步了',
      '还要多久',
      'is it done?',
      'status?',
    ])
      expect(isProgressCheck(text)).toBe(true);
    for (const text of [
      '继续',
      '帮我把登录页改成深色',
      '做完了吗？做完以后把整个收件箱模块重构一遍，再写测试',
      'what is the status code of this API',
    ])
      expect(isProgressCheck(text)).toBe(false);
  });
  it('moves to the other brand when the current one used 90% of its usage', async () => {
    const decision = await router().autoRoute(ask(), usageOf(92, 30));
    expect(decision).toMatchObject({ backend: 'codex', ruleHit: 'quota' });
    expect(run).not.toHaveBeenCalled();
  });
  it('does not move when the other brand is just as exhausted', async () => {
    await router().autoRoute(ask(), usageOf(95, 97));
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('asks the brain (sonnet low, 10 s) for long messages with both brands as candidates', async () => {
    const decision = await router().autoRoute(ask());
    expect(decision).toMatchObject({ backend: 'codex', effort: 'medium', reason: '截图分析', ruleHit: null });
    const [, args, , options] = run.mock.calls[0] as [string, string[], string, { input: string; timeout: number }];
    expect(args[args.indexOf('--model') + 1]).toBe('sonnet');
    expect(options.timeout).toBe(10_000);
    expect(JSON.parse(options.input)).toMatchObject({ kind: 'auto', current: { brand: 'claude' } });
  });
  it('asks the brain for every message that is more than a follow-up, so the agent can change later (2026-12-11)', async () => {
    const instance = router();
    await instance.autoRoute(ask({ text: 'Summarise my unread mail' }));
    await instance.autoRoute(ask({ text: '帮我把这个函数重构一下' }));
    expect(run).toHaveBeenCalledTimes(2);
    // Only a follow-up of a few characters (or a word such as "继续") keeps the agent without asking.
    await instance.autoRoute(ask({ text: '可以吗' }));
    await instance.autoRoute(ask({ text: '接着来' }));
    expect(run).toHaveBeenCalledTimes(2);
    expect(isFollowUp('帮我把这个函数重构一下', AUTO_KEEP_MAX_CHARS)).toBe(false);
    // The busy-agent judge still counts up to 12 characters as "carry on".
    expect(isFollowUp('帮我把这个函数重构一下')).toBe(true);
  });
  it('shows the brain the latest messages of the conversation and who answered them', async () => {
    const instance = router();
    await instance.autoRoute(ask({ text: 'Find me articles about vector databases' }));
    await instance.autoRoute(
      ask({ backend: 'codex', model: 'gpt-6.1-sol', effort: 'medium', text: 'Compare the top three' })
    );
    await instance.autoRoute(
      ask({ backend: 'codex', model: 'gpt-6.1-sol', effort: 'medium', text: 'Now write the code' })
    );
    const input = JSON.parse((run.mock.calls[2][3] as { input: string }).input) as {
      recent: Array<{ said: string; answeredBy: string }>;
    };
    expect(input.recent.map((row) => row.said)).toEqual([
      'Compare the top three',
      'Find me articles about vector databases',
    ]);
    expect(input.recent[0].answeredBy).toMatch(/^codex/);
    expect(AUTO_BRAIN_SYSTEM_PROMPT).toMatch(/chatting and research often turn into writing code/);
    // The first message has no history.
    expect(JSON.parse((run.mock.calls[0][3] as { input: string }).input)).not.toHaveProperty('recent');
  });
  it('keeps Auto decisions apart, so routine ones do not push them out, and still reads the older shared ones', async () => {
    const logs = path.join(dir, 'routing');
    fs.mkdirSync(logs, { recursive: true });
    const older = { at: '2026-12-01T00:00:00.000Z', kind: 'auto', engine: 'claude', task: 'old', reason: 'x' };
    // A full shared log (200 routine decisions) that still holds an Auto decision from before they were kept apart.
    const routine = Array.from({ length: 200 }, (_, index) => ({
      at: '2026-09-01T00:00:00.000Z',
      kind: 'routine',
      engine: 'claude',
      task: `task ${index}`,
      reason: 'busy',
      source: 'fallback',
      durationMs: 0,
    }));
    fs.writeFileSync(
      path.join(logs, 'decisions.json'),
      JSON.stringify([...routine, { ...older, source: 'rule', durationMs: 0, rootId: 'old-root', ruleHit: 'short' }])
    );
    const instance = router();
    await instance.autoRoute(ask({ rootId: 'new-root', text: '继续' }));
    for (let index = 0; index < 3; index++)
      instance.skipped({ kind: 'routine', engine: 'claude' }, `later ${index}`, 'busy');
    const auto = JSON.parse(fs.readFileSync(path.join(logs, 'auto-decisions.json'), 'utf8')) as Array<{
      rootId: string;
    }>;
    expect(auto.map((row) => row.rootId)).toEqual(['new-root', 'old-root']);
    expect(JSON.parse(fs.readFileSync(path.join(logs, 'decisions.json'), 'utf8'))).toHaveLength(200);
    expect(instance.status().decisions.filter((row) => row.kind === 'auto')).toHaveLength(2);
  });
  it('keeps the current agent when the brain times out', async () => {
    run.mockRejectedValueOnce(new Error('Command timed out: claude.exe'));
    const decision = await router().autoRoute(ask());
    expect(decision).toMatchObject({ backend: 'claude', ruleHit: 'fallback' });
    expect(decision.model).toBeUndefined();
    expect(decision.reason).toContain('timed out');
  });
  it('logs every decision with its conversation, rule and latency', async () => {
    let tick = 0;
    const instance = new TaskRouter(dir, { run: run as never, now: () => new Date(now.getTime() + 1200 * tick++) });
    await instance.autoRoute(ask({ text: 'draw a cat', hasImage: false }));
    expect(instance.status().decisions[0]).toMatchObject({
      kind: 'auto',
      rootId: 'root-1',
      backend: 'codex',
      ruleHit: 'image',
      source: 'rule',
      latencyMs: 1200,
      previousModel: 'opus',
    });
  });
  it('creates the editable strengths table with defaults and uses the user’s copy afterwards', async () => {
    await router().autoRoute(ask());
    const file = path.join(dir, 'routing', 'auto-profiles.json');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof DEFAULT_AUTO_PROFILES;
    expect(stored.brands.codex.canDrawImages).toBe(true);
    stored.brands.claude.strengths = ['only poetry'];
    fs.writeFileSync(file, JSON.stringify(stored));
    await router().autoRoute(ask({ rootId: 'root-2' }));
    expect(JSON.parse((run.mock.calls[1][3] as { input: string }).input).profiles.claude.strengths).toEqual([
      'only poetry',
    ]);
  });
  it('upgrades a version 1 file once: adds the scenarios and new tiers, keeps what the user edited', () => {
    const routing = path.join(dir, 'routing');
    fs.mkdirSync(routing, { recursive: true });
    const file = path.join(routing, 'auto-profiles.json');
    const v1 = JSON.parse(JSON.stringify(DEFAULT_AUTO_PROFILES)) as Record<string, unknown> &
      typeof DEFAULT_AUTO_PROFILES;
    delete (v1 as Partial<typeof v1>).scenarios;
    (v1 as { version: number }).version = 1;
    v1.brands.claude.tiers = { light: ['haiku'], standard: ['sonnet'], strong: ['opus'] };
    v1.brands.claude.strengths = ['only poetry'];
    v1.brands.codex.tiers = { light: ['x'], standard: ['y'], strong: ['z'] };
    fs.writeFileSync(file, JSON.stringify(v1));
    const loaded = loadAutoProfiles(routing);
    expect(loaded.version).toBe(4);
    expect(loaded.scenarios).toEqual(DEFAULT_AUTO_SCENARIOS);
    expect(loaded.brands.claude.tiers.strong).toEqual(['opus', 'fable']);
    expect(loaded.brands.claude.strengths).toEqual(['only poetry']);
    expect(loaded.brands.codex.tiers).toEqual({ light: ['x'], standard: ['y'], strong: ['z'] });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ version: 4, scenarios: DEFAULT_AUTO_SCENARIOS });
    // A user's own scenario table is kept as written.
    const mine = {
      ...loaded,
      scenarios: [{ when: 'everything', brand: 'codex', model: 'gpt-6.1-sol', effort: 'low' }],
    };
    fs.writeFileSync(file, JSON.stringify(mine));
    expect(loadAutoProfiles(routing).scenarios).toEqual(mine.scenarios);
  });
  it('upgrades a version 2 file once: adds Gemini and Grok after the user’s own rows and keeps the rest', () => {
    const routing = path.join(dir, 'routing');
    fs.mkdirSync(routing, { recursive: true });
    const file = path.join(routing, 'auto-profiles.json');
    const {
      antigravity: _gemini,
      cursor: _grok,
      ...two
    } = JSON.parse(JSON.stringify(DEFAULT_AUTO_PROFILES.brands)) as typeof DEFAULT_AUTO_PROFILES.brands;
    const own = { when: 'poems', brand: 'codex', model: 'gpt-6.1-sol', effort: 'low' };
    two.claude.strengths = ['only poetry'];
    // Tiers equal to the version 1 defaults were the user's choice in version 2: they stay.
    two.claude.tiers = { light: ['haiku'], standard: ['sonnet'], strong: ['opus'] };
    fs.writeFileSync(file, JSON.stringify({ version: 2, note: 'mine', brands: two, scenarios: [own] }));
    const loaded = loadAutoProfiles(routing);
    expect(loaded.version).toBe(4);
    expect(loaded.scenarios).toEqual([own, ...GEMINI_SCENARIOS, ...GROK_SCENARIOS]);
    expect(loaded.brands.claude).toEqual(two.claude);
    expect(loaded.brands.antigravity).toEqual(DEFAULT_AUTO_PROFILES.brands.antigravity);
    // Rows removed afterwards stay removed.
    fs.writeFileSync(file, JSON.stringify({ ...loaded, scenarios: [own] }));
    expect(loadAutoProfiles(routing).scenarios).toEqual([own]);
  });
  it('upgrades a version 3 file with Grok only: Gemini rows the user removed stay removed', () => {
    const routing = path.join(dir, 'routing');
    fs.mkdirSync(routing, { recursive: true });
    const file = path.join(routing, 'auto-profiles.json');
    const { cursor: _grok, ...three } = structuredClone(DEFAULT_AUTO_PROFILES.brands);
    three.antigravity.strengths = ['only films'];
    const own = { when: 'poems', brand: 'codex', model: 'gpt-6.1-sol', effort: 'low' };
    fs.writeFileSync(file, JSON.stringify({ version: 3, note: 'mine', brands: three, scenarios: [own] }));
    const loaded = loadAutoProfiles(routing);
    expect(loaded.scenarios).toEqual([own, ...GROK_SCENARIOS]);
    expect(loaded.brands.antigravity.strengths).toEqual(['only films']);
    expect(loaded.brands.cursor).toEqual(DEFAULT_AUTO_PROFILES.brands.cursor);
    // The brain that answers the user never sees Grok.
    expect(profilesFor(loaded, ['claude', 'codex', 'antigravity'])).toEqual({ brands: three, scenarios: [own] });
  });
  it('falls back to the default table when the file is damaged', () => {
    const routing = path.join(dir, 'routing');
    fs.mkdirSync(routing, { recursive: true });
    fs.writeFileSync(path.join(routing, 'auto-profiles.json'), '{ not json');
    expect(loadAutoProfiles(routing)).toEqual(DEFAULT_AUTO_PROFILES);
  });
});

describe('TaskRouter: Gemini beside Claude and Codex', () => {
  const ask = (overrides: Partial<AutoRouteRequest> = {}): AutoRouteRequest => ({
    rootId: 'root-1',
    backend: 'claude',
    model: 'opus',
    effort: 'high',
    text: 'What happens in this recording, and when?',
    hasImage: false,
    ...overrides,
  });
  type Shares = { claude?: number; codex?: number; gemini?: number; resold?: number };
  const usage =
    ({ claude = 10, codex = 10, gemini = 10, resold = 0 }: Shares = {}, geminiCard: Record<string, unknown> = {}) =>
    async () =>
      ({
        claude: { loggedIn: true, windows: [{ kind: 'week', usedPercent: claude }] },
        codex: { loggedIn: true, windows: [{ kind: 'week', usedPercent: codex }] },
        gemini: {
          loggedIn: true,
          windows: [
            { kind: 'week', usedPercent: gemini },
            { kind: 'window', usedPercent: resold },
          ],
          ...geminiCard,
        },
      }) as unknown as CliUsageState;
  const seen = (call = 0) =>
    JSON.parse((run.mock.calls[call][3] as { input: string }).input) as {
      candidates: Array<{ brand: string; models: Array<{ value: string }>; efforts: string[] }>;
      profiles: Record<string, unknown>;
      scenarios: Array<{ brand: string }>;
      attachments?: string;
    };
  const answer = (value: Record<string, unknown>) => {
    run = vi.fn(async () => brainReply({ effort: '', mode: 'answer', reason: '看视频', ...value }));
  };
  beforeEach(() => answer({ brand: 'antigravity', model: 'gemini-4-neon-high' }));

  it('offers Gemini to the brain while it is signed in, and tells it about an attached recording', async () => {
    const decision = await router().autoRoute(ask({ hasMedia: true }), usage());
    expect(decision).toMatchObject({ backend: 'antigravity', model: 'gemini-4-neon-high', ruleHit: null });
    expect(decision.effort).toBeUndefined();
    expect(seen().candidates.map((row) => row.brand)).toEqual(['claude', 'codex', 'antigravity']);
    expect(seen().candidates[2]).toEqual({
      brand: 'antigravity',
      models: [{ value: 'gemini-4-neon-low' }, { value: 'gemini-4-neon-medium' }, { value: 'gemini-4-neon-high' }],
      efforts: [],
    });
    expect(seen().scenarios.some((row) => row.brand === 'antigravity')).toBe(true);
    expect(seen().attachments).toBe('video or audio file');
  });
  it.each([
    ['usage is unknown', undefined],
    ['it is signed out', usage({}, { loggedIn: false })],
    ['only the old Gemini CLI is there', usage({}, { limitsInteractiveOnly: true })],
    ['it is out of usage', usage({ gemini: 95 })],
  ])('leaves Gemini out of the candidates, strengths and table when %s', async (_why, read) => {
    answer({ brand: 'codex', model: '' });
    await router().autoRoute(ask(), read);
    expect(seen().candidates.map((row) => row.brand)).toEqual(['claude', 'codex']);
    expect(Object.keys(seen().profiles)).toEqual(['claude', 'codex']);
    expect(seen().scenarios.some((row) => row.brand === 'antigravity')).toBe(false);
    expect(seen().attachments).toBeUndefined();
  });
  it('keeps Gemini a candidate for its own conversation when its usage could not be read', async () => {
    await router().autoRoute(ask({ backend: 'antigravity' }));
    expect(seen().candidates.map((row) => row.brand)).toContain('antigravity');
  });
  it('ignores the limits of other makers’ models in the Gemini login', () => {
    const state = {
      gemini: {
        windows: [
          { kind: 'week', usedPercent: 20 },
          { kind: 'window', usedPercent: 99 },
        ],
      },
    };
    expect(usedPercent(state as unknown as CliUsageState, 'antigravity')).toBe(20);
  });
  it('starts on the everyday Gemini model when the brain names none it offers', async () => {
    answer({ brand: 'antigravity', model: 'gemini-4-neon-xhigh', effort: 'high' });
    expect(await router().autoRoute(ask(), usage())).toMatchObject({
      backend: 'antigravity',
      model: 'gemini-4-neon-medium',
    });
  });
  it('turns to Gemini only when both Claude and Codex are out of usage', async () => {
    expect(await router().autoRoute(ask(), usage({ claude: 95 }))).toMatchObject({
      backend: 'codex',
      ruleHit: 'quota',
    });
    expect(await router().autoRoute(ask(), usage({ claude: 95, codex: 97 }))).toMatchObject({
      backend: 'antigravity',
      model: 'gemini-4-neon-medium',
      ruleHit: 'quota',
      reason: 'claude usage at 95% → Gemini',
    });
    expect(await router().autoRoute(ask({ backend: 'antigravity' }), usage({ gemini: 95 }))).toMatchObject({
      backend: 'claude',
      ruleHit: 'quota',
    });
    expect(run).not.toHaveBeenCalled();
  });
  it('lets Claude lead a big job the brain wanted to give to Gemini', async () => {
    answer({ brand: 'antigravity', model: 'gemini-4-neon-high', mode: 'parallel' });
    const decision = await router().autoRoute(ask(), usage());
    expect(decision).toMatchObject({ backend: 'claude', effort: 'high', parallel: true });
    expect(decision.model ?? '').not.toContain('gemini');
  });
  it('does not take a few words with a recording for a follow-up', async () => {
    await router().autoRoute(ask({ text: '看一下', hasMedia: true }), usage());
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('answers a progress question in a Gemini conversation with its lightest model', async () => {
    const decision = await router().autoRoute(ask({ backend: 'antigravity', text: '做完了吗' }), usage());
    expect(decision).toMatchObject({ backend: 'antigravity', model: 'gemini-4-neon-low', ruleHit: 'progress' });
    expect(decision.effort).toBeUndefined();
  });
  it('may give a message sent while the agent is busy to Gemini', async () => {
    run = vi.fn(async () =>
      brainReply({
        mode: 'parallel',
        changesFiles: false,
        title: '查资料',
        brand: 'antigravity',
        model: '',
        effort: 'high',
        reason: '另一件事',
      })
    );
    const busy = {
      rootId: 'root-1',
      running: 'refactor the mail module',
      text: 'look up the opening hours of the city museum',
      backend: 'claude',
      midTurn: true,
      git: true,
    };
    const judged = await router().judgeParallel(busy, usage());
    expect(judged.task).toMatchObject({ brand: 'antigravity', kind: 'other' });
    expect(judged.task?.effort).toBeUndefined();
    expect(seen().candidates.map((row) => row.brand)).toEqual(['claude', 'codex', 'antigravity']);
  });
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('TaskRouter.autoPrepare (speculative triage)', () => {
  const LONG = 'Please review the whole inbox module and explain the threading model in detail. '.repeat(4);
  const ask = (overrides: Partial<AutoRouteRequest> = {}): AutoRouteRequest => ({
    rootId: 'root-1',
    backend: 'claude',
    model: 'opus',
    effort: 'high',
    text: LONG,
    hasImage: false,
    ...overrides,
  });
  const reply = brainReply({ brand: 'codex', model: '', effort: 'medium', mode: 'answer', reason: '写作' });
  /** A brain call that answers only when the test says so. */
  const deferredRun = () => {
    const pending: Array<(value: string) => void> = [];
    run = vi.fn(() => new Promise<string>((resolve) => pending.push(resolve)));
    return pending;
  };
  beforeEach(() => {
    run = vi.fn(async () => reply);
  });

  it('a send of the prepared draft reuses its brain call', async () => {
    const instance = router();
    expect(await instance.autoPrepare(ask())).toBe(true);
    const decision = await instance.autoRoute(ask());
    expect(run).toHaveBeenCalledTimes(1);
    expect(decision).toMatchObject({ backend: 'codex', effort: 'medium', ruleHit: null });
    expect(instance.status().decisions).toHaveLength(1);
    expect(instance.status().decisions[0]).toMatchObject({ kind: 'auto', source: 'brain', backend: 'codex' });
  });

  it('a send that joins a speculation still running waits for it instead of asking again', async () => {
    const pending = deferredRun();
    const instance = router();
    await instance.autoPrepare(ask());
    const sending = instance.autoRoute(ask());
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
    pending[0](reply);
    expect(await sending).toMatchObject({ backend: 'codex', ruleHit: null });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a different text, agent or model decides as before', async () => {
    const instance = router();
    await instance.autoPrepare(ask());
    await instance.autoRoute(ask({ text: LONG + ' And the mail module too.' }));
    await instance.autoRoute(ask({ model: 'sonnet' }));
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('a prepared call is used once and expires after two minutes', async () => {
    const instance = router();
    await instance.autoPrepare(ask());
    await instance.autoRoute(ask());
    await instance.autoRoute(ask());
    expect(run).toHaveBeenCalledTimes(2);
    await instance.autoPrepare(ask({ rootId: 'root-2' }));
    now = new Date(now.getTime() + 2 * 60 * 1000 + 1);
    await instance.autoRoute(ask({ rootId: 'root-2' }));
    expect(run).toHaveBeenCalledTimes(4);
  });

  it('speculation records no decision and never asks the brain when the rules decide', async () => {
    const instance = router();
    await instance.autoPrepare(ask());
    await flush();
    expect(await instance.autoPrepare(ask({ text: '继续' }))).toBe(false);
    expect(await instance.autoPrepare(ask({ hasImage: true }))).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(instance.status().decisions).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'routing', 'decisions.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'routing', 'auto-decisions.json'))).toBe(false);
  });

  it('runs one speculation per conversation; the newest waiting draft replaces older ones', async () => {
    const pending = deferredRun();
    const instance = router();
    await instance.autoPrepare(ask({ text: LONG + ' one' }));
    await instance.autoPrepare(ask({ text: LONG + ' two' }));
    await instance.autoPrepare(ask({ text: LONG + ' three' }));
    await instance.autoPrepare(ask({ rootId: 'root-2' }));
    expect(run).toHaveBeenCalledTimes(2);
    pending[0](reply);
    await flush();
    expect(run).toHaveBeenCalledTimes(3);
    expect(JSON.parse((run.mock.calls[2][3] as { input: string }).input).task).toContain('three');
    // The older finished draft stays usable.
    pending[1](reply);
    pending[2](reply);
    await flush();
    await instance.autoRoute(ask({ text: LONG + ' three' }));
    expect(run).toHaveBeenCalledTimes(3);
    // Sending changes the conversation's history the brain sees, so a draft prepared before that is asked afresh.
    const sending = instance.autoRoute(ask({ text: LONG + ' one' }));
    await flush();
    expect(run).toHaveBeenCalledTimes(4);
    pending[3](reply);
    await sending;
  });

  it('a waiting draft is dropped when a message is sent', async () => {
    const pending = deferredRun();
    const instance = router();
    await instance.autoPrepare(ask({ text: LONG + ' one' }));
    await instance.autoPrepare(ask({ text: LONG + ' two' }));
    const sending = instance.autoRoute(ask({ text: LONG + ' one' }));
    await flush();
    pending[0](reply);
    await sending;
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a failed speculation is not kept: the send asks the brain itself', async () => {
    run.mockRejectedValueOnce(new Error('Command timed out: claude.exe'));
    const instance = router();
    await instance.autoPrepare(ask());
    await flush();
    const decision = await instance.autoRoute(ask());
    expect(run).toHaveBeenCalledTimes(2);
    expect(decision).toMatchObject({ backend: 'codex', ruleHit: null });
  });
});

describe('TaskRouter.autoAdopt', () => {
  it('moves a start composer decision to the created conversation, so its next message is not the first', async () => {
    const instance = router();
    await instance.autoRoute({ rootId: 'auto-start-1', backend: 'claude', text: '继续', hasImage: false });
    expect(instance.autoAdopt('auto-start-1', 'conv-1')).toBe(1);
    expect(instance.status().decisions[0].rootId).toBe('conv-1');
    expect(instance.autoSignal('conv-1', 'stop')).toBe(true);
  });
  it('ignores empty, equal and unknown ids', async () => {
    const instance = router();
    await instance.autoRoute({ rootId: 'root-1', backend: 'claude', text: '继续', hasImage: false });
    expect(instance.autoAdopt('', 'conv-1')).toBe(0);
    expect(instance.autoAdopt('root-1', 'root-1')).toBe(0);
    expect(instance.autoAdopt('root-x', 'conv-1')).toBe(0);
    expect(instance.status().decisions[0].rootId).toBe('root-1');
  });
});

describe('TaskRouter.autoSignal', () => {
  it('annotates the latest Auto decision of the conversation once per signal', async () => {
    const instance = router();
    await instance.autoRoute({ rootId: 'root-1', backend: 'claude', text: '继续', hasImage: false });
    expect(instance.autoSignal('root-1', 'reask')).toBe(true);
    expect(instance.autoSignal('root-1', 'reask')).toBe(true);
    expect(instance.autoSignal('root-1', 'stop')).toBe(true);
    expect(instance.status().decisions[0].signals).toEqual(['reask', 'stop']);
  });
  it('ignores unknown conversations, unknown signals and old decisions', async () => {
    const instance = router();
    await instance.autoRoute({ rootId: 'root-1', backend: 'claude', text: '继续', hasImage: false });
    expect(instance.autoSignal('root-x', 'stop')).toBe(false);
    expect(instance.autoSignal('root-1', 'liked' as never)).toBe(false);
    now = new Date(now.getTime() + 2 * 60 * 60 * 1000);
    expect(instance.autoSignal('root-1', 'stop')).toBe(false);
  });
});

describe('TurnSettingsStore', () => {
  it('keeps the turns of a conversation sorted, one per start time', () => {
    const store = new TurnSettingsStore(dir);
    store.note('conv-1', { at: 2000, model: 'opus', effort: 'high', source: 'agent' });
    store.note('conv-1', { at: 1000, model: 'sonnet', effort: 'low', source: 'stored' });
    store.note('conv-1', { at: 2000, model: 'fable', effort: 'max', source: 'agent' });

    expect(store.read('conv-1').map((row) => [row.at, row.model, row.source])).toEqual([
      [1000, 'sonnet', 'stored'],
      [2000, 'fable', 'agent'],
    ]);
    expect(store.read('conv-2')).toEqual([]);
  });

  it('keeps the Auto choice with the turn and drops what is not a turn', () => {
    const store = new TurnSettingsStore(dir);
    store.note('conv-1', {
      at: 5,
      model: 'opus',
      auto: { backend: 'claude', model: 'sonnet', effort: 'low', reason: 'short' },
    });
    store.note('conv-1', { model: 'opus' });

    expect(store.read('conv-1')).toEqual([
      {
        at: 5,
        backend: undefined,
        model: 'opus',
        modelLabel: undefined,
        effort: undefined,
        effortLabel: undefined,
        source: 'agent',
        auto: { backend: 'claude', model: 'sonnet', effort: 'low', reason: 'short' },
      },
    ]);
  });

  it('refuses ids that are not plain conversation ids and caps the history', () => {
    const store = new TurnSettingsStore(dir);
    expect(store.note('../escape', { at: 1, model: 'opus' })).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);

    const full = Array.from({ length: MAX_TURN_SETTINGS }, (_, index) => ({ at: index + 1, model: 'opus' }));
    fs.writeFileSync(path.join(dir, 'conv-1.json'), JSON.stringify(full));
    for (let at = MAX_TURN_SETTINGS + 1; at <= MAX_TURN_SETTINGS + 5; at++) store.note('conv-1', { at, model: 'opus' });
    const rows = store.read('conv-1');
    expect(rows).toHaveLength(MAX_TURN_SETTINGS);
    expect(rows[0].at).toBe(6);
  });

  it('reads a damaged file as no turns', () => {
    fs.writeFileSync(path.join(dir, 'conv-1.json'), '{not json');
    expect(new TurnSettingsStore(dir).read('conv-1')).toEqual([]);
  });

  it('cleans untrusted values', () => {
    expect(cleanTurnSetting({ at: -1 })).toBeNull();
    expect(cleanTurnSetting({ at: 3, model: 'x'.repeat(500), auto: { model: 'opus' } })).toMatchObject({
      at: 3,
      model: 'x'.repeat(120),
    });
    expect(cleanTurnSetting({ at: 3, auto: { model: 'opus' } })?.auto).toBeUndefined();
  });
});
