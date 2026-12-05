import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ICronJob } from '@/common/adapter/ipcBridge';
import type { DeskAssistantState, InboxMessage } from '@/common/platformTypes';

/**
 * The modules added to the desk assistant (scheduled tasks, applications, usage, the mailbox scan, unread messages,
 * stopping a conversation), from the page down to the interfaces: what is shown, and what each button asks for.
 */

const hooks = vi.hoisted(() => ({
  listJobs: vi.fn(),
  updateJob: vi.fn(),
  runNow: vi.fn(),
  getConversation: vi.fn(),
  stop: vi.fn(),
  restartRuntime: vi.fn(),
}));

vi.mock('react-i18next', () => {
  const t = (key: string, options?: Record<string, unknown>): string =>
    options ? `${key}|${JSON.stringify(options)}` : key;
  const i18n = { language: 'zh-CN' };
  return { useTranslation: () => ({ t, i18n }) };
});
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
    sendMessage: { invoke: vi.fn() },
    ensureRuntime: { invoke: vi.fn() },
  },
  acpConversation: { getManagedAgents: { invoke: async () => [] } },
  deskAssistant: {
    stateChanged: { on: () => () => {} },
    attention: { on: () => () => {} },
    collapsed: { on: () => () => {} },
    dragEnded: { on: () => () => {} },
  },
}));
vi.mock('@renderer/pages/deskAssistant/mailCommand', () => ({
  NoMailAgentError: class NoMailAgentError extends Error {},
  sendMailInstruction: vi.fn(),
  watchMailInstruction: vi.fn(() => () => {}),
}));

import DeskAssistantPage from '@renderer/pages/deskAssistant';

const NOW = Date.now();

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
    state: { next_run_at_ms: NOW + 3_600_000, run_count: 0, retry_count: 0, max_retries: 0, queue_enabled: false },
    ...patch,
  }) as ICronJob;

const mail = (patch: Partial<InboxMessage> = {}): InboxMessage => ({
  key: 'gmail-me:9',
  accountId: 'gmail-me',
  provider: 'gmail',
  from: 'Carol <carol@y.com>',
  subject: 'Contract draft',
  preview: '',
  receivedAt: new Date(NOW - 20 * 60_000).toISOString(),
  unread: true,
  isAd: false,
  link: null,
  ...patch,
});

const BASE: DeskAssistantState = {
  tasks: [
    {
      conversationId: 'c-run',
      title: 'Nightly import',
      project: 'Shop',
      state: 'running',
      since: NOW - 60_000,
      snippet: '',
    },
  ],
  reminders: [],
  unreadCount: 3,
  unread: [mail(), mail({ key: 'gmail-me:10', subject: 'Meeting on Friday' })],
  backfill: { running: true, paused: false, from: '2026-06-01', total: 400, done: 100, error: null },
};

let state: DeskAssistantState = BASE;
let answers: Record<string, (payload: Record<string, unknown>) => unknown> = {};
const request = vi.fn(async (action: string, payload: Record<string, unknown> = {}): Promise<unknown> => {
  if (action === 'deskAssistantState') return state;
  if (action === 'deskAssistantWindow')
    return payload.op === 'expand' ? { anchor: { horizontal: 'right', vertical: 'bottom' } } : null;
  const answer = answers[action];
  return answer ? answer(payload) : null;
});
const requests = (action: string): unknown[] =>
  request.mock.calls.filter(([name]) => name === action).map(([, payload]) => payload);

async function openTab(name: string): Promise<void> {
  render(<DeskAssistantPage />);
  await waitFor(() => expect(requests('deskAssistantState').length).toBeGreaterThan(0));
  fireEvent.click(screen.getByTestId('desk-ball'));
  await screen.findByTestId('desk-panel');
  if (name !== 'messages') fireEvent.click(screen.getByTestId(`desk-tab-${name}`));
}

