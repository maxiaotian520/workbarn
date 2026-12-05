import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { DeskAssistantState, DeskTaskItem, InboxReminder } from '@/common/platformTypes';

/**
 * The input boxes of the rows: they open on demand, one at a time, each row keeps its own draft, an input method's
 * Enter does not send, only the row that is sending is locked, and a failure stays in place with a way to retry.
 */

const hooks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  sendMailInstruction: vi.fn(),
}));

vi.mock('react-i18next', () => {
  const t = (key: string, options?: Record<string, unknown>): string =>
    options ? `${key}|${JSON.stringify(options)}` : key;
  const i18n = { language: 'zh-CN' };
  return { useTranslation: () => ({ t, i18n }) };
});
vi.mock('@/common/adapter/ipcBridge', () => ({
  cron: { listJobs: { invoke: async () => [] } },
  acpConversation: { getManagedAgents: { invoke: async () => [] } },
  conversation: {
    sendMessage: { invoke: (...args: unknown[]) => hooks.sendMessage(...args) },
    ensureRuntime: { invoke: async () => ({}) },
  },
  deskAssistant: {
    stateChanged: { on: () => () => {} },
    attention: { on: () => () => {} },
    collapsed: { on: () => () => {} },
    dragEnded: { on: () => () => {} },
  },
}));
vi.mock('@renderer/pages/deskAssistant/mailCommand', () => ({
  NoMailAgentError: class NoMailAgentError extends Error {},
  sendMailInstruction: (...args: unknown[]) => hooks.sendMailInstruction(...args),
  watchMailInstruction: () => () => {},
}));

import DeskAssistantPage from '@renderer/pages/deskAssistant';
import { useDeskCompose } from '@renderer/pages/deskAssistant/hooks/useDeskCompose';

const NOW = Date.now();
const task = (conversationId: string, patch: Partial<DeskTaskItem> = {}): DeskTaskItem => ({
  conversationId,
  title: conversationId,
  project: 'Shop',
  state: 'waiting_user',
  since: NOW - 60_000,
  snippet: 'What next?',
  ...patch,
});
const reminder = (id: string, key: string): InboxReminder => ({
  id,
  key,
  provider: 'gmail',
  accountId: 'gmail-me',
  from: 'Bob <bob@x.com>',
  subject: `Subject ${id}`,
  reason: 'asks for a date',
  since: new Date(NOW - 3_600_000).toISOString(),
  lastRemindedAt: null,
  nextRemindAt: new Date(NOW + 3_600_000).toISOString(),
});

const STATE: DeskAssistantState = {
  tasks: [task('a'), task('b'), task('c', { state: 'done' })],
  reminders: [reminder('r1', 'k1'), reminder('r2', 'k2')],
  unreadCount: 0,
};

const request = vi.fn(async (action: string, payload: { op?: string } = {}): Promise<unknown> => {
  if (action === 'deskAssistantState') return STATE;
  if (action === 'deskAssistantWindow' && payload.op === 'expand')
    return { anchor: { horizontal: 'right', vertical: 'bottom' } };
  return null;
});

async function openTab(name: 'messages' | 'projects'): Promise<void> {
  render(<DeskAssistantPage />);
  await waitFor(() => expect(request).toHaveBeenCalled());
  fireEvent.click(screen.getByTestId('desk-ball'));
  await screen.findByTestId('desk-panel');
  if (name !== 'messages') fireEvent.click(screen.getByTestId(`desk-tab-${name}`));
  await screen.findByTestId(name === 'messages' ? 'desk-item-mail:k1' : 'desk-item-task:a');
}

const toggle = (id: string): HTMLElement => screen.getByTestId(`desk-compose-${id}`);
const input = (id: string): HTMLInputElement => screen.getByTestId(`desk-input-${id}`) as HTMLInputElement;
const openInputs = (): string[] => screen.queryAllByRole('textbox').map((box) => box.getAttribute('data-testid') ?? '');
const enter = (id: string, more: Record<string, unknown> = {}): void => {
  fireEvent.keyDown(input(id), { key: 'Enter', keyCode: 13, ...more });
};

beforeEach(() => {
  request.mockClear();
  hooks.sendMessage.mockReset().mockResolvedValue({ msg_id: 'm1' });
  hooks.sendMailInstruction.mockReset().mockResolvedValue('conv-mail');
  window.workbarnAPI = { request } as unknown as Window['workbarnAPI'];
});

afterEach(() => {
  cleanup();
  delete window.workbarnAPI;
});

