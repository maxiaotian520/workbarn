import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DeskAssistantState, DeskTaskItem, InboxReminder } from '@/common/platformTypes';

const hooks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  ensureRuntime: vi.fn(),
  sendMailInstruction: vi.fn(),
  watchMailInstruction: vi.fn(),
  listeners: {
    state: null as null | ((state: unknown) => void),
    attention: null as null | (() => void),
    collapsed: null as null | (() => void),
    dragEnded: null as null | (() => void),
  },
}));

vi.mock('react-i18next', () => {
  const t = (key: string, options?: Record<string, unknown>): string =>
    options ? `${key}|${JSON.stringify(options)}` : key;
  const i18n = { language: 'zh-CN' };
  return { useTranslation: () => ({ t, i18n }) };
});

vi.mock('@/common/adapter/ipcBridge', () => ({
  // The modules read on demand have their own test (deskModulesPage); here they find nothing.
  cron: { listJobs: { invoke: async () => [] } },
  acpConversation: { getManagedAgents: { invoke: async () => [] } },
  conversation: {
    sendMessage: { invoke: (...args: unknown[]) => hooks.sendMessage(...args) },
    ensureRuntime: { invoke: (...args: unknown[]) => hooks.ensureRuntime(...args) },
  },
  deskAssistant: {
    stateChanged: {
      on: (listener: (state: unknown) => void) => {
        hooks.listeners.state = listener;
        return () => {
          hooks.listeners.state = null;
        };
      },
    },
    attention: {
      on: (listener: () => void) => {
        hooks.listeners.attention = listener;
        return () => {};
      },
    },
    collapsed: {
      on: (listener: () => void) => {
        hooks.listeners.collapsed = listener;
        return () => {};
      },
    },
    dragEnded: {
      on: (listener: () => void) => {
        hooks.listeners.dragEnded = listener;
        return () => {
          hooks.listeners.dragEnded = null;
        };
      },
    },
  },
}));

// Talking to a message's assistant has its own test; here it only records what it was given.
vi.mock('@renderer/pages/deskAssistant/mailCommand', () => ({
  NoMailAgentError: class NoMailAgentError extends Error {},
  sendMailInstruction: (...args: unknown[]) => hooks.sendMailInstruction(...args),
  watchMailInstruction: (...args: unknown[]) => hooks.watchMailInstruction(...args),
}));

import DeskAssistantPage, { CLICK_DELAY_MS, LEAVE_CLOSE_MS } from '@renderer/pages/deskAssistant';

const NOW = Date.now();

const task = (patch: Partial<DeskTaskItem>): DeskTaskItem => ({
  conversationId: 'c1',
  title: 'Shop redesign',
  project: 'Shop',
  state: 'waiting_user',
  since: NOW - 5 * 60_000,
  snippet: 'Which colour do you want?',
  ...patch,
});

const reminder = (patch: Partial<InboxReminder> = {}): InboxReminder => ({
  id: 'r1',
  key: 'gmail-me:42',
  provider: 'gmail',
  accountId: 'gmail-me',
  from: 'Bob <bob@x.com>',
  subject: 'Quote for March',
  reason: 'He asks whether Friday works',
  since: new Date(NOW - 2 * 60 * 60_000).toISOString(),
  lastRemindedAt: null,
  nextRemindAt: new Date(NOW + 2 * 60 * 60_000).toISOString(),
  ...patch,
});

const FULL: DeskAssistantState = {
  tasks: [
    task({ conversationId: 'c-wait' }),
    task({ conversationId: 'c-done', title: 'Invoice export', state: 'done', snippet: 'All files written.' }),
    task({ conversationId: 'c-run', title: 'Nightly import', state: 'running', since: NOW - 12 * 60_000, snippet: '' }),
  ],
  reminders: [reminder()],
  unreadCount: 7,
};
const EMPTY: DeskAssistantState = { tasks: [], reminders: [], unreadCount: 0 };

let state: DeskAssistantState = FULL;
/** What the Messages module answers to 「不用回」: nothing set = it closes the reminder. */
let dismissFailure: Error | null = null;
/** While set, the state is not answered: the lists are "not known yet". */
let stateGate: Promise<void> | null = null;
const request = vi.fn(
  async (action: string, payload: { op?: string; conversationId?: string } = {}): Promise<unknown> => {
    if (action === 'deskAssistantState') {
      if (stateGate) await stateGate;
      return state;
    }
    // Like the main process: the state says which conversation the conversation window shows.
    if (action === 'deskAssistantWindow' && payload.op === 'openConversation')
      state = { ...state, openConversationId: payload.conversationId };
    if (action === 'deskAssistantWindow' && payload.op === 'expand')
      return { anchor: { horizontal: 'right', vertical: 'bottom' } };
    if (action === 'inboxReminderDismiss') {
      if (dismissFailure) throw dismissFailure;
      return {
        reminders: [],
        topics: [],
        backfill: { running: false, paused: false, from: null, total: 0, done: 0, error: null },
      };
    }
    return null;
  }
);

const requests = (action: string): unknown[] =>
  request.mock.calls.filter(([name]) => name === action).map(([, payload]) => payload);

