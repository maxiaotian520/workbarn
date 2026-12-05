import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { DeskAssistantState, InboxMessage, InboxReminder } from '@/common/platformTypes';
import {
  ON_SCREEN_DELAY_MS,
  resetDeskOnScreenForTest,
  useDeskOnScreen,
} from '@renderer/pages/conversation/platforms/useDeskOnScreen';

const api = vi.hoisted(() => ({
  listCronJobs: vi.fn(),
  setCronJobEnabled: vi.fn(),
  runCronJobNow: vi.fn(),
  listApps: vi.fn(),
  isAppOnline: vi.fn(),
  startApp: vi.fn(),
  loadUsage: vi.fn(),
  stopConversation: vi.fn(),
  markMessageRead: vi.fn(),
  setBackfillPaused: vi.fn(),
  pushState: null as null | ((state: unknown) => void),
}));

vi.mock('@renderer/pages/deskAssistant/deskModulesApi', async () => {
  const actual = await vi.importActual<typeof import('@renderer/pages/deskAssistant/deskModulesApi')>(
    '@renderer/pages/deskAssistant/deskModulesApi'
  );
  return {
    sortCronJobs: actual.sortCronJobs,
    toDeskApp: actual.toDeskApp,
    listCronJobs: () => api.listCronJobs(),
    setCronJobEnabled: (id: string, enabled: boolean) => api.setCronJobEnabled(id, enabled),
    runCronJobNow: (id: string) => api.runCronJobNow(id),
    listApps: () => api.listApps(),
    isAppOnline: (id: string) => api.isAppOnline(id),
    startApp: (id: string) => api.startApp(id),
    loadUsage: (force?: boolean) => api.loadUsage(force),
    stopConversation: (id: string) => api.stopConversation(id),
    markMessageRead: (key: string) => api.markMessageRead(key),
    setBackfillPaused: (paused: boolean) => api.setBackfillPaused(paused),
  };
});
vi.mock('@/common/adapter/ipcBridge', () => ({
  cron: {},
  conversation: {},
  acpConversation: {},
  deskAssistant: {
    stateChanged: {
      on: (listener: (state: unknown) => void) => {
        api.pushState = listener;
        return () => {
          api.pushState = null;
        };
      },
    },
  },
}));

import type { DeskApp, DeskCronJob, DeskUsageAccount } from '@renderer/pages/deskAssistant/deskModulesApi';
import { BACKFILL_OP, readOp, stopOp, useDeskActions } from '@renderer/pages/deskAssistant/hooks/useDeskActions';
import { APPS_REFRESH_MS, appStartOp, useDeskApps } from '@renderer/pages/deskAssistant/hooks/useDeskApps';
import { CRON_REFRESH_MS, cronRunOp, cronToggleOp, useDeskCron } from '@renderer/pages/deskAssistant/hooks/useDeskCron';
import { useDeskOps, useDeskResource } from '@renderer/pages/deskAssistant/hooks/useDeskOps';
import { useDeskState } from '@renderer/pages/deskAssistant/hooks/useDeskState';
import { USAGE_POLL_MS, useDeskUsage } from '@renderer/pages/deskAssistant/hooks/useDeskUsage';

const cronJob = (patch: Partial<DeskCronJob> & { id: string }): DeskCronJob => ({
  name: patch.id,
  enabled: true,
  schedule: 'daily',
  nextRunAt: 5000,
  conversationId: 'c1',
  conversationTitle: '',
  ...patch,
});
const installed = (id: string, launch = true) => ({
  id,
  name: id,
  url: 'http://localhost:1',
  workspace: '',
  projectId: '',
  installedAt: '',
  microphone: false,
  ...(launch ? { launch: { command: 'C:/app.exe', args: [] } } : {}),
});
const account = (id: string): DeskUsageAccount => ({
  id,
  engine: 'claude',
  name: '',
  loggedIn: true,
  email: null,
  plan: null,
  bars: [],
  error: null,
});

beforeEach(() => {
  for (const value of Object.values(api)) if (typeof value === 'function' && 'mockReset' in value) value.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.workbarnAPI;
});