describe('the input box of a row', () => {
  it('is not there until the row’s 「继续」 or 「起草」 is pressed', async () => {
    await openTab('projects');
    expect(openInputs()).toEqual([]);
    fireEvent.click(toggle('task:a'));
    expect(openInputs()).toEqual(['desk-input-task:a']);
    expect(toggle('task:a').getAttribute('aria-expanded')).toBe('true');
  });

  it('opens under a message with 「起草」, with words that say what to type', async () => {
    await openTab('messages');
    expect(toggle('mail:k1').textContent).toBe('desk.actions.draft');
    fireEvent.click(toggle('mail:k1'));
    expect(input('mail:k1').getAttribute('placeholder')).toBe('desk.messages.placeholder');
    expect(screen.getByTestId('desk-send-mail:k1').textContent).toBe('desk.actions.sendToAi');
  });

  it('closes again when its button is pressed a second time', async () => {
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.click(toggle('task:a'));
    expect(openInputs()).toEqual([]);
  });

  it('is the only one open: opening another row’s closes this one', async () => {
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.click(toggle('task:b'));
    expect(openInputs()).toEqual(['desk-input-task:b']);
    fireEvent.click(toggle('task:c'));
    expect(openInputs()).toEqual(['desk-input-task:c']);
  });

  it('is the only one open across tabs as well', async () => {
    await openTab('messages');
    fireEvent.click(toggle('mail:k1'));
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    fireEvent.click(toggle('task:a'));
    fireEvent.click(screen.getByTestId('desk-tab-messages'));
    expect(openInputs()).toEqual([]);
  });
});

describe('drafts', () => {
  it('are kept per row while another row’s box is open', async () => {
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.change(input('task:a'), { target: { value: 'for a' } });
    fireEvent.click(toggle('task:b'));
    fireEvent.change(input('task:b'), { target: { value: 'for b' } });
    fireEvent.click(toggle('task:a'));
    expect(input('task:a').value).toBe('for a');
    fireEvent.click(toggle('task:b'));
    expect(input('task:b').value).toBe('for b');
  });

  it('survive closing and opening the panel', async () => {
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.change(input('task:a'), { target: { value: 'half a sentence' } });
    fireEvent.click(screen.getByTestId('desk-collapse'));
    await waitFor(() => expect(screen.queryByTestId('desk-panel')).toBeNull());
    fireEvent.click(screen.getByTestId('desk-ball'));
    await screen.findByTestId('desk-panel');
    fireEvent.click(screen.getByTestId('desk-tab-projects'));
    expect(input('task:a').value).toBe('half a sentence');
  });

  it('are cleared only for the row that was sent', async () => {
    await openTab('projects');
    fireEvent.click(toggle('task:b'));
    fireEvent.change(input('task:b'), { target: { value: 'keep me' } });
    fireEvent.click(toggle('task:a'));
    fireEvent.change(input('task:a'), { target: { value: 'send me' } });
    enter('task:a');
    await waitFor(() => expect(screen.queryByTestId('desk-input-task:a')).toBeNull());
    fireEvent.click(toggle('task:b'));
    expect(input('task:b').value).toBe('keep me');
    fireEvent.click(toggle('task:a'));
    expect(input('task:a').value).toBe('');
  });
});

