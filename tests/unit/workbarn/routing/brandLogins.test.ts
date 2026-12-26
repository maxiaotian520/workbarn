import { describe, expect, it, vi } from 'vitest';
import type { AutoDecision, AutoRouteRequest, CliUsage, CliUsageState } from '@/common/platformTypes';
import { standInFor, usedPercent } from '@process/services/workbarn/updates/routing/autoRules';
import { BrandLogins } from '@process/services/workbarn/updates/routing/brandLogins';

const DIR = 'C:/state/accounts/claude-two';
const card = (engine: 'claude' | 'codex', used: number | null, loggedIn = true): CliUsage => ({
  engine,
  loggedIn,
  email: null,
  plan: null,
  method: null,
  organization: null,
  windows: used === null ? [] : [{ kind: 'week', label: '', usedPercent: used, resetsAt: null }],
  credits: null,
  error: null,
  checkedAt: '',
});
const state = (main: number | null, second: number | null, more: { codex?: number; signedIn?: boolean } = {}) =>
  ({
    claude: card('claude', main),
    codex: card('codex', more.codex ?? 5),
    accounts: [{ engine: 'claude', dir: DIR, usage: card('claude', second, more.signedIn ?? true) }],
  }) as CliUsageState;
const agents = [
  { id: 'one', name: 'Claude Code', backend: 'claude', agent_source: 'builtin', enabled: true },
  { id: 'cx', name: 'Codex CLI', backend: 'codex', agent_source: 'builtin', enabled: true },
  {
    id: 'two',
    name: 'Claude Code 2',
    backend: 'claude',
    agent_source: 'custom',
    enabled: true,
    env: [{ name: 'CLAUDE_CONFIG_DIR', value: DIR }],
  },
];
const logins = (usage: CliUsageState, rows: unknown = { data: agents }) =>
  new BrandLogins({ agents: async () => rows, usage: async () => usage });
const request = (more: Partial<AutoRouteRequest> = {}): AutoRouteRequest => ({
  rootId: 'r',
  backend: 'claude',
  agentId: 'one',
  text: 'x',
  hasImage: false,
  ...more,
});
const decision = (more: Partial<AutoDecision> = {}): AutoDecision => ({
  backend: 'claude',
  model: 'opus',
  reason: 'code',
  ruleHit: null,
  latencyMs: 1,
  ...more,
});

describe('a brand with two logins', () => {
  it('is only as full as its emptier login', () => {
    expect(usedPercent(state(95, 30), 'claude')).toBe(30);
    expect(usedPercent(state(95, 92), 'claude')).toBe(92);
    // A signed-out extra login is no reserve; one not read yet may have room.
    expect(usedPercent(state(95, 0, { signedIn: false }), 'claude')).toBe(95);
    expect(usedPercent(state(95, null), 'claude')).toBeUndefined();
    expect(usedPercent(state(95, 30), 'codex')).toBe(5);
    expect(standInFor('codex', state(95, 30))).toBe('claude');
  });

  it('stays on a login with room and moves to the other one when it is used up', async () => {
    const stay = logins(state(60, 10));
    expect(await stay.place(request(), decision())).toEqual(decision());
    const move = await logins(state(95, 10)).place(request(), decision());
    expect(move).toMatchObject({ backend: 'claude', agentId: 'two', model: 'opus', ruleHit: 'quota' });
    expect(move.reason).toBe('Claude Code usage at 95% → Claude Code 2');
    // And back, once the second one is the full one.
    expect(await logins(state(20, 97)).place(request({ agentId: 'two' }), decision())).toMatchObject({
      agentId: 'one',
    });
    // On the second login with room, nothing moves although the first one has room again.
    expect(await logins(state(0, 40)).place(request({ agentId: 'two' }), decision())).toEqual(decision());
  });

  it('names the login when another brand hands over to Claude', async () => {
    const from = request({ backend: 'codex', agentId: 'cx' });
    expect(await logins(state(95, 10)).place(from, decision())).toMatchObject({ agentId: 'two', reason: 'code' });
    expect((await logins(state(10, 10)).place(from, decision())).agentId).toBeUndefined();
  });

  it('changes nothing when no login has room, for other brands, and for agents the user built', async () => {
    expect(await logins(state(95, 96)).place(request(), decision())).toEqual(decision());
    const gemini = decision({ backend: 'antigravity' });
    expect(await logins(state(95, 10)).place(request(), gemini)).toBe(gemini);
    expect(await logins(state(95, 10)).place(request({ agentId: 'mine' }), decision())).toEqual(decision());
  });

  it('ignores the extra logins while their agents are unknown or switched off', async () => {
    const off = agents.map((row) => (row.id === 'two' ? { ...row, enabled: false } : row));
    const switchedOff = logins(state(95, 10), { data: off });
    expect((await switchedOff.usage()).accounts).toBeUndefined();
    expect(await switchedOff.place(request(), decision())).toEqual(decision());
    const broken = new BrandLogins({
      agents: () => Promise.reject(new Error('down')),
      usage: async () => state(95, 10),
    });
    expect(usedPercent(await broken.usage(), 'claude')).toBe(95);
    expect(await broken.place(request(), decision())).toEqual(decision());
  });

  it('gives workers the next login and the deciding calls its folder', async () => {
    const full = logins(state(95, 10));
    await full.usage();
    expect(full.pick('claude')?.agentId).toBe('two');
    expect(full.claudeDir()).toBe(DIR);
    expect(full.pick('claude', undefined, ['two'])).toBeUndefined();
    const free = logins(state(10, 10));
    await free.usage();
    expect(free.pick('claude')?.agentId).toBe('one');
    expect(free.claudeDir()).toBeNull();
    expect(free.pick('claude', undefined, ['one'])?.agentId).toBe('two');
  });

  it('never holds a message for a slow usage read', async () => {
    vi.useFakeTimers();
    const slow = new BrandLogins({ agents: async () => agents, usage: () => new Promise(() => {}) });
    const placed = slow.place(request(), decision());
    await vi.advanceTimersByTimeAsync(500);
    expect(await placed).toEqual(decision());
    vi.useRealTimers();
  });
});