/** Renders the page and opens its panel with a click on the ball. */
async function openPanel(): Promise<void> {
  render(<DeskAssistantPage />);
  await waitFor(() => expect(requests('deskAssistantState').length).toBeGreaterThan(0));
  fireEvent.click(screen.getByTestId('desk-ball'));
  await screen.findByTestId('desk-panel');
}

const item = (id: string): HTMLElement => screen.getByTestId(`desk-item-${id}`);
const input = (id: string): HTMLInputElement => screen.getByTestId(`desk-input-${id}`) as HTMLInputElement;
/** Opens the row's input box (「起草」 / 「继续」) when it is not open yet, and types into it. */
const type = (id: string, text: string): void => {
  if (!screen.queryByTestId(`desk-input-${id}`)) fireEvent.click(screen.getByTestId(`desk-compose-${id}`));
  fireEvent.change(input(id), { target: { value: text } });
};

beforeEach(() => {
  state = FULL;
  dismissFailure = null;
  stateGate = null;
  request.mockClear();
  hooks.sendMessage.mockReset().mockResolvedValue({ msg_id: 'm1' });
  hooks.ensureRuntime.mockReset().mockResolvedValue({});
  hooks.sendMailInstruction.mockReset().mockResolvedValue('conv-mail');
  hooks.watchMailInstruction.mockReset().mockImplementation(() => () => {});
  window.workbarnAPI = { request } as unknown as Window['workbarnAPI'];
});

afterEach(() => {
  cleanup();
  delete window.workbarnAPI;
});