describe('operations of a module', () => {
  it('go from running to done', async () => {
    const { result } = renderHook(() => useDeskOps());
    let finish: () => void = () => {};
    let outcome: Promise<boolean> = Promise.resolve(false);
    act(() => {
      outcome = result.current.run('op', () => new Promise<void>((resolve) => (finish = resolve)));
    });
    expect([result.current.ops.op, result.current.busy]).toEqual([{ phase: 'running' }, true]);
    await act(async () => {
      finish();
      await outcome;
    });
    expect([result.current.ops.op.phase, result.current.busy, await outcome]).toEqual(['done', false, true]);
  });

  it('keep the reason when they fail, and report the failure to the caller', async () => {
    const { result } = renderHook(() => useDeskOps());
    let ok = true;
    await act(async () => {
      ok = await result.current.run('op', async () => {
        throw new Error('service did not start');
      });
    });
    expect([ok, result.current.ops.op]).toEqual([false, { phase: 'failed', reason: 'service did not start' }]);
  });

  it('are not started a second time while they run', async () => {
    const { result } = renderHook(() => useDeskOps());
    const work = vi.fn(() => new Promise<void>(() => {}));
    let second = true;
    await act(async () => {
      void result.current.run('op', work);
      second = await result.current.run('op', work);
    });
    expect([work.mock.calls.length, second]).toEqual([1, false]);
  });
});

