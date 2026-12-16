import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ScreenAskTicket } from '@/common/types/screenAsk';

type Frame = { type: string; data: unknown; msg_id: string; conversation_id: string; position?: string };

const hooks = vi.hoisted(() => ({
  stream: null as null | ((frame: unknown) => void),
  create: vi.fn(),
  ensureRuntime: vi.fn(),
  sendMessage: vi.fn(),
  messages: [] as unknown[],
  processing: true,
  autoStartChoice: vi.fn(),
  adoptAutoDecision: vi.fn(),
  openDeskTarget: vi.fn(async () => null),
}));

vi.mock('react-i18next', () => {
  const t = (key: string, options?: Record<string, unknown>): string =>
    options ? `${key}|${JSON.stringify(options)}` : key;
  return { useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }) };
});

const AGENTS = [
  { id: 'a-claude', name: 'Claude Code', agent: { acp_backend: 'claude' } },
  { id: 'a-codex', name: 'Codex', agent: { acp_backend: 'codex' } },
];

vi.mock('@/common', () => ({
  ipcBridge: {
    assistants: { list: { invoke: async () => AGENTS } },
    conversation: {
      create: { invoke: (...args: unknown[]) => hooks.create(...args) },
      ensureRuntime: { invoke: (...args: unknown[]) => hooks.ensureRuntime(...args) },
    },
    acpConversation: {
      sendMessage: { invoke: (...args: unknown[]) => hooks.sendMessage(...args) },
      responseStream: {
        on: (listener: (frame: unknown) => void) => {
          hooks.stream = listener;
          return () => {
            hooks.stream = null;
          };
        },
      },
    },
    database: {
      getConversationMessages: { invoke: async () => ({ items: hooks.messages }) },
    },
  },
}));
vi.mock('@renderer/pages/inbox/MailAiChat', () => ({ replyAgents: (rows: unknown[]) => rows }));
vi.mock('@renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: async (id: string) => ({ id, runtime: { is_processing: hooks.processing } }),
}));
vi.mock('@/renderer/hooks/editResend/useEditResend', () => ({
  messageText: (row: { type: string; hidden?: boolean; content: { content: string } }) =>
    row.type === 'text' && !row.hidden ? row.content.content : null,
}));
vi.mock('@/renderer/components/agentThread/autoAgent', () => ({
  autoStartChoice: (...args: unknown[]) => hooks.autoStartChoice(...args),
  adoptAutoDecision: (...args: unknown[]) => hooks.adoptAutoDecision(...args),
}));
vi.mock('@/renderer/components/Markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid='markdown'>{children}</div>,
}));
vi.mock('@renderer/pages/deskAssistant/deskApi', () => ({
  openDeskTarget: (...args: unknown[]) => hooks.openDeskTarget(...(args as [])),
}));

import AnswerPage from '@renderer/pages/screenAsk/AnswerPage';
import { ANSWER_POLL_MS } from '@renderer/pages/screenAsk/useScreenAnswer';

const ticketFor = (askId: string, agent = 'a-codex'): ScreenAskTicket => ({
  askId,
  question: 'What does this chart show?',
  agent,
  imagePath: 'D:\\Workbarn\\data\\screen-ask\\shot.png',
  rect: { x: 10, y: 20, width: 300, height: 200 },
  createdAt: 1,
});

let ticket: ScreenAskTicket;
const request = vi.fn(async (action: string, _payload?: Record<string, unknown>): Promise<unknown> => {
  if (action === 'screenAskTicket') return ticket;
  return null;
});
const calls = (action: string): unknown[] => request.mock.calls.filter(([name]) => name === action).map(([, p]) => p);

let counter = 0;
const mount = async (agent = 'a-codex'): Promise<string> => {
  counter += 1;
  const askId = `ask-${counter}`;
  ticket = ticketFor(askId, agent);
  render(
    <MemoryRouter initialEntries={[`/screen-ask/answer?ask=${askId}`]}>
      <AnswerPage />
    </MemoryRouter>
  );
  await waitFor(() => expect(hooks.sendMessage).toHaveBeenCalled());
  return askId;
};