describe('the ball', () => {
  it('shows how many things wait for the user: reminders plus conversations waiting for an answer', async () => {
    render(<DeskAssistantPage />);
    // One reminder and one waiting conversation; finished and running ones do not count.
    expect((await screen.findByTestId('desk-badge')).textContent).toBe('2');
  });

  it('shows no number when nothing waits', async () => {
    state = EMPTY;
    render(<DeskAssistantPage />);
    await waitFor(() => expect(requests('deskAssistantState').length).toBeGreaterThan(0));
    expect(screen.queryByTestId('desk-badge')).toBeNull();
  });

  it('follows the state the main process pushes, without asking again', async () => {
    render(<DeskAssistantPage />);
    await screen.findByTestId('desk-badge');
    const asked = requests('deskAssistantState').length;
    act(() => hooks.listeners.state?.({ ...FULL, reminders: [reminder(), reminder({ id: 'r2', key: 'k2' })] }));
    expect(screen.getByTestId('desk-badge').textContent).toBe('3');
    expect(requests('deskAssistantState').length).toBe(asked);
  });

  it('tells the main process when it is drawn, so the window is shown only then', async () => {
    render(<DeskAssistantPage />);
    await waitFor(() => expect(requests('deskAssistantWindow')).toContainEqual({ op: 'ready' }));
  });

  it('opens the panel on a click and closes it on the next one', async () => {
    await openPanel();
    // Opened by a click: it takes the keyboard, so a click elsewhere closes it.
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'expand', focus: true });
    fireEvent.click(screen.getByTestId('desk-ball'));
    await waitFor(() => expect(screen.queryByTestId('desk-panel')).toBeNull());
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'collapse' });
  });

  it('closes the panel on a click in the empty room around it, not on a click inside it', async () => {
    await openPanel();
    fireEvent.pointerDown(screen.getByTestId('desk-panel'), { button: 0 });
    expect(screen.getByTestId('desk-panel')).toBeTruthy();
    fireEvent.pointerDown(screen.getByTestId('desk-assistant'), { button: 0 });
    await waitFor(() => expect(screen.queryByTestId('desk-panel')).toBeNull());
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'collapse' });
  });

  it('resizes the panel by dragging its free corner, and gives the normal size back on a double-click', async () => {
    await openPanel();
    const corner = screen.getByTestId('desk-resize-corner');
    const panel = screen.getByTestId('desk-panel');
    panel.getBoundingClientRect = () => ({ width: 400, height: 480 }) as DOMRect;
    fireEvent.pointerDown(corner, { button: 0, screenX: 1000, screenY: 500, pointerId: 1 });
    fireEvent.pointerUp(corner, { screenX: 900, screenY: 400, pointerId: 1 });
    // The ball is in the bottom-right corner: dragging the top-left corner up and left makes the panel bigger.
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'resize', width: 500, height: 580, done: true });
    fireEvent.doubleClick(corner);
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'resize', reset: true });
  });

  it('closes the panel from the collapse button in its head', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-collapse'));
    await waitFor(() => expect(screen.queryByTestId('desk-panel')).toBeNull());
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'collapse' });
  });

  it('lets the panel fade out before the window shrinks around the ball', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-collapse'));
    // Still drawn while it fades; the window is asked to shrink only afterwards.
    expect(screen.getByTestId('desk-panel')).toBeTruthy();
    expect(requests('deskAssistantWindow')).not.toContainEqual({ op: 'collapse' });
    await waitFor(() => expect(requests('deskAssistantWindow')).toContainEqual({ op: 'collapse' }));
  });

  it('opens the main window where it is on a double-click, instead of toggling the panel', async () => {
    render(<DeskAssistantPage />);
    const ball = screen.getByTestId('desk-ball');
    fireEvent.click(ball);
    fireEvent.click(ball);
    fireEvent.doubleClick(ball);
    await waitFor(() => expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'home' } }]));
    await new Promise((resolve) => setTimeout(resolve, CLICK_DELAY_MS + 100));
    expect(screen.queryByTestId('desk-panel')).toBeNull();
  });

  it('asks the main process for its menu on a right-click', async () => {
    render(<DeskAssistantPage />);
    fireEvent.contextMenu(screen.getByTestId('desk-ball'));
    await waitFor(() => expect(requests('deskAssistantWindow')).toContainEqual({ op: 'menu' }));
  });

  it('starts a drag only after the pointer moved a few pixels, and the click that ends it does not open the panel', async () => {
    render(<DeskAssistantPage />);
    const ball = screen.getByTestId('desk-ball');
    fireEvent.pointerDown(ball, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.pointerMove(ball, { screenX: 102, screenY: 101 });
    expect(requests('deskAssistantWindow')).not.toContainEqual({ op: 'dragStart' });
    fireEvent.pointerMove(ball, { screenX: 130, screenY: 100 });
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'dragStart' });
    fireEvent.pointerUp(ball, { screenX: 130, screenY: 100 });
    fireEvent.click(ball);
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'dragEnd' });
    await new Promise((resolve) => setTimeout(resolve, CLICK_DELAY_MS + 100));
    expect(screen.queryByTestId('desk-panel')).toBeNull();
  });

  it('is marked as dragged while it is dragged (it shrinks a little), and no longer once it is dropped', () => {
    render(<DeskAssistantPage />);
    const ball = screen.getByTestId('desk-ball');
    fireEvent.pointerDown(ball, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.pointerMove(ball, { screenX: 140, screenY: 100 });
    expect(ball.getAttribute('data-dragging')).toBe('true');
    fireEvent.pointerUp(ball, { screenX: 140, screenY: 100 });
    expect(ball.getAttribute('data-dragging')).toBe('false');
  });

  // The release got lost (the ball's window moved away under it): the ball keeps following the pointer.
  it('drops a ball that still follows the pointer on a plain click, and that click does not open the panel', async () => {
    render(<DeskAssistantPage />);
    const ball = screen.getByTestId('desk-ball');
    fireEvent.pointerDown(ball, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.pointerMove(ball, { screenX: 140, screenY: 100 });
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'dragStart' });
    // No release arrives. Later the user clicks the ball without moving.
    fireEvent.pointerDown(ball, { button: 0, screenX: 400, screenY: 300 });
    fireEvent.pointerUp(ball, { screenX: 400, screenY: 300 });
    fireEvent.click(ball);
    expect(requests('deskAssistantWindow').filter((r) => (r as { op?: string }).op === 'dragEnd')).toHaveLength(1);
    expect(ball.getAttribute('data-dragging')).toBe('false');
    await new Promise((resolve) => setTimeout(resolve, CLICK_DELAY_MS + 100));
    expect(screen.queryByTestId('desk-panel')).toBeNull();
  });

  it('drops the ball when the release reaches the window somewhere else than the ball', () => {
    render(<DeskAssistantPage />);
    const ball = screen.getByTestId('desk-ball');
    fireEvent.pointerDown(ball, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.pointerMove(ball, { screenX: 140, screenY: 100 });
    fireEvent.mouseUp(window);
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'dragEnd' });
    expect(ball.getAttribute('data-dragging')).toBe('false');
  });

  it('keeps dragging while moves report the left button down, and drops at the first move without it', () => {
    render(<DeskAssistantPage />);
    const ball = screen.getByTestId('desk-ball');
    fireEvent.pointerDown(ball, { button: 0, buttons: 1, screenX: 100, screenY: 100 });
    fireEvent.pointerMove(ball, { buttons: 1, screenX: 140, screenY: 100 });
    fireEvent.pointerMove(window, { buttons: 1, screenX: 180, screenY: 100 });
    expect(ball.getAttribute('data-dragging')).toBe('true');
    expect(requests('deskAssistantWindow')).not.toContainEqual({ op: 'dragEnd' });
    // The release went elsewhere; the next move the window sees has no button down.
    fireEvent.pointerMove(window, { buttons: 0, screenX: 220, screenY: 100 });
    expect(requests('deskAssistantWindow')).toContainEqual({ op: 'dragEnd' });
    expect(ball.getAttribute('data-dragging')).toBe('false');
  });

  it('lets go when the main process dropped the ball by itself, without asking it again', () => {
    render(<DeskAssistantPage />);
    const ball = screen.getByTestId('desk-ball');
    fireEvent.pointerDown(ball, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.pointerMove(ball, { screenX: 140, screenY: 100 });
    act(() => hooks.listeners.dragEnded?.());
    expect(ball.getAttribute('data-dragging')).toBe('false');
    expect(requests('deskAssistantWindow')).not.toContainEqual({ op: 'dragEnd' });
    // The next press is an ordinary press again, not a drop.
    fireEvent.pointerDown(ball, { button: 0, screenX: 200, screenY: 200 });
    fireEvent.pointerMove(ball, { screenX: 240, screenY: 200 });
    expect(requests('deskAssistantWindow').filter((r) => (r as { op?: string }).op === 'dragStart')).toHaveLength(2);
  });

  it('closes an open panel when a drag starts', async () => {
    await openPanel();
    const ball = screen.getByTestId('desk-ball');
    fireEvent.pointerDown(ball, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.pointerMove(ball, { screenX: 140, screenY: 100 });
    expect(screen.queryByTestId('desk-panel')).toBeNull();
  });

  it('asks for attention when reminders are due', () => {
    render(<DeskAssistantPage />);
    const ball = screen.getByTestId('desk-ball');
    expect(ball.getAttribute('data-attention')).toBe('false');
    act(() => hooks.listeners.attention?.());
    expect(ball.getAttribute('data-attention')).toBe('true');
  });

  it('opens the panel when the pointer rests on it, and closes it again after the pointer left', async () => {
    render(<DeskAssistantPage />);
    document.documentElement.dispatchEvent(new MouseEvent('mouseenter'));
    fireEvent.mouseEnter(screen.getByTestId('desk-ball'));
    await screen.findByTestId('desk-panel');
    document.documentElement.dispatchEvent(new MouseEvent('mouseleave'));
    await waitFor(() => expect(screen.queryByTestId('desk-panel')).toBeNull(), { timeout: LEAVE_CLOSE_MS + 1500 });
  });

  it('closes its panel when the main process says the window was collapsed', async () => {
    await openPanel();
    act(() => hooks.listeners.collapsed?.());
    expect(screen.queryByTestId('desk-panel')).toBeNull();
  });
});