describe('the data of a module', () => {
  it('is not read while the module is not on screen, and read once it is', async () => {
    const load = vi.fn(async () => ['a']);
    const { result, rerender } = renderHook(({ active }) => useDeskResource(active, load), {
      initialProps: { active: false },
    });
    expect([load.mock.calls.length, result.current.data]).toEqual([0, undefined]);
    rerender({ active: true });
    await waitFor(() => expect(result.current.data).toEqual(['a']));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('is read again on its interval while on screen, and no longer after the module left the screen', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => ['a']);
    const { rerender } = renderHook(({ active }) => useDeskResource(active, load, 1000), {
      initialProps: { active: true },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(load).toHaveBeenCalledTimes(3);
    rerender({ active: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('keeps what was read before when a later read fails, and says why', async () => {
    const load = vi.fn<() => Promise<string[]>>().mockResolvedValueOnce(['a']);
    const { result } = renderHook(() => useDeskResource(true, load));
    await waitFor(() => expect(result.current.data).toEqual(['a']));
    load.mockRejectedValueOnce(new Error('backend offline'));
    await act(async () => {
      await result.current.reload();
    });
    expect([result.current.data, result.current.error, result.current.loading]).toEqual([
      ['a'],
      'backend offline',
      false,
    ]);
  });

  it('ignores a slow read that finishes after a newer one', async () => {
    let finishSlow: (value: string[]) => void = () => {};
    const load = vi
      .fn<() => Promise<string[]>>()
      .mockImplementationOnce(() => new Promise((resolve) => (finishSlow = resolve)))
      .mockResolvedValueOnce(['new']);
    const { result } = renderHook(() => useDeskResource(true, load));
    await act(async () => {
      await result.current.reload();
    });
    await act(async () => finishSlow(['old']));
    expect(result.current.data).toEqual(['new']);
  });
});

describe('the scheduled tasks module', () => {
  it('reads the tasks only once its tab is shown', async () => {
    api.listCronJobs.mockResolvedValue([cronJob({ id: 'a' })]);
    const { result, rerender } = renderHook(({ active }) => useDeskCron(active), { initialProps: { active: false } });
    expect(api.listCronJobs).not.toHaveBeenCalled();
    rerender({ active: true });
    await waitFor(() => expect(result.current.jobs.map((job) => job.id)).toEqual(['a']));
  });

  it('keeps the list up to date while it is shown', async () => {
    vi.useFakeTimers();
    api.listCronJobs.mockResolvedValue([]);
    renderHook(() => useDeskCron(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CRON_REFRESH_MS + 100);
    });
    expect(api.listCronJobs).toHaveBeenCalledTimes(2);
  });

  it('switches a task off and shows it as off without reading the whole list again', async () => {
    api.listCronJobs.mockResolvedValue([cronJob({ id: 'a' }), cronJob({ id: 'b', nextRunAt: 9000 })]);
    api.setCronJobEnabled.mockResolvedValue(cronJob({ id: 'a', enabled: false }));
    const { result } = renderHook(() => useDeskCron(true));
    await waitFor(() => expect(result.current.jobs).toHaveLength(2));
    await act(async () => {
      await result.current.setEnabled('a', false);
    });
    expect(api.setCronJobEnabled).toHaveBeenCalledWith('a', false);
    // Switched-off tasks go below the enabled ones.
    expect(result.current.jobs.map((job) => [job.id, job.enabled])).toEqual([
      ['b', true],
      ['a', false],
    ]);
    expect([result.current.ops[cronToggleOp('a')].phase, api.listCronJobs.mock.calls.length]).toEqual(['done', 1]);
  });

  it('keeps the task as it was and gives the reason when switching fails', async () => {
    api.listCronJobs.mockResolvedValue([cronJob({ id: 'a' })]);
    api.setCronJobEnabled.mockRejectedValue(new Error('job is locked'));
    const { result } = renderHook(() => useDeskCron(true));
    await waitFor(() => expect(result.current.jobs).toHaveLength(1));
    await act(async () => {
      await result.current.setEnabled('a', false);
    });
    expect([result.current.jobs[0].enabled, result.current.ops[cronToggleOp('a')]]).toEqual([
      true,
      { phase: 'failed', reason: 'job is locked' },
    ]);
  });

  it('runs a task now and then reads the list again for its new last and next run', async () => {
    api.listCronJobs.mockResolvedValue([cronJob({ id: 'a' })]);
    api.runCronJobNow.mockResolvedValue(undefined);
    const { result } = renderHook(() => useDeskCron(true));
    await waitFor(() => expect(result.current.jobs).toHaveLength(1));
    await act(async () => {
      await result.current.runNow('a');
    });
    expect([
      api.runCronJobNow.mock.calls,
      api.listCronJobs.mock.calls.length,
      result.current.ops[cronRunOp('a')].phase,
    ]).toEqual([[['a']], 2, 'done']);
  });

  it('says why the list could not be read', async () => {
    api.listCronJobs.mockRejectedValue(new Error('backend offline'));
    const { result } = renderHook(() => useDeskCron(true));
    await waitFor(() => expect(result.current.error).toBe('backend offline'));
    expect(result.current.jobs).toEqual([]);
  });
});

describe('the applications module', () => {
  it('lists the library’s applications with whether each service answers', async () => {
    api.listApps.mockResolvedValue([installed('shop'), installed('wiki', false)]);
    api.isAppOnline.mockImplementation(async (id: string) => id === 'wiki');
    const { result } = renderHook(() => useDeskApps(true));
    await waitFor(() =>
      expect(result.current.apps).toEqual<DeskApp[]>([
        { id: 'shop', name: 'shop', canStart: true, online: false },
        { id: 'wiki', name: 'wiki', canStart: false, online: true },
      ])
    );
  });

  it('lists the names before any service has answered, and fills in each answer as it arrives', async () => {
    const answer: Record<string, (online: boolean) => void> = {};
    api.listApps.mockResolvedValue([installed('slow'), installed('quick')]);
    api.isAppOnline.mockImplementation((id: string) => new Promise<boolean>((resolve) => (answer[id] = resolve)));
    const { result } = renderHook(() => useDeskApps(true));
    await waitFor(() => expect(result.current.apps).toHaveLength(2));
    expect([result.current.loading, result.current.apps.map((app) => app.online)]).toEqual([false, [null, null]]);
    await act(async () => answer.quick(true));
    expect(result.current.apps.map((app) => [app.id, app.online])).toEqual([
      ['slow', null],
      ['quick', true],
    ]);
    await act(async () => answer.slow(false));
    expect(result.current.apps.map((app) => app.online)).toEqual([false, true]);
  });

  it('shows what each service answered last while it asks again, instead of "checking" once more', async () => {
    vi.useFakeTimers();
    api.listApps.mockResolvedValue([installed('shop')]);
    api.isAppOnline.mockResolvedValueOnce(true).mockReturnValue(new Promise<boolean>(() => {}));
    const { result } = renderHook(() => useDeskApps(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current.apps[0].online).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(APPS_REFRESH_MS + 10);
    });
    expect([api.listApps.mock.calls.length, result.current.apps[0].online]).toEqual([2, true]);
  });

  it('keeps an answer that arrives before the list itself is stored', async () => {
    api.listApps.mockResolvedValue([installed('shop')]);
    // Answers at once, in the same tick the list is returned.
    api.isAppOnline.mockResolvedValue(true);
    const { result } = renderHook(() => useDeskApps(true));
    await waitFor(() => expect(result.current.apps.map((app) => app.online)).toEqual([true]));
  });

  it('reads nothing while its tab is not shown', () => {
    renderHook(() => useDeskApps(false));
    expect(api.listApps).not.toHaveBeenCalled();
  });

  it('starts a service and shows the application as running once it answers', async () => {
    api.listApps.mockResolvedValue([installed('shop')]);
    api.isAppOnline.mockResolvedValue(false);
    api.startApp.mockResolvedValue(undefined);
    const { result } = renderHook(() => useDeskApps(true));
    await waitFor(() => expect(result.current.apps).toHaveLength(1));
    await act(async () => {
      await result.current.start('shop');
    });
    expect([
      api.startApp.mock.calls,
      result.current.apps[0].online,
      result.current.ops[appStartOp('shop')].phase,
    ]).toEqual([[['shop']], true, 'done']);
  });

  it('leaves the application as not running and gives the reason when the start fails', async () => {
    api.listApps.mockResolvedValue([installed('shop')]);
    api.isAppOnline.mockResolvedValue(false);
    api.startApp.mockRejectedValue(new Error('Application executable is missing.'));
    const { result } = renderHook(() => useDeskApps(true));
    await waitFor(() => expect(result.current.apps).toHaveLength(1));
    await act(async () => {
      await result.current.start('shop');
    });
    expect([result.current.apps[0].online, result.current.ops[appStartOp('shop')]]).toEqual([
      false,
      { phase: 'failed', reason: 'Application executable is missing.' },
    ]);
  });
});

describe('the usage part of the status module', () => {
  it('asks the CLIs only once the status tab is shown, without forcing', async () => {
    api.loadUsage.mockResolvedValue([account('claude')]);
    const { result, rerender } = renderHook(({ active }) => useDeskUsage(active), { initialProps: { active: false } });
    expect(api.loadUsage).not.toHaveBeenCalled();
    rerender({ active: true });
    await waitFor(() => expect(result.current.accounts.map((row) => row.id)).toEqual(['claude']));
    expect(api.loadUsage).toHaveBeenCalledWith(false);
  });

  it('does not ask again when the tab is shown again shortly after', async () => {
    api.loadUsage.mockResolvedValue([account('claude')]);
    const { result, rerender } = renderHook(({ active }) => useDeskUsage(active), { initialProps: { active: true } });
    await waitFor(() => expect(result.current.accounts).toHaveLength(1));
    rerender({ active: false });
    rerender({ active: true });
    expect(api.loadUsage).toHaveBeenCalledTimes(1);
  });

  it('asks again once what it has is old', async () => {
    api.loadUsage.mockResolvedValue([account('claude')]);
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_000_000);
    const { result, rerender } = renderHook(({ active }) => useDeskUsage(active), { initialProps: { active: true } });
    await waitFor(() => expect(result.current.accounts).toHaveLength(1));
    rerender({ active: false });
    now.mockReturnValue(1_000_000 + USAGE_POLL_MS + 1);
    rerender({ active: true });
    await waitFor(() => expect(api.loadUsage).toHaveBeenCalledTimes(2));
    now.mockRestore();
  });

  it('picks up newer numbers by itself while shown, without forcing and without looking busy', async () => {
    vi.useFakeTimers();
    api.loadUsage.mockResolvedValueOnce([account('claude')]);
    const { result, rerender } = renderHook(({ active }) => useDeskUsage(active), { initialProps: { active: true } });
    expect(result.current.loading).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.loading).toBe(false);
    let answer: (accounts: DeskUsageAccount[]) => void = () => {};
    api.loadUsage.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    });
    expect(api.loadUsage.mock.calls).toEqual([[false], [false]]);
    expect(result.current.loading).toBe(false);
    await act(async () => {
      answer([account('claude'), account('codex')]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.accounts).toHaveLength(2);
    rerender({ active: false });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(USAGE_POLL_MS * 3);
    });
    expect(api.loadUsage).toHaveBeenCalledTimes(2);
  });

  it('forces the CLIs to be asked on refresh, and only for that one read', async () => {
    api.loadUsage.mockResolvedValue([account('claude')]);
    const { result } = renderHook(() => useDeskUsage(true));
    await waitFor(() => expect(result.current.accounts).toHaveLength(1));
    await act(async () => {
      await result.current.refresh();
    });
    expect(api.loadUsage.mock.calls.map(([force]) => force)).toEqual([false, true]);
  });

  it('says why usage could not be read', async () => {
    api.loadUsage.mockRejectedValue(new Error('usage unavailable'));
    const { result } = renderHook(() => useDeskUsage(true));
    await waitFor(() => expect(result.current.error).toBe('usage unavailable'));
  });
});

