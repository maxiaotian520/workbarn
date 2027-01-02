import React from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stripWorkbarnContext } from '@/common/platformTypes';

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  refresh: vi.fn(),
  create: vi.fn(),
  messages: vi.fn(),
  assistants: vi.fn(),
  get: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: { update: { invoke: mocks.update }, create: { invoke: mocks.create } },
    assistants: { list: { invoke: mocks.assistants } },
    database: { getConversationMessages: { invoke: mocks.messages } },
  },
}));
vi.mock('@/renderer/hooks/agent/useManagedAgents', () => ({ useManagedAgentRuntimeCatalog: () => [] }));
vi.mock('@/renderer/components/agentThread/useHandOffSettings', () => ({
  default: () => async () => ({ model: 'default-model', thoughtLevel: 'medium' }),
}));
vi.mock('@renderer/pages/inbox/AssistantStart', () => ({
  agentLabel: (backend: string) => backend,
  saveFirstMessage: (id: string, input: string, files: unknown[] = []) =>
    sessionStorage.setItem(`first_${id}`, JSON.stringify({ input, files })),
}));
vi.mock('@renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: mocks.get,
  refreshConversationCache: mocks.refresh,
}));
import { Message } from '@arco-design/web-react';
import { continueWith, isTempChat, partsToHandOver } from '@/common/chat/agentHandOff';
import useAgentThread from '@/renderer/components/agentThread/useAgentThread';
import TempChatSendBoxSwitch, {
  TempChatContext,
  TempChatControl,
} from '@renderer/pages/conversation/components/TempChatSwitch';
import useTempChat from '@renderer/pages/conversation/hooks/useTempChat';
import { setTeamTempChat } from '@renderer/pages/conversation/utils/tempChat';

const switchOf = (): HTMLElement => screen.getByRole('switch');
const fresh = ({ children }: { children: React.ReactNode }): React.ReactElement => (
  <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>
);

beforeEach(() => {
  mocks.update.mockResolvedValue(true);
  mocks.refresh.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});