describe('the panel', () => {
  it('has five tabs in the order messages, conversations, scheduled tasks, applications, status', async () => {
    await openPanel();
    expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('data-testid'))).toEqual([
      'desk-tab-messages',
      'desk-tab-projects',
      'desk-tab-cron',
      'desk-tab-apps',
      'desk-tab-status',
    ]);
  });

  it('puts a number only on messages and conversations: what waits for the user', async () => {
    await openPanel();
    // One reminder; one conversation waits (the finished and the running one are not counted).
    expect([
      screen.getByTestId('desk-count-messages').textContent,
      screen.getByTestId('desk-count-projects').textContent,
    ]).toEqual(['1', '1']);
    expect(['cron', 'apps', 'status'].map((name) => screen.queryByTestId(`desk-count-${name}`))).toEqual([
      null,
      null,
      null,
    ]);
  });

  it('shows no number on a tab where nothing waits', async () => {
    state = EMPTY;
    await openPanel();
    expect([screen.queryByTestId('desk-count-messages'), screen.queryByTestId('desk-count-projects')]).toEqual([
      null,
      null,
    ]);
  });

  it('marks the chosen tab as selected', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    expect([
      screen.getByTestId('desk-tab-projects').getAttribute('aria-selected'),
      screen.getByTestId('desk-tab-messages').getAttribute('aria-selected'),
    ]).toEqual(['true', 'false']);
  });

  it('says how to open an item at its foot, except on the status tab', async () => {
    await openPanel();
    expect(screen.getByTestId('desk-panel').textContent).toContain('desk.hint');
    fireEvent.click(screen.getByTestId('desk-tab-status'));
    expect(screen.getByTestId('desk-panel').textContent).not.toContain('desk.hint');
  });

  it('lists the messages that await a reply, with sender, reason, and the counts on top', async () => {
    await openPanel();
    const row = item('mail:gmail-me:42');
    expect(row.textContent).toContain('Quote for March');
    expect(row.textContent).toContain('Bob · Gmail');
    expect(row.textContent).toContain('He asks whether Friday works');
    expect([
      screen.getByTestId('desk-summary-left').textContent,
      screen.getByTestId('desk-summary-right').textContent,
    ]).toEqual(['desk.summary.toReply|{"count":1}', 'desk.summary.unread|{"count":7}']);
  });

  it('groups the conversations: those that wait for the user first, then those that just finished', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    expect(within(screen.getByTestId('desk-group-waiting')).getByTestId('desk-item-task:c-wait').textContent).toContain(
      'Which colour do you want?'
    );
    expect(within(screen.getByTestId('desk-group-done')).getByTestId('desk-item-task:c-done')).toBeTruthy();
    expect(screen.getByTestId('desk-list-projects').textContent).toMatch(/desk\.groups\.waiting.*desk\.groups\.done/);
    // A conversation that is simply running belongs to the status tab.
    expect(screen.queryByTestId('desk-item-task:c-run')).toBeNull();
  });

  it('lists running conversations under status, with how long they have been running', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-status'));
    expect(item('task:c-run').textContent).toContain('desk.duration.minutes|{"count":12}');
    expect(screen.queryByTestId('desk-item-task:c-wait')).toBeNull();
  });

  it.each(['messages', 'projects', 'status'])('explains an empty %s panel in words', async (name) => {
    state = EMPTY;
    await openPanel();
    fireEvent.click(screen.getByTestId(`desk-tab-${name}`));
    expect(screen.getByTestId('desk-empty').textContent).toBe(`desk.empty.${name}`);
  });

  it('shows three placeholder rows instead of "empty" while the lists are not known yet', async () => {
    let release: () => void = () => {};
    stateGate = new Promise<void>((resolve) => (release = resolve));
    await openPanel();
    expect(screen.getAllByTestId('desk-skeleton-row')).toHaveLength(3);
    expect(screen.queryByTestId('desk-empty')).toBeNull();
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    expect(screen.getAllByTestId('desk-skeleton-row')).toHaveLength(3);
    await act(async () => release());
    await waitFor(() => expect(screen.queryByTestId('desk-skeleton')).toBeNull());
    expect(item('task:c-wait')).toBeTruthy();
  });
});