describe('operations on what the pushed state lists', () => {
  const setup = () => {
    const hideUnread = vi.fn();
    const reload = vi.fn();
    const hook = renderHook(() => useDeskActions({ hideUnread, reload }));
    return { hideUnread, reload, ...hook };
  };

  it('stops a running conversation and records that it was stopped', async () => {
    api.stopConversation.mockResolvedValue({ cancelled: true });
    const { result } = setup();
    await act(async () => {
      await result.current.stopTask('c1');
    });
    expect([api.stopConversation.mock.calls, result.current.ops[stopOp('c1')].phase]).toEqual([[['c1']], 'done']);
  });

  it('gives the reason when a conversation could not be stopped', async () => {
    api.stopConversation.mockRejectedValue(new Error('backend not connected'));
    const { result } = setup();
    await act(async () => {
      await result.current.stopTask('c1');
    });
    expect(result.current.ops[stopOp('c1')]).toEqual({ phase: 'failed', reason: 'backend not connected' });
  });

  it('marks a message as read, takes it off the list at once and refreshes the counts', async () => {
    api.markMessageRead.mockResolvedValue({});
    const { result, hideUnread, reload } = setup();
    await act(async () => {
      await result.current.markRead('gmail-me:42');
    });
    expect([api.markMessageRead.mock.calls, hideUnread.mock.calls, reload.mock.calls.length]).toEqual([
      [['gmail-me:42']],
      [['gmail-me:42']],
      1,
    ]);
  });

  it('leaves a message on the list when it could not be marked as read', async () => {
    api.markMessageRead.mockRejectedValue(new Error('mailbox offline'));
    const { result, hideUnread } = setup();
    await act(async () => {
      await result.current.markRead('gmail-me:42');
    });
    expect([hideUnread.mock.calls.length, result.current.ops[readOp('gmail-me:42')]]).toEqual([
      0,
      { phase: 'failed', reason: 'mailbox offline' },
    ]);
  });

  it('pauses and resumes the mailbox scan, then reads the state again', async () => {
    api.setBackfillPaused.mockResolvedValue({});
    const { result, reload } = setup();
    await act(async () => {
      await result.current.pauseBackfill(true);
      await result.current.pauseBackfill(false);
    });
    expect([api.setBackfillPaused.mock.calls, reload.mock.calls.length, result.current.ops[BACKFILL_OP].phase]).toEqual(
      [[[true], [false]], 2, 'done']
    );
  });
});