const frame = (patch: Partial<Frame>): void => {
  act(() => {
    hooks.stream?.({ type: 'text', data: '', msg_id: 'm1', conversation_id: 'conv-1', position: 'left', ...patch });
  });
};

beforeEach(() => {
  hooks.create.mockReset().mockImplementation(async () => ({ id: 'conv-1' }));
  hooks.ensureRuntime.mockReset().mockResolvedValue({});
  hooks.sendMessage.mockReset().mockResolvedValue({ msg_id: 'u1', turn_id: 't1' });
  hooks.autoStartChoice.mockReset();
  hooks.adoptAutoDecision.mockReset().mockResolvedValue(undefined);
  hooks.openDeskTarget.mockClear();
  hooks.messages = [];
  hooks.processing = true;
  request.mockClear();
  window.workbarnAPI = { request } as unknown as typeof window.workbarnAPI;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('screen ask answer bubble', () => {
  it('creates a sidebar conversation for the chosen agent and sends the question with the image', async () => {
    const askId = await mount();
    expect(calls('screenAskTicket')).toContainEqual({ askId });
    expect(hooks.create).toHaveBeenCalledTimes(1);
    const created = hooks.create.mock.calls[0][0] as {
      name: string;
      assistant: { id: string };
      extra: Record<string, unknown>;
    };
    expect(created.assistant.id).toBe('a-codex');
    // The question is shortened to 24 characters in the name.
    expect(created.name).toBe('screenAsk.conversationTitle|{"question":"What does this chart sh…"}');
    expect(created.extra.workbarn_screen_ask).toBe(true);
    // An ordinary conversation: no marker that keeps it out of the sidebar, no project folder.
    expect(created.extra.workbarn_inbox).toBeUndefined();
    expect(created.extra.workspace).toBeUndefined();
    const sent = hooks.sendMessage.mock.calls[0][0] as { input: string; conversation_id: string; files: unknown[] };
    expect(sent.conversation_id).toBe('conv-1');
    expect(sent.input.startsWith('What does this chart show?')).toBe(true);
    expect(sent.files).toEqual([{ kind: 'local', path: ticket.imagePath }]);
    expect(hooks.autoStartChoice).not.toHaveBeenCalled();
    expect(screen.getByTestId('screen-ask-answer-question').textContent).toBe('What does this chart show?');
    expect(screen.getByTestId('screen-ask-waiting')).toBeTruthy();
    expect(calls('screenAskAnswerWindow')).toContainEqual({ askId, op: 'ready' });
  });

  it('joins streamed text of this conversation only, then shows the stored reply when it finishes', async () => {
    await mount();
    frame({ data: 'It shows ', msg_id: 'm1' });
    frame({ data: 'sales.', msg_id: 'm1' });
    frame({ data: 'ignored', conversation_id: 'other' });
    frame({ type: 'user_content', data: 'echo', position: 'right', msg_id: 'u1' });
    expect(screen.getByTestId('markdown').textContent).toBe('It shows sales.');
    hooks.messages = [
      {
        id: '1',
        msg_id: 'm1',
        type: 'text',
        position: 'left',
        created_at: 2,
        content: { content: 'It shows sales by month.' },
      },
      { id: '0', msg_id: 'u1', type: 'text', position: 'right', created_at: 1, content: { content: 'question' } },
    ];
    frame({ type: 'finish', data: null });
    await waitFor(() => expect(screen.getByTestId('markdown').textContent).toBe('It shows sales by month.'));
    expect(screen.getByTestId('screen-ask-answer').getAttribute('data-phase')).toBe('done');
  });

  it('asks Auto which agent answers and moves the decision to the new conversation', async () => {
    hooks.autoStartChoice.mockResolvedValue({
      assistant: AGENTS[1],
      model: 'gpt-x',
      thoughtLevel: 'high',
      extra: { workbarn_auto: true, workbarn_auto_reason: 'image', workbarn_auto_rule: null },
      note: 'dispatch note',
      decisionId: 'auto-start-1',
    });
    await mount('__workbarn_auto__');
    const choice = hooks.autoStartChoice.mock.calls[0][0] as { assistant: { id: string }; text: string };
    expect(choice.assistant.id).toBe('a-claude');
    expect(choice.text).toBe('What does this chart show?');
    const created = hooks.create.mock.calls[0][0] as {
      assistant: { id: string; conversation_overrides: Record<string, unknown> };
      extra: Record<string, unknown>;
    };
    expect(created.assistant.id).toBe('a-codex');
    expect(created.assistant.conversation_overrides).toEqual({ model: 'gpt-x', thought_level: 'high' });
    expect(created.extra).toMatchObject({ workbarn_auto: true, workbarn_screen_ask: true, current_model_id: 'gpt-x' });
    expect(hooks.adoptAutoDecision).toHaveBeenCalledWith('auto-start-1', 'conv-1');
    const sent = hooks.sendMessage.mock.calls[0][0] as { input: string };
    expect(sent.input).toContain('dispatch note');
  });

  it('closes on a click on the card, but not on its copy and open buttons', async () => {
    const askId = await mount();
    frame({ data: 'Answer text' });
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    fireEvent.click(screen.getByTestId('screen-ask-copy'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('Answer text'));
    expect(calls('screenAskAnswerWindow')).not.toContainEqual({ askId, op: 'close' });
    fireEvent.click(screen.getByTestId('screen-ask-open'));
    await waitFor(() =>
      expect(hooks.openDeskTarget).toHaveBeenCalledWith({ kind: 'conversation', conversationId: 'conv-1' })
    );
    // Opening in Workbarn closes the bubble afterwards, by itself.
    await waitFor(() => expect(calls('screenAskAnswerWindow')).toContainEqual({ askId, op: 'close' }));
    request.mockClear();
    fireEvent.click(screen.getByTestId('screen-ask-answer'));
    expect(calls('screenAskAnswerWindow')).toContainEqual({ askId, op: 'close' });
  });

  it('points to Workbarn when the agent asks for a permission', async () => {
    await mount();
    frame({ type: 'acp_permission', data: {} });
    fireEvent.click(await screen.findByTestId('screen-ask-permission'));
    await waitFor(() =>
      expect(hooks.openDeskTarget).toHaveBeenCalledWith({ kind: 'conversation', conversationId: 'conv-1' })
    );
  });

  it('reads the stored reply when the stream stays quiet', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mount();
    hooks.processing = false;
    hooks.messages = [
      { id: '1', msg_id: 'm1', type: 'text', position: 'left', created_at: 2, content: { content: 'From storage' } },
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ANSWER_POLL_MS * 2 + 100);
    });
    await waitFor(() => expect(screen.getByTestId('markdown').textContent).toBe('From storage'));
    expect(screen.getByTestId('screen-ask-answer').getAttribute('data-phase')).toBe('done');
  });

  it('says why when no agent is available', async () => {
    hooks.create.mockReset();
    counter += 1;
    ticket = ticketFor(`ask-${counter}`, 'a-missing');
    const { ipcBridge } = await import('@/common');
    const list = vi.spyOn(ipcBridge.assistants.list, 'invoke').mockResolvedValueOnce([]);
    render(
      <MemoryRouter initialEntries={[`/screen-ask/answer?ask=${ticket.askId}`]}>
        <AnswerPage />
      </MemoryRouter>
    );
    expect((await screen.findByTestId('screen-ask-failed')).textContent).toContain('screenAsk.answer.noAgents');
    expect(hooks.create).not.toHaveBeenCalled();
    list.mockRestore();
  });
});