describe('giving an instruction from an item', () => {
  it('sends the typed text to the conversation as the next message and says so', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    type('task:c-wait', 'Use blue');
    fireEvent.click(screen.getByTestId('desk-send-task:c-wait'));
    await waitFor(() =>
      expect(hooks.sendMessage).toHaveBeenCalledWith({ conversation_id: 'c-wait', input: 'Use blue', files: [] })
    );
    expect((await screen.findByTestId('desk-status-task:c-wait')).textContent).toBe('desk.status.sent');
  });

  it('closes the input box once the instruction is delivered, and starts the next one empty', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    type('task:c-wait', 'Use blue');
    fireEvent.click(screen.getByTestId('desk-send-task:c-wait'));
    await waitFor(() => expect(screen.queryByTestId('desk-input-task:c-wait')).toBeNull());
    fireEvent.click(screen.getByTestId('desk-compose-task:c-wait'));
    expect(input('task:c-wait').value).toBe('');
  });

  it('shows the conversation as being worked on once it runs, and keeps it in sight', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    type('task:c-wait', 'Use blue');
    fireEvent.click(screen.getByTestId('desk-send-task:c-wait'));
    await screen.findByTestId('desk-status-task:c-wait');
    act(() =>
      hooks.listeners.state?.({
        ...FULL,
        tasks: [task({ conversationId: 'c-wait', state: 'running', since: Date.now(), snippet: '' })],
      })
    );
    expect(screen.getByTestId('desk-status-task:c-wait').textContent).toBe('desk.status.working');
    expect(within(screen.getByTestId('desk-group-working')).getByTestId('desk-item-task:c-wait')).toBeTruthy();
  });

  it('sends nothing for an empty input', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    type('task:c-wait', '   ');
    fireEvent.keyDown(input('task:c-wait'), { key: 'Enter', keyCode: 13 });
    expect(hooks.sendMessage).not.toHaveBeenCalled();
  });

  it('gives the text typed under a message to that message’s assistant, and follows its progress', async () => {
    hooks.watchMailInstruction.mockImplementation(
      (_key: string, _id: string, onProgress: (progress: { phase: string }) => void) => {
        onProgress({ phase: 'working' });
        return () => {};
      }
    );
    await openPanel();
    type('mail:gmail-me:42', 'Tell him Friday works');
    fireEvent.click(screen.getByTestId('desk-send-mail:gmail-me:42'));
    await waitFor(() =>
      expect(hooks.sendMailInstruction).toHaveBeenCalledWith(
        expect.objectContaining({ key: 'gmail-me:42' }),
        'Tell him Friday works',
        { chatLabel: 'update.inbox.chatName', locale: 'zh-CN' }
      )
    );
    await waitFor(() =>
      expect(hooks.watchMailInstruction).toHaveBeenCalledWith('gmail-me:42', 'conv-mail', expect.any(Function))
    );
    await waitFor(() =>
      expect(screen.getByTestId('desk-status-mail:gmail-me:42').textContent).toBe('desk.status.working')
    );
    // The message itself is never sent from here: only the assistant conversation is written to.
    expect(hooks.sendMessage).not.toHaveBeenCalled();
    expect(requests('inboxSend')).toEqual([]);
  });

  it('keeps the panel open while an instruction is on its way, although the pointer left', async () => {
    let deliver: (value: unknown) => void = () => {};
    hooks.sendMessage.mockReturnValue(new Promise((resolve) => (deliver = resolve)));
    render(<DeskAssistantPage />);
    document.documentElement.dispatchEvent(new MouseEvent('mouseenter'));
    fireEvent.mouseEnter(screen.getByTestId('desk-ball'));
    await screen.findByTestId('desk-panel');
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    type('task:c-wait', 'Use blue');
    fireEvent.click(screen.getByTestId('desk-send-task:c-wait'));
    await waitFor(() => expect(hooks.sendMessage).toHaveBeenCalled());
    document.documentElement.dispatchEvent(new MouseEvent('mouseleave'));
    await new Promise((resolve) => setTimeout(resolve, LEAVE_CLOSE_MS + 300));
    expect(screen.getByTestId('desk-panel')).toBeTruthy();
    await act(async () => deliver({ msg_id: 'm1' }));
    await waitFor(() => expect(screen.queryByTestId('desk-panel')).toBeNull(), { timeout: 3000 });
  });
});