beforeEach(() => {
  state = BASE;
  request.mockClear();
  for (const mock of Object.values(hooks)) mock.mockReset();
  hooks.listJobs.mockResolvedValue([job({ id: 'j1' }), job({ id: 'j2', name: 'Backup', enabled: false })]);
  answers = {
    appsList: () => [
      { id: 'shop', name: 'Shop', url: 'http://localhost:1', launch: { command: 'C:/shop.exe', args: [] } },
      { id: 'wiki', name: 'Wiki', url: 'http://localhost:2' },
    ],
    appHealth: ({ id }) => ({ online: id === 'wiki' }),
    usageStatus: () => ({
      claude: {
        engine: 'claude',
        loggedIn: true,
        email: 'me@x.com',
        plan: 'Max',
        windows: [{ kind: 'week', label: '', usedPercent: 63, resetsAt: null, resetsText: 'Mon 9am' }],
        error: null,
      },
      codex: { engine: 'codex', loggedIn: false, email: null, plan: null, windows: [], error: null },
    }),
  };
  window.workbarnAPI = { request } as unknown as Window['workbarnAPI'];
});

afterEach(() => {
  cleanup();
  delete window.workbarnAPI;
});

describe('reading on demand', () => {
  it('asks nothing of the on-demand modules while their tab is not shown', async () => {
    await openTab('messages');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([hooks.listJobs.mock.calls.length, requests('appsList').length, requests('usageStatus').length]).toEqual([
      0, 0, 0,
    ]);
  });
});

describe('the scheduled tasks tab', () => {
  it('lists every task with when it runs next, how the last run went, and a switch that shows whether it is on', async () => {
    await openTab('cron');
    const first = await screen.findByTestId('desk-cron-j1');
    expect(first.textContent).toContain('Weekly report');
    expect(first.textContent).toMatch(/desk\.cron\.next\|.* · desk\.cron\.never/);
    expect(screen.getByTestId('desk-cron-j2').textContent).toContain('desk.cron.off');
    expect(['j1', 'j2'].map((id) => screen.getByTestId(`desk-cron-toggle-${id}`).getAttribute('aria-checked'))).toEqual(
      ['true', 'false']
    );
  });

  it('says how many tasks are on, on top of the list', async () => {
    await openTab('cron');
    await screen.findByTestId('desk-cron-j1');
    expect(screen.getByTestId('desk-summary-left').textContent).toBe('desk.summary.cron|{"enabled":1,"total":2}');
  });

  it('shows three placeholder rows while the tasks are read for the first time, not "no tasks"', async () => {
    let answer: (jobs: ICronJob[]) => void = () => {};
    hooks.listJobs.mockReturnValue(new Promise<ICronJob[]>((resolve) => (answer = resolve)));
    await openTab('cron');
    expect(screen.getAllByTestId('desk-skeleton-row')).toHaveLength(3);
    expect(screen.queryByTestId('desk-empty')).toBeNull();
    await act(async () => answer([job({ id: 'j1' })]));
    await screen.findByTestId('desk-cron-j1');
    expect(screen.queryByTestId('desk-skeleton')).toBeNull();
  });

  it('switches a task off with the cron API and shows it as off', async () => {
    hooks.updateJob.mockResolvedValue(job({ id: 'j1', enabled: false }));
    await openTab('cron');
    fireEvent.click(await screen.findByTestId('desk-cron-toggle-j1'));
    await waitFor(() => expect(hooks.updateJob).toHaveBeenCalledWith({ job_id: 'j1', updates: { enabled: false } }));
    await waitFor(() => expect(screen.getByTestId('desk-cron-j1').textContent).toContain('desk.cron.off'));
    expect(screen.getByTestId('desk-cron-toggle-j1').getAttribute('aria-checked')).toBe('false');
  });

  it('does not open the task when its switch or its button is double-clicked', async () => {
    await openTab('cron');
    fireEvent.doubleClick(await screen.findByTestId('desk-cron-toggle-j1'));
    expect(requests('deskAssistantOpen')).toEqual([]);
  });

  it('runs a task now and says so', async () => {
    hooks.runNow.mockResolvedValue({ conversation_id: 'c9' });
    await openTab('cron');
    fireEvent.click(await screen.findByTestId('desk-cron-run-j1'));
    await waitFor(() => expect(hooks.runNow).toHaveBeenCalledWith({ job_id: 'j1' }));
    expect((await screen.findByTestId('desk-op-cron:j1:run')).textContent).toBe('desk.cron.started');
  });

  it('shows why a task could not be run', async () => {
    hooks.runNow.mockRejectedValue(new Error('agent is missing'));
    await openTab('cron');
    fireEvent.click(await screen.findByTestId('desk-cron-run-j1'));
    await waitFor(() => expect(screen.getByTestId('desk-op-cron:j1:run').textContent).toContain('agent is missing'));
  });

  it('opens the task’s detail page in the main window on a double-click, but not from its buttons', async () => {
    await openTab('cron');
    fireEvent.doubleClick(await screen.findByTestId('desk-cron-run-j1'));
    expect(requests('deskAssistantOpen')).toEqual([]);
    fireEvent.doubleClick(screen.getByTestId('desk-cron-j1'));
    await waitFor(() => expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'cron', jobId: 'j1' } }]));
  });

  it('says why the tasks could not be read and reads again on retry', async () => {
    hooks.listJobs.mockRejectedValueOnce(new Error('backend offline'));
    await openTab('cron');
    expect((await screen.findByTestId('desk-cron-error')).textContent).toContain('backend offline');
    fireEvent.click(screen.getByTestId('desk-cron-retry'));
    await screen.findByTestId('desk-cron-j1');
  });

  it('explains an empty list in words', async () => {
    hooks.listJobs.mockResolvedValue([]);
    await openTab('cron');
    expect((await screen.findByTestId('desk-empty')).textContent).toBe('desk.empty.cron');
  });
});

