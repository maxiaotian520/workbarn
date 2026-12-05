import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ICronJob } from '@/common/adapter/ipcBridge';
import type { CliUsage } from '@/common/platformTypes';

const hooks = vi.hoisted(() => ({
  listJobs: vi.fn(),
  updateJob: vi.fn(),
  runNow: vi.fn(),
  getConversation: vi.fn(),
  stop: vi.fn(),
  restartRuntime: vi.fn(),
  managedAgents: vi.fn(),
}));

vi.mock('@/common/adapter/ipcBridge', () => ({
  cron: {
    listJobs: { invoke: () => hooks.listJobs() },
    updateJob: { invoke: (params: unknown) => hooks.updateJob(params) },
    runNow: { invoke: (params: unknown) => hooks.runNow(params) },
  },
  conversation: {
    get: { invoke: (params: unknown) => hooks.getConversation(params) },
    stop: { invoke: (params: unknown) => hooks.stop(params) },
    restartRuntime: { invoke: (params: unknown) => hooks.restartRuntime(params) },
  },
  acpConversation: { getManagedAgents: { invoke: () => hooks.managedAgents() } },
}));

import {
  isAppOnline,
  listCronJobs,
  loadUsage,
  markMessageRead,
  runCronJobNow,
  setBackfillPaused,
  setCronJobEnabled,
  sortCronJobs,
  startApp,
  stopConversation,
  toDeskApp,
  toDeskCronJob,
  toUsageAccount,
} from '@renderer/pages/deskAssistant/deskModulesApi';

const job = (patch: Partial<ICronJob> & { id: string }): ICronJob =>
  ({
    name: 'Weekly report',
    enabled: true,
    schedule: { kind: 'cron', expr: '0 9 * * 1', description: 'Every Monday 09:00' },
    target: { payload: { kind: 'message', text: 'report' } },
    metadata: {
      conversation_id: 'c1',
      conversation_title: 'Reports',
      agent_type: 'claude',
      created_by: 'user',
      created_at: 1,
      updated_at: 1,
    },
    state: {
      next_run_at_ms: 2000,
      last_run_at_ms: 1000,
      last_status: 'ok',
      run_count: 3,
      retry_count: 0,
      max_retries: 0,
      queue_enabled: false,
    },
    ...patch,
  }) as ICronJob;

const usage = (patch: Partial<CliUsage> = {}): CliUsage => ({
  engine: 'claude',
  loggedIn: true,
  email: 'me@x.com',
  plan: 'Max',
  method: 'claude.ai',
  organization: null,
  windows: [
    { kind: 'session', label: '5h', usedPercent: 41.6, resetsAt: '2026-11-30T12:00:00Z' },
    { kind: 'weekModel', label: '', model: 'Opus', usedPercent: 130, resetsAt: null, resetsText: 'Mon 9am' },
  ],
  credits: null,
  error: null,
  checkedAt: '2026-11-30T10:00:00Z',
  ...patch,
});

type Call = [string, Record<string, unknown>];
let answers: Record<string, (payload: Record<string, unknown>) => unknown> = {};
const request = vi.fn(async (action: string, payload: Record<string, unknown> = {}): Promise<unknown> => {
  const answer = answers[action];
  if (!answer) throw new Error(`unexpected request ${action}`);
  return answer(payload);
});
const calls = (): Call[] => request.mock.calls.map(([action, payload]) => [action, payload ?? {}]);

beforeEach(() => {
  answers = {};
  request.mockClear();
  for (const mock of Object.values(hooks)) mock.mockReset();
  window.workbarnAPI = { request } as unknown as Window['workbarnAPI'];
});

afterEach(() => {
  delete window.workbarnAPI;
});

