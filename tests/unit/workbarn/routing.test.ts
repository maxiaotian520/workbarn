import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  brainArgs,
  brainInput,
  validateBrainResult,
  type BrainRequest,
} from '@/process/services/workbarn/updates/routing/brain';
import { TaskRouter } from '@/process/services/workbarn/updates/routing/TaskRouter';
import { SessionRouter, sessionOptions } from '@/process/services/workbarn/updates/routing/targets';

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