describe('the applications tab', () => {
  it('lists the applications with whether each service is running', async () => {
    await openTab('apps');
    await waitFor(() => expect(screen.getByTestId('desk-app-shop').textContent).toContain('desk.apps.offline'));
    expect(screen.getByTestId('desk-app-wiki').textContent).toContain('desk.apps.online');
    expect(screen.getByTestId('desk-summary-left').textContent).toBe('desk.summary.apps|{"running":1,"total":2}');
  });

  it('lists the names at once and says "checking" for each service until its own answer is there', async () => {
    const answerOf: Record<string, (value: { online: boolean }) => void> = {};
    answers.appHealth = ({ id }) => new Promise((resolve) => (answerOf[String(id)] = resolve));
    await openTab('apps');
    const shop = await screen.findByTestId('desk-app-shop');
    expect([shop.textContent, screen.getByTestId('desk-app-wiki').textContent]).toEqual([
      expect.stringContaining('desk.apps.checking'),
      expect.stringContaining('desk.apps.checking'),
    ]);
    // One service answers; the other row still waits for its own.
    await act(async () => answerOf.wiki({ online: true }));
    await waitFor(() => expect(screen.getByTestId('desk-app-wiki').textContent).toContain('desk.apps.online'));
    expect(screen.getByTestId('desk-app-shop').textContent).toContain('desk.apps.checking');
    await act(async () => answerOf.shop({ online: false }));
    await screen.findByTestId('desk-app-start-shop');
  });

  it('offers to start only an application that has a start program and is not running', async () => {
    answers.appHealth = () => ({ online: false });
    await openTab('apps');
    await screen.findByTestId('desk-app-start-shop');
    expect(screen.queryByTestId('desk-app-start-wiki')).toBeNull();
    expect(screen.getByTestId('desk-app-wiki').textContent).toContain('desk.apps.noLauncher');
  });

  it('starts the service through the application library and shows it as running', async () => {
    answers.appStart = () => ({ started: true });
    await openTab('apps');
    fireEvent.click(await screen.findByTestId('desk-app-start-shop'));
    await waitFor(() => expect(requests('appStart')).toEqual([{ id: 'shop' }]));
    await waitFor(() => expect(screen.getByTestId('desk-app-shop').textContent).toContain('desk.apps.online'));
    // Once it runs, the row offers to open it instead.
    expect([screen.queryByTestId('desk-app-start-shop'), screen.getByTestId('desk-app-open-shop').textContent]).toEqual(
      [null, 'desk.apps.open']
    );
  });

  it('says "starting" in place of the button while the service starts, with nothing to press twice', async () => {
    let started: (value: unknown) => void = () => {};
    answers.appStart = () => new Promise((resolve) => (started = resolve));
    await openTab('apps');
    fireEvent.click(await screen.findByTestId('desk-app-start-shop'));
    const pending = await screen.findByTestId('desk-app-starting-shop');
    expect([pending.textContent, pending.hasAttribute('disabled')]).toEqual(['desk.apps.startingShort', true]);
    expect(screen.getByTestId('desk-app-shop').textContent).toContain('desk.apps.starting');
    await act(async () => started({ started: true }));
  });

  it('shows why a service did not start', async () => {
    answers.appStart = () => {
      throw new Error('Application executable is missing.');
    };
    await openTab('apps');
    fireEvent.click(await screen.findByTestId('desk-app-start-shop'));
    await waitFor(() =>
      expect(screen.getByTestId('desk-app-shop').textContent).toContain(
        'desk.apps.startFailed|{"reason":"Application executable is missing."}'
      )
    );
    // It can be started again from the same place.
    expect(screen.getByTestId('desk-app-start-shop')).toBeTruthy();
  });

  it('opens an application in the main window', async () => {
    await openTab('apps');
    fireEvent.click(await screen.findByTestId('desk-app-open-wiki'));
    await waitFor(() => expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'app', appId: 'wiki' } }]));
  });
});