describe('「临时聊天」 switch', () => {
  const Page = ({ root }: { root: { id: string; extra?: unknown } }): React.ReactElement => (
    <TempChatContext.Provider value={{ ...useTempChat(root), testId: 'temp' }}>
      <TempChatSendBoxSwitch />
    </TempChatContext.Provider>
  );

  it('shows in the send box only when the page provides it, and saves the choice on the root', async () => {
    const { unmount } = render(<TempChatSendBoxSwitch />);
    expect(screen.queryByRole('switch')).toBeNull();
    unmount();

    render(<Page root={{ id: 'root-1', extra: {} }} />);
    expect(screen.getByText('conversation.tempChat.label')).toBeTruthy();
    expect(switchOf().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(switchOf());
    expect(switchOf().getAttribute('aria-checked')).toBe('true');
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledWith('root-1'));
    expect(mocks.update).toHaveBeenCalledWith({
      id: 'root-1',
      updates: { extra: { workbarn_temp_chat: true } },
      merge_extra: true,
    });
  });

  it('goes back to what is stored and says so when saving fails twice', async () => {
    mocks.update.mockRejectedValue(new Error('offline'));
    const error = vi.spyOn(Message, 'error').mockImplementation(() => () => undefined);
    render(<Page root={{ id: 'root-2', extra: { workbarn_temp_chat: true } }} />);
    fireEvent.click(switchOf());
    await waitFor(() => expect(error).toHaveBeenCalledWith('conversation.tempChat.saveFailed'));
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(switchOf().getAttribute('aria-checked')).toBe('true');
  });

  it('start page control reports the choice without saving anything', () => {
    const onChange = vi.fn();
    render(<TempChatControl on={false} onChange={onChange} />);
    fireEvent.click(switchOf());
    expect(onChange).toHaveBeenCalledWith(true, expect.anything());
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('a group chat stores it, and that its members are temporary, on every member', async () => {
    await setTeamTempChat({ assistants: [{ conversation_id: 'lead' }, { conversation_id: 'm1' }] }, true);
    expect(mocks.update.mock.calls.map(([call]) => [call.id, call.updates.extra])).toEqual([
      ['lead', { workbarn_temp_chat: true, workbarn_temp_part: true }],
      ['m1', { workbarn_temp_chat: true, workbarn_temp_part: true }],
    ]);
  });
});

describe('what a part is told', () => {
  const row = (id: string, temp = false): { id: string; extra: object } => ({
    id,
    extra: temp ? { workbarn_temp_part: true } : {},
  });

  it('hands over everything when off, and only the temporary parts at the end when on', () => {
    const parts = [row('a'), row('b', true), row('c'), row('d', true), row('e', true)];
    const ids = (temp: boolean, list = parts): string[] => partsToHandOver(list, temp, (part) => part).map((p) => p.id);
    expect(ids(false)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(ids(true)).toEqual(['d', 'e']);
    expect(ids(true, parts.slice(0, 3))).toEqual([]);
  });

  it('reads the choice from the root, and a copy of a temporary part as temporary', () => {
    expect(isTempChat({ extra: {} })).toBe(false);
    expect(isTempChat({ extra: { workbarn_temp_part: true } })).toBe(true);
    expect(isTempChat({ extra: { workbarn_temp_part: true, workbarn_temp_chat: false } })).toBe(false);
  });

  it('never carries the keys to the next part by itself', () => {
    const { extra } = continueWith({ workbarn_temp_chat: true, workbarn_temp_part: true }, 'root', 'claude');
    expect(extra).not.toHaveProperty('workbarn_temp_chat');
    expect(extra).not.toHaveProperty('workbarn_temp_part');
  });
});

describe('「临时聊天」 in a conversation', () => {
  const claude = {
    id: 'agent-claude',
    source: 'generated',
    enabled: true,
    agent_id: 'claude',
    agent: { acp_backend: 'claude' },
    agent_status: 'ok',
  };
  const conversation = (id: string, extra: Record<string, unknown>): Record<string, unknown> => ({
    id,
    name: 'Design review',
    type: 'acp',
    extra: {
      backend: 'claude',
      agent_id: 'claude',
      current_model_id: 'opus',
      thought_level: 'high',
      session_mode: 'acceptEdits',
      workspace: 'D:/w',
      ...extra,
    },
    assistant: { id: 'agent-claude', backend: 'claude', name: 'Claude Code' },
  });
  const said = (id: string, position: string, content: string, created_at: number): object => ({
    id,
    type: 'text',
    position,
    created_at,
    content: { content },
  });
  const firstOf = (id: string): string => JSON.parse(sessionStorage.getItem(`first_${id}`) ?? '{}').input;
  const open = async (root: Record<string, unknown>, parts: number) => {
    mocks.assistants.mockResolvedValue([claude]);
    const view = renderHook(() => useAgentThread(root as never), { wrapper: fresh });
    await waitFor(() => expect(view.result.current.parts).toHaveLength(parts));
    await waitFor(() => expect(view.result.current.current?.id).toBe('agent-claude'));
    return view.result;
  };

  it('on: the same agent goes on in a clean part, with its model, effort and permission, told nothing', async () => {
    mocks.messages.mockResolvedValue({ items: [said('u1', 'right', 'the secret plan', 1)] });
    mocks.create.mockResolvedValue({ id: 'clean', extra: { workbarn_temp_part: true } });
    const result = await open(conversation('root', {}), 1);
    expect(result.current.handsOff).toBe(false);
    act(() => result.current.temp.setOn(true));
    // Nothing is created until the next message.
    expect(result.current.handsOff).toBe(true);
    expect(mocks.create).not.toHaveBeenCalled();
    await act(() => result.current.handOff({ input: 'think freely', files: [] }));
    const request = mocks.create.mock.calls[0][0];
    expect(request.assistant.id).toBe('agent-claude');
    expect(request.assistant.conversation_overrides).toMatchObject({
      model: 'opus',
      thought_level: 'high',
      permission: 'acceptEdits',
    });
    expect(request.extra).toMatchObject({ workspace: 'D:/w', workbarn_thread: 'root', workbarn_temp_part: true });
    expect(firstOf('clean')).toBe('think freely');
    // The part matches the switch: the message after it goes there as usual.
    await waitFor(() => expect(result.current.last?.id).toBe('clean'));
    expect(result.current.handsOff).toBe(false);
  });

  it('off: the next part gets the whole conversation and is an ordinary one again', async () => {
    mocks.get.mockResolvedValue(conversation('clean', { workbarn_thread: 'root', workbarn_temp_part: true }));
    mocks.messages.mockImplementation(async ({ conversation_id }: { conversation_id: string }) => ({
      items: [
        conversation_id === 'root' ? said('u1', 'right', 'the secret plan', 1) : said('u2', 'right', 'free idea', 2),
      ],
    }));
    mocks.create.mockResolvedValue({ id: 'again', extra: {} });
    const root = conversation('root', { workbarn_thread_parts: ['clean'], workbarn_temp_chat: true });
    const result = await open(root, 2);
    expect(result.current.handsOff).toBe(false);
    act(() => result.current.temp.setOn(false));
    await act(() => result.current.handOff({ input: 'go on', files: [] }));
    expect(mocks.create.mock.calls[0][0].extra).not.toHaveProperty('workbarn_temp_part');
    const first = firstOf('again');
    expect(stripWorkbarnContext(first)).toBe('go on');
    expect(first).toContain('the secret plan');
    expect(first).toContain('free idea');
    expect(first).toContain('(temporary chat) off');
  });

  it('switched on and off again before a message: nothing happens', async () => {
    const result = await open(conversation('root', {}), 1);
    act(() => result.current.temp.setOn(true));
    act(() => result.current.temp.setOn(false));
    expect(result.current.handsOff).toBe(false);
    await act(() => result.current.handOff({ input: 'hi', files: [] }));
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