describe('opening an item in the main window', () => {
  it('opens the conversation of a double-clicked task', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    fireEvent.doubleClick(item('task:c-done'));
    await waitFor(() =>
      expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'conversation', conversationId: 'c-done' } }])
    );
  });

  it('opens the message of a double-clicked reminder', async () => {
    await openPanel();
    fireEvent.doubleClick(item('mail:gmail-me:42'));
    await waitFor(() =>
      expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'message', key: 'gmail-me:42' } }])
    );
  });

  it('opens the row that has the keyboard on Enter, the same as a double-click', async () => {
    await openPanel();
    const row = item('mail:gmail-me:42');
    expect(row.getAttribute('tabindex')).toBe('0');
    fireEvent.keyDown(row, { key: 'Enter' });
    await waitFor(() =>
      expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'message', key: 'gmail-me:42' } }])
    );
  });

  it('does not open anything when the double-click is inside the input (it selects a word there)', async () => {
    await openPanel();
    type('mail:gmail-me:42', 'Friday');
    fireEvent.doubleClick(input('mail:gmail-me:42'));
    expect(requests('deskAssistantOpen')).toEqual([]);
  });

  it('does not open anything on Enter or a double-click on a button of the row', async () => {
    await openPanel();
    const draft = screen.getByTestId('desk-compose-mail:gmail-me:42');
    fireEvent.doubleClick(draft);
    fireEvent.keyDown(draft, { key: 'Enter' });
    expect(requests('deskAssistantOpen')).toEqual([]);
  });

  it('opens the Messages page on a double-click on the head of the messages panel', async () => {
    await openPanel();
    fireEvent.doubleClick(screen.getByTestId('desk-panel-head'));
    await waitFor(() => expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'inbox' } }]));
  });

  it('takes a finished conversation off the list with 「移除」', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    const remove = screen.getByTestId('desk-dismiss-task:c-done');
    expect(remove.textContent).toBe('desk.actions.remove');
    fireEvent.click(remove);
    await waitFor(() =>
      expect(requests('deskAssistantWindow')).toContainEqual({ op: 'dismiss', conversationId: 'c-done' })
    );
  });

  it('offers no 「移除」 for a running conversation', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-status'));
    expect(screen.queryByTestId('desk-dismiss-task:c-run')).toBeNull();
  });
});

describe('a message that needs no reply', () => {
  const MAIL = 'mail:gmail-me:42';
  const noReply = (): HTMLElement => screen.getByTestId(`desk-dismiss-${MAIL}`);

  it('offers 「不用回」 on every reminder, in words rather than a bare ×', async () => {
    await openPanel();
    expect(noReply().textContent).toBe('desk.messages.noReply');
  });

  it('tells the Messages module which reminder to close', async () => {
    await openPanel();
    fireEvent.click(noReply());
    await waitFor(() => expect(requests('inboxReminderDismiss')).toEqual([{ id: 'r1' }]));
  });

  it('takes the reminder off the panel at once, and the number on the ball and the tab go down', async () => {
    await openPanel();
    expect(screen.getByTestId('desk-badge').textContent).toBe('2');
    fireEvent.click(noReply());
    await waitFor(() => expect(screen.queryByTestId(`desk-item-${MAIL}`)).toBeNull());
    expect([
      screen.getByTestId('desk-badge').textContent,
      screen.queryByTestId('desk-count-messages'),
      screen.getByTestId('desk-summary-left').textContent,
      screen.getByTestId('desk-empty').textContent,
    ]).toEqual(['1', null, 'desk.summary.toReply|{"count":0}', 'desk.empty.messages']);
  });

  it('keeps the reminder and shows the reason under it when it could not be closed', async () => {
    dismissFailure = new Error('mailbox store is locked');
    await openPanel();
    fireEvent.click(noReply());
    const status = await screen.findByTestId(`desk-status-${MAIL}`);
    expect(status.textContent).toContain('desk.status.failed');
    expect(status.textContent).toContain('mailbox store is locked');
    expect([item(MAIL).textContent?.includes('Quote for March'), screen.getByTestId('desk-badge').textContent]).toEqual(
      [true, '2']
    );
  });

  it('does not bring a closed reminder back when a state gathered just before still lists it', async () => {
    await openPanel();
    fireEvent.click(noReply());
    await waitFor(() => expect(screen.queryByTestId(`desk-item-${MAIL}`)).toBeNull());
    act(() => hooks.listeners.state?.(FULL));
    expect(screen.queryByTestId(`desk-item-${MAIL}`)).toBeNull();
  });

  it('shows the same message again when it is reminded of anew after the list had dropped it', async () => {
    await openPanel();
    fireEvent.click(noReply());
    await waitFor(() => expect(screen.queryByTestId(`desk-item-${MAIL}`)).toBeNull());
    act(() => hooks.listeners.state?.({ ...FULL, reminders: [] }));
    act(() => hooks.listeners.state?.(FULL));
    expect(item(MAIL).textContent).toContain('Quote for March');
  });

  it('closes only the reminder that was clicked', async () => {
    state = { ...FULL, reminders: [reminder(), reminder({ id: 'r2', key: 'outlook-me:7', subject: 'Invoice' })] };
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-dismiss-mail:outlook-me:7'));
    await waitFor(() => expect(screen.queryByTestId('desk-item-mail:outlook-me:7')).toBeNull());
    expect([requests('inboxReminderDismiss'), item(MAIL).textContent?.includes('Quote for March')]).toEqual([
      [{ id: 'r2' }],
      true,
    ]);
  });

  it('does not open the message when the button is double-clicked', async () => {
    await openPanel();
    fireEvent.doubleClick(noReply());
    expect(requests('deskAssistantOpen')).toEqual([]);
  });
});