describe('scheduled tasks', () => {
  it('shows a task with its schedule in words, next and last run, and the conversation it belongs to', () => {
    expect(
      toDeskCronJob(job({ id: 'j1', state: { ...job({ id: 'x' }).state, last_status: 'error', last_error: 'boom' } }))
    ).toEqual({
      id: 'j1',
      name: 'Weekly report',
      enabled: true,
      schedule: 'Every Monday 09:00',
      nextRunAt: 2000,
      lastRunAt: 1000,
      lastStatus: 'error',
      lastError: 'boom',
      conversationId: 'c1',
      conversationTitle: 'Reports',
    });
  });

  it('lists enabled tasks first, the next to run on top, switched-off ones after them', () => {
    const rows = [
      { ...toDeskCronJob(job({ id: 'off', enabled: false })), nextRunAt: 1 },
      { ...toDeskCronJob(job({ id: 'later' })), nextRunAt: 9000 },
      { ...toDeskCronJob(job({ id: 'soon' })), nextRunAt: 3000 },
      { ...toDeskCronJob(job({ id: 'unscheduled' })), nextRunAt: undefined },
    ];
    expect(sortCronJobs(rows).map((row) => row.id)).toEqual(['soon', 'later', 'unscheduled', 'off']);
  });

  it('reads every task through the cron API the scheduled tasks page uses', async () => {
    hooks.listJobs.mockResolvedValue([job({ id: 'a' }), job({ id: 'b', enabled: false })]);
    expect((await listCronJobs()).map((row) => [row.id, row.enabled])).toEqual([
      ['a', true],
      ['b', false],
    ]);
  });

  it('switches a task off with the same update the page’s switch sends', async () => {
    hooks.updateJob.mockResolvedValue(job({ id: 'a', enabled: false }));
    const updated = await setCronJobEnabled('a', false);
    expect(hooks.updateJob).toHaveBeenCalledWith({ job_id: 'a', updates: { enabled: false } });
    expect(updated.enabled).toBe(false);
  });

  it('runs a task once now, and passes on a failure', async () => {
    hooks.runNow.mockResolvedValueOnce({ conversation_id: 'c9' }).mockRejectedValueOnce(new Error('already running'));
    await runCronJobNow('a');
    expect(hooks.runNow).toHaveBeenCalledWith({ job_id: 'a' });
    await expect(runCronJobNow('a')).rejects.toThrow('already running');
  });
});