describe('the pushed state', () => {
  const reminder = (id: string): InboxReminder => ({ id, key: `k-${id}` }) as InboxReminder;
  const message = (key: string): InboxMessage => ({ key, unread: true }) as InboxMessage;
  const full: DeskAssistantState = {
    tasks: [],
    reminders: [reminder('r1')],
    unreadCount: 5,
    unread: [message('m1'), message('m2')],
  };

  beforeEach(() => {
    window.workbarnAPI = { request: vi.fn(async () => full) } as unknown as Window['workbarnAPI'];
  });

  it('drops a message marked as read from the list and from the unread count at once', async () => {
    const { result } = renderHook(() => useDeskState());
    await waitFor(() => expect(result.current.state.unread).toHaveLength(2));
    act(() => result.current.hideUnread('m1'));
    expect([result.current.state.unread?.map((row) => row.key), result.current.state.unreadCount]).toEqual([['m2'], 4]);
  });

  it('does not bring it back when a state gathered just before still lists it', async () => {
    const { result } = renderHook(() => useDeskState());
    await waitFor(() => expect(result.current.state.unread).toHaveLength(2));
    act(() => result.current.hideUnread('m1'));
    act(() => api.pushState?.(full));
    expect(result.current.state.unread?.map((row) => row.key)).toEqual(['m2']);
  });

  it('shows the message again if it becomes unread again after the list had dropped it', async () => {
    const { result } = renderHook(() => useDeskState());
    await waitFor(() => expect(result.current.state.unread).toHaveLength(2));
    act(() => result.current.hideUnread('m1'));
    act(() => api.pushState?.({ ...full, unread: [message('m2')], unreadCount: 4 }));
    act(() => api.pushState?.(full));
    expect([result.current.state.unread?.map((row) => row.key), result.current.state.unreadCount]).toEqual([
      ['m1', 'm2'],
      5,
    ]);
  });

  it('says the lists are not known until the first state arrived, so they are not shown as empty', async () => {
    let answer: (value: DeskAssistantState) => void = () => {};
    window.workbarnAPI = {
      request: vi.fn(() => new Promise<DeskAssistantState>((resolve) => (answer = resolve))),
    } as unknown as Window['workbarnAPI'];
    const { result } = renderHook(() => useDeskState());
    expect(result.current.loaded).toBe(false);
    await act(async () => answer(full));
    expect(result.current.loaded).toBe(true);
  });

  it('counts a pushed state as the first one when it arrives before the answer', async () => {
    window.workbarnAPI = { request: vi.fn(() => new Promise(() => {})) } as unknown as Window['workbarnAPI'];
    const { result } = renderHook(() => useDeskState());
    act(() => api.pushState?.(full));
    expect([result.current.loaded, result.current.state.reminders.length]).toEqual([true, 1]);
  });

  it('still works with a state from before unread messages were listed', async () => {
    window.workbarnAPI = {
      request: vi.fn(async () => ({ tasks: [], reminders: [], unreadCount: 2 })),
    } as unknown as Window['workbarnAPI'];
    const { result } = renderHook(() => useDeskState());
    await waitFor(() => expect(result.current.state.unreadCount).toBe(2));
    act(() => result.current.hideUnread('m1'));
    expect([result.current.state.unread, result.current.state.unreadCount]).toEqual([[], 2]);
  });
});