describe('the status tab', () => {
  it('stops a running conversation the way the chat’s stop button does', async () => {
    hooks.getConversation.mockResolvedValue({ id: 'c-run', runtime: { turn_id: 'turn-3' } });
    hooks.stop.mockResolvedValue({ runtime: {} });
    hooks.restartRuntime.mockResolvedValue({ runtime: {} });
    await openTab('status');
    fireEvent.click(screen.getByTestId('desk-stop-task:c-run'));
    await waitFor(() => expect(hooks.stop).toHaveBeenCalledWith({ conversation_id: 'c-run', turn_id: 'turn-3' }));
    expect(requests('taskStop')).toEqual([{ conversationId: 'c-run' }]);
    expect((await screen.findByTestId('desk-status-task:c-run')).textContent).toBe('desk.running.stopped');
  });

  it('shows why a conversation could not be stopped', async () => {
    hooks.getConversation.mockResolvedValue({ id: 'c-run', runtime: { turn_id: 'turn-3' } });
    hooks.stop.mockRejectedValue(new Error('backend not connected'));
    await openTab('status');
    fireEvent.click(screen.getByTestId('desk-stop-task:c-run'));
    await waitFor(() =>
      expect(screen.getByTestId('desk-status-task:c-run').textContent).toContain('backend not connected')
    );
  });

  it('shows the usage of each login as a bar with its percentage and reset', async () => {
    await openTab('status');
    const bar = await screen.findByTestId('desk-usage-bar-claude-0');
    expect(bar.textContent).toContain('Claude');
    expect(bar.textContent).toContain('63%');
    expect(bar.textContent).toContain('settings.usage.week · settings.usage.resets|{"time":"Mon 9am"}');
    const progress = within(bar).getByRole('progressbar');
    expect([progress.getAttribute('aria-valuenow'), progress.getAttribute('data-tone')]).toEqual(['63', 'normal']);
    expect(screen.getByTestId('desk-usage-codex').textContent).toContain('settings.usage.loggedOut');
  });

  it.each([
    [74, 'normal'],
    [81, 'warning'],
    [95, 'danger'],
  ])('draws a bar that is %i %% full as %s', async (usedPercent, tone) => {
    answers.usageStatus = () => ({
      claude: {
        engine: 'claude',
        loggedIn: true,
        email: null,
        plan: null,
        windows: [{ kind: 'week', label: '', usedPercent, resetsAt: null }],
        error: null,
      },
    });
    await openTab('status');
    const bar = await screen.findByTestId('desk-usage-bar-claude-0');
    expect(within(bar).getByRole('progressbar').getAttribute('data-tone')).toBe(tone);
  });

  it('says when the numbers were read: the oldest of the logins shown', async () => {
    const login = (engine: string, checkedAt: string) => ({
      engine,
      loggedIn: true,
      email: null,
      plan: null,
      windows: engine === 'gemini' ? [] : [{ kind: 'week', label: '', usedPercent: 5, resetsAt: null }],
      error: null,
      checkedAt,
    });
    answers.usageStatus = () => ({
      claude: login('claude', '2020-01-02T10:00:00Z'),
      codex: login('codex', '2020-01-03T10:00:00Z'),
      gemini: login('gemini', '2019-01-01T10:00:00Z'),
    });
    await openTab('status');
    expect((await screen.findByTestId('desk-usage-checked')).textContent).toContain(
      JSON.stringify({ time: new Date('2020-01-02T10:00:00Z').toLocaleString() })
    );
  });

  it('groups the status tab: running conversations, usage, the first tidy-up of the mailboxes', async () => {
    await openTab('status');
    await screen.findByTestId('desk-usage-claude');
    expect(screen.getByTestId('desk-list-status').textContent).toMatch(
      /desk\.groups\.running.*desk\.groups\.usage.*desk\.groups\.backfill/
    );
  });

  it('says the scan is getting ready while its size is not known yet', async () => {
    state = { ...BASE, backfill: { ...BASE.backfill!, total: 0, done: 0 } };
    await openTab('status');
    expect(screen.getByTestId('desk-backfill-progress').textContent).toBe('desk.backfill.preparing');
  });

  it('asks the CLIs again on refresh', async () => {
    await openTab('status');
    await screen.findByTestId('desk-usage-claude');
    fireEvent.click(screen.getByTestId('desk-usage-refresh'));
    await waitFor(() => expect(requests('usageStatus')).toEqual([{ force: false }, { force: true }]));
  });

  it('shows the first mailbox scan with its progress and pauses it', async () => {
    answers.inboxBackfill = () => ({ ...BASE.backfill, paused: true });
    await openTab('status');
    expect(screen.getByTestId('desk-backfill').textContent).toContain(
      'desk.backfill.progress|{"done":100,"total":400}'
    );
    fireEvent.click(screen.getByTestId('desk-backfill-toggle'));
    await waitFor(() => expect(requests('inboxBackfill')).toEqual([{ op: 'pause' }]));
  });

  it('offers to resume a paused scan', async () => {
    state = { ...BASE, backfill: { ...BASE.backfill!, running: false, paused: true } };
    answers.inboxBackfill = () => BASE.backfill;
    await openTab('status');
    expect(screen.getByTestId('desk-backfill-toggle').textContent).toBe('desk.backfill.resume');
    fireEvent.click(screen.getByTestId('desk-backfill-toggle'));
    await waitFor(() => expect(requests('inboxBackfill')).toEqual([{ op: 'resume' }]));
  });

  it('shows nothing about the scan when none is going on', async () => {
    state = { ...BASE, backfill: { ...BASE.backfill!, running: false } };
    await openTab('status');
    expect(screen.queryByTestId('desk-backfill')).toBeNull();
  });
});