describe('applications', () => {
  it('knows whether Workbarn can start an application from whether a start program is registered', () => {
    const base = { id: 'shop', name: 'Shop', url: 'http://localhost:1', workspace: '', projectId: '', installedAt: '' };
    expect([
      toDeskApp({ ...base, microphone: false, launch: { command: 'C:/shop.exe', args: [] } }, true),
      toDeskApp({ ...base, microphone: false }),
    ]).toEqual([
      { id: 'shop', name: 'Shop', canStart: true, online: true },
      { id: 'shop', name: 'Shop', canStart: false, online: null },
    ]);
  });

  it('asks the application library whether a service answers, and takes a failed check for "no"', async () => {
    answers.appHealth = ({ id }) => {
      if (id === 'broken') throw new Error('registry unreadable');
      return { online: id === 'up' };
    };
    expect([await isAppOnline('up'), await isAppOnline('down'), await isAppOnline('broken')]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('starts a service through the application library, and passes on why it could not', async () => {
    answers.appStart = ({ id }) => {
      if (id === 'offline') throw new Error('This application is offline.');
      return { started: true };
    };
    await startApp('shop');
    expect(calls()).toEqual([['appStart', { id: 'shop' }]]);
    await expect(startApp('offline')).rejects.toThrow('This application is offline.');
  });
});

describe('usage', () => {
  it('turns the limits into bars with a whole percentage between 0 and 100', () => {
    expect(toUsageAccount('claude', '', usage()).bars).toEqual([
      {
        kind: 'session',
        label: '5h',
        model: undefined,
        minutes: undefined,
        usedPercent: 42,
        resetsAt: '2026-11-30T12:00:00Z',
        resetsText: undefined,
      },
      {
        kind: 'weekModel',
        label: '',
        model: 'Opus',
        minutes: undefined,
        usedPercent: 100,
        resetsAt: null,
        resetsText: 'Mon 9am',
      },
    ]);
  });

  it('lists the CLIs’ own logins and every extra account, each asked for by its own config folder', async () => {
    answers.usageStatus = () => ({ claude: usage(), codex: usage({ engine: 'codex', email: 'c@x.com', windows: [] }) });
    answers.accountUsage = ({ dir }) => usage({ email: `${String(dir)}@x.com` });
    hooks.managedAgents.mockResolvedValue([
      { id: 'claude', name: 'Claude Code', backend: 'claude', agent_source: 'builtin', enabled: true },
      {
        id: 'acc-2',
        name: 'Work',
        backend: 'claude',
        agent_source: 'custom',
        enabled: true,
        env: [{ name: 'CLAUDE_CONFIG_DIR', value: 'D:/accounts/work' }],
      },
    ]);
    const accounts = await loadUsage();
    expect(accounts.map((account) => [account.id, account.name, account.email])).toEqual([
      ['claude', '', 'me@x.com'],
      ['codex', '', 'c@x.com'],
      ['acc-2', 'Work', 'D:/accounts/work@x.com'],
    ]);
    expect(calls()).toContainEqual(['accountUsage', { engine: 'claude', dir: 'D:/accounts/work', force: false }]);
  });

  it('asks the CLIs again when a refresh is forced', async () => {
    answers.usageStatus = () => ({ claude: usage(), codex: usage({ engine: 'codex' }) });
    hooks.managedAgents.mockResolvedValue([]);
    await loadUsage(true);
    expect(calls()).toEqual([['usageStatus', { force: true }]]);
  });

  it('still lists the other logins when one extra account cannot be read, with that account’s error', async () => {
    answers.usageStatus = () => ({ claude: usage(), codex: usage({ engine: 'codex' }) });
    answers.accountUsage = () => {
      throw new Error('config folder is gone');
    };
    hooks.managedAgents.mockResolvedValue([
      {
        id: 'acc-2',
        name: 'Work',
        backend: 'codex',
        agent_source: 'custom',
        enabled: true,
        env: [{ name: 'CODEX_HOME', value: 'D:/accounts/work' }],
      },
    ]);
    const accounts = await loadUsage();
    expect([accounts.length, accounts[2]]).toEqual([
      3,
      expect.objectContaining({
        id: 'acc-2',
        engine: 'codex',
        loggedIn: false,
        bars: [],
        error: 'config folder is gone',
      }),
    ]);
  });

  it('lists the CLIs’ own logins when the agent catalog cannot be read', async () => {
    answers.usageStatus = () => ({ claude: usage(), codex: usage({ engine: 'codex' }) });
    hooks.managedAgents.mockRejectedValue(new Error('backend offline'));
    expect((await loadUsage()).map((account) => account.id)).toEqual(['claude', 'codex']);
  });

  it('fails as a whole when the usage itself cannot be read', async () => {
    answers.usageStatus = () => {
      throw new Error('usage unavailable');
    };
    await expect(loadUsage()).rejects.toThrow('usage unavailable');
  });
});

describe('stopping a running conversation', () => {
  beforeEach(() => {
    answers.taskStop = () => null;
    hooks.stop.mockResolvedValue({ runtime: {} });
    hooks.restartRuntime.mockResolvedValue({ runtime: {} });
  });

  it('stops the follow-up, cancels the reply being written, and ends sub-agents, in that order', async () => {
    const order: string[] = [];
    answers.taskStop = () => order.push('taskStop');
    hooks.getConversation.mockImplementation(async () => {
      order.push('get');
      return { id: 'c1', runtime: { turn_id: 'turn-7' } };
    });
    hooks.stop.mockImplementation(async () => {
      order.push('stop');
      return { runtime: {} };
    });
    hooks.restartRuntime.mockImplementation(async () => {
      order.push('restart');
      return { runtime: {} };
    });
    expect(await stopConversation('c1')).toEqual({ cancelled: true });
    expect(order).toEqual(['taskStop', 'get', 'stop', 'restart']);
    expect(hooks.stop).toHaveBeenCalledWith({ conversation_id: 'c1', turn_id: 'turn-7' });
  });

  it('only stops the follow-up when no reply is being written (between two replies)', async () => {
    hooks.getConversation.mockResolvedValue({ id: 'c1', runtime: { turn_id: null } });
    expect(await stopConversation('c1')).toEqual({ cancelled: false });
    expect(calls()).toEqual([['taskStop', { conversationId: 'c1' }]]);
    expect([hooks.stop.mock.calls.length, hooks.restartRuntime.mock.calls.length]).toEqual([0, 0]);
  });

  it('reports a reply that could not be cancelled', async () => {
    hooks.getConversation.mockResolvedValue({ id: 'c1', runtime: { turn_id: 'turn-7' } });
    hooks.stop.mockRejectedValue(new Error('backend not connected'));
    await expect(stopConversation('c1')).rejects.toThrow('backend not connected');
    expect(hooks.restartRuntime).not.toHaveBeenCalled();
  });

  it('counts the reply as stopped even when ending the sub-agents fails', async () => {
    hooks.getConversation.mockResolvedValue({ id: 'c1', runtime: { turn_id: 'turn-7' } });
    hooks.restartRuntime.mockRejectedValue(new Error('restart failed'));
    expect(await stopConversation('c1')).toEqual({ cancelled: true });
  });
});

describe('messages', () => {
  it('marks a message as read with the Messages list’s own action', async () => {
    answers.inboxAction = () => ({ messages: [] });
    await markMessageRead('gmail-me:42');
    expect(calls()).toEqual([['inboxAction', { key: 'gmail-me:42', action: 'read' }]]);
  });

  it('pauses and resumes the first mailbox scan', async () => {
    answers.inboxBackfill = () => ({ running: true });
    await setBackfillPaused(true);
    await setBackfillPaused(false);
    expect(calls()).toEqual([
      ['inboxBackfill', { op: 'pause' }],
      ['inboxBackfill', { op: 'resume' }],
    ]);
  });
});