describe('useDeskOnScreen (main window → desk assistant)', () => {
  let observers: Array<{ callback: IntersectionObserverCallback; disconnect: ReturnType<typeof vi.fn> }> = [];
  const request = vi.fn(async () => null);
  const seen = (index: number, visible: boolean) =>
    act(() =>
      observers[index].callback([{ isIntersecting: visible } as IntersectionObserverEntry], {} as IntersectionObserver)
    );
  const reports = () => request.mock.calls.map((call) => (call as unknown[])[1]);

  beforeEach(() => {
    vi.useFakeTimers();
    observers = [];
    request.mockClear();
    resetDeskOnScreenForTest();
    window.location.hash = '#/conversation/a';
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        disconnect = vi.fn();
        constructor(callback: IntersectionObserverCallback) {
          observers.push({ callback, disconnect: this.disconnect });
        }
        observe(): void {}
      }
    );
    (window as unknown as { workbarnAPI?: unknown }).workbarnAPI = { request };
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete (window as unknown as { workbarnAPI?: unknown }).workbarnAPI;
  });

  const ref = () => ({ current: document.createElement('div') });

  it('reports a conversation while its chat is visible, and an empty list once it is hidden or gone', () => {
    const element = ref();
    const { unmount } = renderHook(() => useDeskOnScreen('a', element));
    seen(0, true);
    act(() => void vi.advanceTimersByTime(ON_SCREEN_DELAY_MS));
    seen(0, false);
    act(() => void vi.advanceTimersByTime(ON_SCREEN_DELAY_MS));
    seen(0, true);
    act(() => void vi.advanceTimersByTime(ON_SCREEN_DELAY_MS));
    unmount();
    act(() => void vi.advanceTimersByTime(ON_SCREEN_DELAY_MS));
    expect(reports()).toEqual([
      { op: 'onScreen', conversationIds: ['a'] },
      { op: 'onScreen', conversationIds: [] },
      { op: 'onScreen', conversationIds: ['a'] },
      { op: 'onScreen', conversationIds: [] },
    ]);
  });

  it('gathers quick changes into one report and lists every visible conversation once', () => {
    renderHook(() => useDeskOnScreen('b', ref()));
    renderHook(() => useDeskOnScreen('a', ref()));
    renderHook(() => useDeskOnScreen('a', ref()));
    seen(0, true);
    seen(1, true);
    seen(2, true);
    seen(2, false);
    act(() => void vi.advanceTimersByTime(ON_SCREEN_DELAY_MS));
    expect(reports()).toEqual([{ op: 'onScreen', conversationIds: ['a', 'b'] }]);
  });

  it('does not report from the desk assistant’s own windows', () => {
    window.location.hash = '#/desk-conversation/a';
    renderHook(() => useDeskOnScreen('a', ref()));
    expect(observers).toHaveLength(0);
  });
});