describe('what a reminder shows', () => {
  it('shows how long the message has been waiting, counted from when it arrived', async () => {
    await openPanel();
    expect(item('mail:gmail-me:42').textContent).toContain('desk.time.hours|{"count":2}');
  });

  it('shows no reason line when the reminder has none (a chat)', async () => {
    state = { ...FULL, reminders: [reminder({ reason: '' })] };
    await openPanel();
    // Title and waiting time, then the sender with the two actions: nothing else, and no empty line for the reason.
    expect(item('mail:gmail-me:42').textContent).toBe(
      'Quote for March' + 'desk.time.hours|{"count":2}' + 'Bob · Gmail' + 'desk.actions.draft' + 'desk.messages.noReply'
    );
  });
});

describe('showing a conversation in the conversation window', () => {
  const WAIT = 'task:c-wait';
  const DONE = 'task:c-done';
  const RUN = 'task:c-run';
  /** The conversations the conversation window was asked to show, in order. */
  const shown = (): unknown[] =>
    (requests('deskAssistantWindow') as Array<{ op?: string; conversationId?: string }>)
      .filter((payload) => payload.op === 'openConversation')
      .map((payload) => payload.conversationId);
  const windowOps = (): unknown[] =>
    (requests('deskAssistantWindow') as Array<{ op?: string }>).map((payload) => payload.op);
  /** Long enough for anything a click might have started later. */
  const afterClickDelay = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 370));
  const selected = (id: string): boolean => item(id).getAttribute('aria-current') === 'true';

  async function openConversations(): Promise<void> {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
  }

  it('asks for it at once on a single click on a conversation row, without waiting for a second click', async () => {
    await openConversations();
    fireEvent.click(item(WAIT), { detail: 1 });
    expect(shown()).toEqual(['c-wait']);
    await afterClickDelay();
    expect(shown()).toEqual(['c-wait']);
  });

  it('opens the main window on a double-click; its first click asked for the conversation window once', async () => {
    await openConversations();
    const row = item(DONE);
    fireEvent.click(row, { detail: 1 });
    fireEvent.click(row, { detail: 2 });
    fireEvent.doubleClick(row);
    await afterClickDelay();
    // The main process closes the small window when the conversation moves to the main window.
    expect(shown()).toEqual(['c-done']);
    expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'conversation', conversationId: 'c-done' } }]);
  });

  it('is not opened by clicks on the row’s buttons or in its input box', async () => {
    await openConversations();
    fireEvent.click(screen.getByTestId(`desk-compose-${WAIT}`), { detail: 1 });
    fireEvent.click(input(WAIT), { detail: 1 });
    fireEvent.change(input(WAIT), { target: { value: 'Use blue' } });
    fireEvent.click(screen.getByTestId(`desk-dismiss-${DONE}`), { detail: 1 });
    await afterClickDelay();
    expect(shown()).toEqual([]);
  });

  it('is not opened by a click on a message: only conversations have one', async () => {
    await openPanel();
    fireEvent.click(item('mail:gmail-me:42'), { detail: 1 });
    await afterClickDelay();
    expect(shown()).toEqual([]);
  });

  it('marks the row of the conversation that is open, and only that one', async () => {
    await openConversations();
    expect([selected(WAIT), selected(DONE)]).toEqual([false, false]);
    fireEvent.click(item(WAIT), { detail: 1 });
    await waitFor(() => expect(selected(WAIT)).toBe(true));
    expect([item(WAIT).getAttribute('data-selected'), selected(DONE)]).toEqual(['true', false]);
  });

  it('asks the same window to show another conversation when another row is clicked', async () => {
    await openConversations();
    fireEvent.click(item(WAIT), { detail: 1 });
    await waitFor(() => expect(selected(WAIT)).toBe(true));
    fireEvent.click(item(DONE), { detail: 1 });
    await waitFor(() => expect(selected(DONE)).toBe(true));
    expect([shown(), selected(WAIT)]).toEqual([['c-wait', 'c-done'], false]);
  });

  it('follows the main process when it says another conversation is shown, or none', async () => {
    await openConversations();
    act(() => hooks.listeners.state?.({ ...FULL, openConversationId: 'c-done' }));
    expect([selected(WAIT), selected(DONE)]).toEqual([false, true]);
    act(() => hooks.listeners.state?.(FULL));
    expect([selected(WAIT), selected(DONE)]).toEqual([false, false]);
  });

  it('opens for a running conversation on the status tab too, but not for its 「停止」 button', async () => {
    await openPanel();
    fireEvent.click(screen.getByTestId('desk-tab-status'));
    fireEvent.click(screen.getByTestId(`desk-stop-${RUN}`), { detail: 1 });
    await afterClickDelay();
    // The button did its own work, and nothing else.
    expect([requests('taskStop'), shown()]).toEqual([[{ conversationId: 'c-run' }], []]);
    fireEvent.click(item(RUN), { detail: 1 });
    await waitFor(() => expect(selected(RUN)).toBe(true));
    expect(shown()).toEqual(['c-run']);
  });

  it('keeps a running conversation that is open in sight on the conversations tab, marked', async () => {
    await openConversations();
    expect(screen.queryByTestId(`desk-item-${RUN}`)).toBeNull();
    act(() => hooks.listeners.state?.({ ...FULL, openConversationId: 'c-run' }));
    expect(selected(RUN)).toBe(true);
  });

  it('keeps the panel open beside it although the pointer left, and lets it close by itself again afterwards', async () => {
    render(<DeskAssistantPage />);
    document.documentElement.dispatchEvent(new MouseEvent('mouseenter'));
    fireEvent.mouseEnter(screen.getByTestId('desk-ball'));
    await screen.findByTestId('desk-panel');
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    fireEvent.click(item(WAIT), { detail: 1 });
    await waitFor(() => expect(selected(WAIT)).toBe(true));
    // The pointer goes over to the conversation window.
    document.documentElement.dispatchEvent(new MouseEvent('mouseleave'));
    await new Promise((resolve) => setTimeout(resolve, LEAVE_CLOSE_MS + 400));
    expect(screen.getByTestId('desk-panel')).toBeTruthy();
    // The conversation window was closed: only that; the panel then closes as it always does.
    act(() => hooks.listeners.state?.(FULL));
    expect(screen.getByTestId('desk-panel')).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId('desk-panel')).toBeNull(), { timeout: LEAVE_CLOSE_MS + 1500 });
  });

  it('does not close the panel after the conversation window closed while the pointer is on the panel', async () => {
    render(<DeskAssistantPage />);
    document.documentElement.dispatchEvent(new MouseEvent('mouseenter'));
    fireEvent.mouseEnter(screen.getByTestId('desk-ball'));
    await screen.findByTestId('desk-panel');
    act(() => hooks.listeners.state?.({ ...FULL, openConversationId: 'c-wait' }));
    act(() => hooks.listeners.state?.(FULL));
    await new Promise((resolve) => setTimeout(resolve, LEAVE_CLOSE_MS + 400));
    expect(screen.getByTestId('desk-panel')).toBeTruthy();
  });

  it('is hidden with the panel by the collapse button without being closed, and comes back with the ball', async () => {
    await openConversations();
    fireEvent.click(item(WAIT), { detail: 1 });
    await waitFor(() => expect(selected(WAIT)).toBe(true));
    fireEvent.click(screen.getByTestId('desk-collapse'));
    await waitFor(() => expect(screen.queryByTestId('desk-panel')).toBeNull());
    await waitFor(() => expect(windowOps()).toContain('collapse'));
    expect(windowOps()).not.toContain('closeConversation');
    // The main process hides the conversation window with the panel and shows it again with it.
    fireEvent.click(screen.getByTestId('desk-ball'));
    await screen.findByTestId('desk-panel');
    expect(windowOps().filter((op) => op === 'expand')).toHaveLength(2);
    expect(selected(WAIT)).toBe(true);
    expect(shown()).toEqual(['c-wait']);
  });

  it('comes back with the panel at the new place after the ball was dragged', async () => {
    await openConversations();
    fireEvent.click(item(WAIT), { detail: 1 });
    await waitFor(() => expect(selected(WAIT)).toBe(true));
    const ball = screen.getByTestId('desk-ball');
    fireEvent.pointerDown(ball, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.pointerMove(ball, { screenX: 140, screenY: 100 });
    // Only the ball is dragged.
    expect(screen.queryByTestId('desk-panel')).toBeNull();
    fireEvent.pointerUp(ball, { screenX: 140, screenY: 100 });
    await screen.findByTestId('desk-panel');
    const ops = windowOps();
    expect(ops.lastIndexOf('expand')).toBeGreaterThan(ops.indexOf('dragEnd'));
    expect(selected(WAIT)).toBe(true);
  });

  it('leaves the panel closed after a drag when no conversation is open', async () => {
    await openConversations();
    const ball = screen.getByTestId('desk-ball');
    fireEvent.pointerDown(ball, { button: 0, screenX: 100, screenY: 100 });
    fireEvent.pointerMove(ball, { screenX: 140, screenY: 100 });
    fireEvent.pointerUp(ball, { screenX: 140, screenY: 100 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.queryByTestId('desk-panel')).toBeNull();
  });
});