describe('unread messages on the messages tab', () => {
  it('lists the newest unread messages with sender, subject and age', async () => {
    await openTab('messages');
    const row = screen.getByTestId('desk-unread-gmail-me:9');
    expect(row.textContent).toContain('Contract draft');
    expect(row.textContent).toContain('Carol');
    expect(row.textContent).toContain('desk.time.minutes|{"count":20}');
  });

  it('marks a message as read with the Messages list’s action; it leaves the list and the count goes down', async () => {
    answers.inboxAction = () => ({ messages: [] });
    await openTab('messages');
    expect(screen.getByTestId('desk-summary-right').textContent).toBe('desk.summary.unread|{"count":3}');
    fireEvent.click(screen.getByTestId('desk-unread-read-gmail-me:9'));
    await waitFor(() => expect(screen.queryByTestId('desk-unread-gmail-me:9')).toBeNull());
    expect(screen.getByTestId('desk-summary-right').textContent).toBe('desk.summary.unread|{"count":2}');
    expect(requests('inboxAction')).toEqual([{ key: 'gmail-me:9', action: 'read' }]);
    expect(screen.getByTestId('desk-unread-gmail-me:10')).toBeTruthy();
  });

  it('keeps the message and shows the reason when it could not be marked as read', async () => {
    answers.inboxAction = () => {
      throw new Error('mailbox offline');
    };
    await openTab('messages');
    fireEvent.click(screen.getByTestId('desk-unread-read-gmail-me:9'));
    await waitFor(() => expect(screen.getByTestId('desk-op-read:gmail-me:9').textContent).toContain('mailbox offline'));
    expect(screen.getByTestId('desk-unread-gmail-me:9')).toBeTruthy();
  });

  it('opens the message in the main window on a double-click', async () => {
    await openTab('messages');
    fireEvent.doubleClick(screen.getByTestId('desk-unread-gmail-me:10'));
    await waitFor(() =>
      expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'message', key: 'gmail-me:10' } }])
    );
  });

  it('does not call an empty messages tab empty while unread messages are listed', async () => {
    await openTab('messages');
    expect(screen.queryByTestId('desk-empty')).toBeNull();
  });
});