describe('Enter in the input box', () => {
  it('sends what is typed', async () => {
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.change(input('task:a'), { target: { value: 'go on' } });
    enter('task:a');
    await waitFor(() =>
      expect(hooks.sendMessage).toHaveBeenCalledWith({ conversation_id: 'a', input: 'go on', files: [] })
    );
  });

  it('does not send while an input method is choosing a word, and sends once the word is chosen', async () => {
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.change(input('task:a'), { target: { value: 'ni hao' } });
    fireEvent.compositionStart(input('task:a'));
    enter('task:a');
    expect(hooks.sendMessage).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input('task:a'));
    fireEvent.change(input('task:a'), { target: { value: '你好' } });
    enter('task:a');
    await waitFor(() =>
      expect(hooks.sendMessage).toHaveBeenCalledWith({ conversation_id: 'a', input: '你好', files: [] })
    );
  });

  it('does not send on the Enter that an input method reports as its own (key code 229)', async () => {
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.change(input('task:a'), { target: { value: 'ni' } });
    fireEvent.keyDown(input('task:a'), { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(input('task:a'), { key: 'Enter', keyCode: 13, isComposing: true });
    expect(hooks.sendMessage).not.toHaveBeenCalled();
  });
});

describe('while an instruction is on its way', () => {
  it('locks only the row that is sending; another row can be written to meanwhile', async () => {
    let deliver: (value: unknown) => void = () => {};
    hooks.sendMessage.mockReturnValueOnce(new Promise((resolve) => (deliver = resolve)));
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.change(input('task:a'), { target: { value: 'slow one' } });
    fireEvent.click(screen.getByTestId('desk-send-task:a'));
    await waitFor(() => expect(input('task:a').disabled).toBe(true));
    // The other row is free.
    fireEvent.click(toggle('task:b'));
    expect(input('task:b').disabled).toBe(false);
    fireEvent.change(input('task:b'), { target: { value: 'quick one' } });
    enter('task:b');
    await waitFor(() => expect(hooks.sendMessage).toHaveBeenCalledTimes(2));
    await act(async () => deliver({ msg_id: 'm1' }));
  });

  it('does not send the same text twice when send is pressed again', async () => {
    hooks.sendMessage.mockReturnValue(new Promise(() => {}));
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.change(input('task:a'), { target: { value: 'once' } });
    fireEvent.click(screen.getByTestId('desk-send-task:a'));
    fireEvent.click(screen.getByTestId('desk-send-task:a'));
    enter('task:a');
    await waitFor(() => expect(hooks.sendMessage).toHaveBeenCalledTimes(1));
  });
});

describe('an instruction that did not go through', () => {
  it('stays where it was typed, with the reason and 「重试」', async () => {
    hooks.sendMessage.mockRejectedValue(new Error('backend offline'));
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.change(input('task:a'), { target: { value: 'Use blue' } });
    fireEvent.click(screen.getByTestId('desk-send-task:a'));
    await waitFor(() => expect(screen.getByTestId('desk-status-task:a').textContent).toContain('desk.status.failed'));
    expect(screen.getByTestId('desk-status-task:a').textContent).toContain('backend offline');
    expect([input('task:a').value, input('task:a').disabled]).toEqual(['Use blue', false]);
    expect(screen.getByTestId('desk-retry-task:a').textContent).toBe('desk.retry');
  });

  it('is sent again with the same text on 「重试」, and the box closes once it went through', async () => {
    hooks.sendMessage.mockRejectedValueOnce(new Error('backend offline')).mockResolvedValue({ msg_id: 'm2' });
    await openTab('projects');
    fireEvent.click(toggle('task:a'));
    fireEvent.change(input('task:a'), { target: { value: 'Use blue' } });
    fireEvent.click(screen.getByTestId('desk-send-task:a'));
    fireEvent.click(await screen.findByTestId('desk-retry-task:a'));
    await waitFor(() => expect(hooks.sendMessage).toHaveBeenCalledTimes(2));
    expect(hooks.sendMessage.mock.calls[1][0]).toEqual({ conversation_id: 'a', input: 'Use blue', files: [] });
    await waitFor(() => expect(screen.queryByTestId('desk-input-task:a')).toBeNull());
    expect(screen.getByTestId('desk-status-task:a').textContent).toBe('desk.status.sent');
  });

  it('says so in the row’s own words when the message’s assistant cannot be reached', async () => {
    hooks.sendMailInstruction.mockRejectedValue(new Error('mailbox offline'));
    await openTab('messages');
    fireEvent.click(toggle('mail:k1'));
    fireEvent.change(input('mail:k1'), { target: { value: 'Friday works' } });
    fireEvent.click(screen.getByTestId('desk-send-mail:k1'));
    await waitFor(() => expect(screen.getByTestId('desk-status-mail:k1').textContent).toContain('mailbox offline'));
    expect(input('mail:k1').value).toBe('Friday works');
    // The other reminder shows no failure.
    expect(screen.queryByTestId('desk-status-mail:k2')).toBeNull();
  });
});

describe('the rows’ input boxes as a hook', () => {
  it('opens one at a time and closes the open one on a second toggle', () => {
    const { result } = renderHook(() => useDeskCompose());
    act(() => result.current.toggle('a'));
    act(() => result.current.toggle('b'));
    expect(result.current.openId).toBe('b');
    act(() => result.current.toggle('b'));
    expect(result.current.openId).toBeNull();
  });

  it('closes a box only when asked for the one that is open', () => {
    const { result } = renderHook(() => useDeskCompose());
    act(() => result.current.toggle('a'));
    act(() => result.current.close('b'));
    expect(result.current.openId).toBe('a');
    act(() => result.current.close('a'));
    expect(result.current.openId).toBeNull();
  });

  it('keeps a draft per row and forgets only the one that is cleared', () => {
    const { result } = renderHook(() => useDeskCompose());
    act(() => result.current.setDraft('a', 'one'));
    act(() => result.current.setDraft('b', 'two'));
    act(() => result.current.clearDraft('a'));
    expect([result.current.draft('a'), result.current.draft('b'), result.current.draft('never')]).toEqual([
      '',
      'two',
      '',
    ]);
  });
});
