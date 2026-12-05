import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IMessageText, TMessage } from '@/common/chat/chatLib';
import { stripWorkbarnContext } from '@/common/platformTypes';

const mocks = vi.hoisted(() => ({
  clone: vi.fn(),
  get: vi.fn(),
  navigate: vi.fn(),
  opener: null as null | ((id: string) => void),
  // The send box answers "stop the running reply" at once.
  emit: vi.fn((event: string, payload?: { done?: () => void }) => {
    if (event === 'acp.turn.stop') payload?.done?.();
  }),
  list: [] as TMessage[],
  assistants: vi.fn(),
  messages: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  feeds: {} as Record<string, TMessage[]>,
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: {
      createWithConversation: { invoke: mocks.clone },
      create: { invoke: mocks.create },
      update: { invoke: mocks.update },
    },
    assistants: { list: { invoke: mocks.assistants } },
    database: { getConversationMessages: { invoke: mocks.messages } },
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }) }));
vi.mock('@/renderer/hooks/agent/useManagedAgents', () => ({ useManagedAgentRuntimeCatalog: () => [] }));
vi.mock('@/renderer/components/agentThread/useHandOffSettings', () => ({
  default: () => async () => ({ model: 'default-model', thoughtLevel: 'medium' }),
}));
vi.mock('@renderer/pages/inbox/AssistantStart', () => ({
  agentLabel: (backend: string) => backend,
  saveFirstMessage: (id: string, input: string, files: unknown[] = []) =>
    sessionStorage.setItem(`acp_initial_message_${id}`, JSON.stringify(files.length ? { input, files } : { input })),
}));
// The thread timeline: each part's feed reports its messages; the timeline lists what it is given.
vi.mock('@renderer/pages/team/groupChat/MemberFeed', () => ({
  default: ({
    conversationId,
    onMessages,
  }: {
    conversationId: string;
    onMessages: (id: string, messages: TMessage[]) => void;
  }) => {
    React.useEffect(() => onMessages(conversationId, mocks.feeds[conversationId] ?? []), [conversationId, onMessages]);
    return null;
  },
}));
vi.mock('@renderer/pages/team/groupChat/GroupTimeline', () => ({
  default: ({ items }: { items: Array<{ message?: { content?: { content?: string } } }> }) => (
    <div data-testid='timeline'>{items.map((item) => item.message?.content?.content ?? '').join('|')}</div>
  ),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: mocks.get,
  refreshConversationCache: vi.fn(),
}));
vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({ useMessageList: () => mocks.list }));
vi.mock('@/renderer/utils/emitter', () => ({ emitter: { emit: mocks.emit } }));
vi.mock('@/renderer/hooks/context/ConversationOpenContext', () => ({ useConversationOpener: () => mocks.opener }));
import { useEditResend } from '@/renderer/hooks/editResend/useEditResend';
import { addEditedTurn, isInEditedTurn, readEditedTurns } from '@/renderer/hooks/editResend/editedTurns';
import { ThreadRerunContext } from '@/renderer/components/agentThread/ThreadRerunContext';
import { GroupEditContext } from '@/renderer/hooks/editResend/GroupEditContext';
import { GROUP_EDIT_HINT } from '@/renderer/hooks/editResend/editedTurns';
import useAgentThread from '@/renderer/components/agentThread/useAgentThread';
import ThreadTimeline from '@/renderer/components/agentThread/ThreadTimeline';
import { hideFrom, visibleTurns } from '@/renderer/components/agentThread/agentThread';

const text = (id: string, position: 'left' | 'right', content: string, created_at: number): IMessageText => ({
  id,
  msg_id: id,
  conversation_id: 'c1',
  type: 'text',
  position,
  created_at,
  content: { content },
});

afterEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe('useEditResend', () => {
  it('re-runs the latest prompt in place: records the replaced turn and asks the send box to resend', async () => {
    const { result } = renderHook(() => useEditResend('c1'));
    await result.current({
      message: text('u2', 'right', 'old', 500),
      text: 'new prompt',
      files: ['D:/a.png'],
      isLatest: true,
    });
    expect(readEditedTurns('c1')[0].from).toBe(500);
    const [event, payload] = mocks.emit.mock.calls[0];
    expect(event).toBe('acp.edit.resend');
    expect(payload).toMatchObject({ conversation_id: 'c1', files: [{ kind: 'local', path: 'D:/a.png' }] });
    expect(stripWorkbarnContext(payload.input)).toBe('new prompt');
    expect(mocks.clone).not.toHaveBeenCalled();
  });

  it('re-runs an earlier prompt in a fresh conversation using the id the backend returns', async () => {
    mocks.list = [
      text('u1', 'right', 'first question', 100),
      text('a1', 'left', 'first answer', 200),
      text('u2', 'right', 'edited one', 300),
      text('a2', 'left', 'later answer', 400),
    ];
    mocks.get.mockResolvedValue({
      id: 'c1',
      type: 'acp',
      name: 'Old',
      extra: { workspace: 'D:/w', acp_session_id: 's1', workbarn_thread: 'root-0' },
    });
    mocks.clone.mockResolvedValue({ id: 'server-id' });
    const { result } = renderHook(() => useEditResend('c1'));
    await result.current({
      message: text('u2', 'right', 'edited one', 300),
      text: 'fixed',
      files: [],
      isLatest: false,
    });

    const sent = mocks.clone.mock.calls[0][0].conversation;
    // A conversation of its own: not a later part of the source's agent-switch chain.
    expect(sent.extra).toMatchObject({ workspace: 'D:/w', acp_session_id: undefined, workbarn_thread: undefined });
    expect(sent.name).toBe('fixed');
    expect(mocks.navigate).toHaveBeenCalledWith('/conversation/server-id');
    const initial = JSON.parse(sessionStorage.getItem('acp_initial_message_server-id') || '{}');
    expect(stripWorkbarnContext(initial.input)).toBe('fixed');
    expect(initial.input).toContain('User: first question');
    expect(initial.input).toContain('Assistant: first answer');
    expect(initial.input).not.toContain('later answer');
  });

  it('inside the Messages page, an app dock or the workbench, opens the new conversation in that panel', async () => {
    const opener = vi.fn();
    mocks.opener = opener;
    mocks.list = [text('u1', 'right', 'first', 100), text('a1', 'left', 'answer', 200)];
    mocks.get.mockResolvedValue({ id: 'c1', type: 'acp', name: 'Old', extra: { workbarn_inbox: 'all' } });
    mocks.clone.mockResolvedValue({ id: 'server-id' });
    const { result } = renderHook(() => useEditResend('c1'));
    await result.current({ message: text('u1', 'right', 'first', 100), text: 'again', files: [], isLatest: false });
    expect(opener).toHaveBeenCalledWith('server-id');
    expect(mocks.navigate).not.toHaveBeenCalled();
    mocks.opener = null;
  });
});

describe('edit and re-run in a team', () => {
  it('re-runs an earlier message of a team member in place instead of copying it (side-by-side view)', async () => {
    mocks.get.mockResolvedValue({ id: 'c1', type: 'acp', name: 'Member', extra: { teamId: 'team-1', slot_id: 's1' } });
    const { result } = renderHook(() => useEditResend('c1'));
    await result.current({
      message: text('u2', 'right', 'edited one', 300),
      text: 'fixed',
      files: ['D:/a.png'],
      isLatest: false,
    });

    expect(mocks.clone).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(readEditedTurns('c1')[0].from).toBe(300);
    const [event, payload] = mocks.emit.mock.calls[0];
    expect(event).toBe('acp.edit.resend');
    expect(payload).toMatchObject({ conversation_id: 'c1', files: [{ kind: 'local', path: 'D:/a.png' }] });
    expect(stripWorkbarnContext(payload.input)).toBe('fixed');
    expect(payload.input).toContain(GROUP_EDIT_HINT);
  });

  it('hands every edit inside a group chat to the group chat, latest or earlier', async () => {
    const groupEdit = vi.fn(async (): Promise<void> => undefined);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <GroupEditContext.Provider value={groupEdit}>{children}</GroupEditContext.Provider>
    );
    const { result } = renderHook(() => useEditResend('c1'), { wrapper });
    const message = text('u2', 'right', 'edited one', 300);
    await result.current({ message, text: 'fixed', files: ['D:/a.png'], isLatest: false });
    await result.current({ message, text: 'again', files: [], isLatest: true });

    expect(groupEdit).toHaveBeenNthCalledWith(1, {
      message,
      text: 'fixed',
      files: [{ kind: 'local', path: 'D:/a.png' }],
    });
    expect(groupEdit).toHaveBeenNthCalledWith(2, { message, text: 'again', files: [] });
    expect(mocks.clone).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
    expect(mocks.get).not.toHaveBeenCalled();
  });
});

describe('edit an earlier message in place (conversation shown as a thread)', () => {
  it('hands an earlier edit to the thread instead of opening a new conversation', async () => {
    const rerun = vi.fn().mockResolvedValue(undefined);
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <ThreadRerunContext.Provider value={rerun}>{children}</ThreadRerunContext.Provider>
    );
    const { result } = renderHook(() => useEditResend('part-1'), { wrapper });
    await result.current({
      message: text('u2', 'right', 'edited one', 300),
      text: 'fixed',
      files: ['D:/a.png'],
      isLatest: false,
    });
    expect(rerun).toHaveBeenCalledWith({
      partId: 'part-1',
      cutoff: 300,
      text: 'fixed',
      files: [{ kind: 'local', path: 'D:/a.png' }],
    });
    expect(mocks.clone).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
    // The latest message is still re-run in place by the send box, as before.
    await result.current({ message: text('u3', 'right', 'last', 500), text: 'again', files: [], isLatest: true });
    expect(rerun).toHaveBeenCalledTimes(1);
    expect(mocks.emit.mock.calls.at(-1)?.[0]).toBe('acp.edit.resend');
  });

  it('keeps only the turns before the edited message, without turns replaced earlier', () => {
    addEditedTurn('p1', { from: 150, until: 160 });
    const pages = [
      [text('u1', 'right', 'first', 100), text('a1', 'left', 'first answer', 120), text('x', 'right', 'dropped', 155)],
      [
        text('u2', 'right', 'second', 200),
        text('a2', 'left', 'second answer', 250),
        text('u3', 'right', 'edit me', 300),
      ],
    ] as TMessage[][];
    expect(visibleTurns(pages, ['p1', 'p2'], 300)).toEqual([
      { role: 'user', text: 'first' },
      { role: 'assistant', text: 'first answer' },
      { role: 'user', text: 'second' },
      { role: 'assistant', text: 'second answer' },
    ]);
  });

  it('hides the edited message and everything after it, across later parts', () => {
    hideFrom(['root', 'p2', 'p3'], 'p2', 700);
    expect(readEditedTurns('root')).toEqual([]);
    expect(isInEditedTurn(699, readEditedTurns('p2'))).toBe(false);
    expect(isInEditedTurn(700, readEditedTurns('p2'))).toBe(true);
    expect(isInEditedTurn(Date.now() + 60_000, readEditedTurns('p2'))).toBe(true);
    expect(isInEditedTurn(1, readEditedTurns('p3'))).toBe(true);
  });

  it('re-runs with the same agent, model and effort in a new part that knows only what came before', async () => {
    const root = {
      id: 'root',
      name: 'Design review',
      type: 'acp',
      extra: { backend: 'claude', agent_id: 'claude', current_model_id: 'opus', thought_level: 'high' },
      assistant: { id: 'agent-claude', backend: 'claude', name: 'Claude Code' },
    };
    mocks.assistants.mockResolvedValue([
      {
        id: 'agent-claude',
        source: 'generated',
        enabled: true,
        agent_id: 'claude',
        agent: { acp_backend: 'claude' },
        agent_status: 'ok',
      },
    ]);
    mocks.messages.mockResolvedValue({
      items: [
        text('u1', 'right', 'what is the plan', 100),
        text('a1', 'left', 'the plan is A', 200),
        text('u2', 'right', 'make it B', 300),
        text('a2', 'left', 'switched to B', 400),
      ],
    });
    mocks.create.mockResolvedValue({ id: 'new-part', extra: {} });
    const { result } = renderHook(() => useAgentThread(root as never));
    await waitFor(() => expect(result.current.parts).toHaveLength(1));
    await act(() => result.current.rerunFrom({ partId: 'root', cutoff: 300, text: 'make it C', files: [] }));
    // The running reply of the conversation is stopped first.
    expect(mocks.emit.mock.calls.some(([event]) => event === 'acp.turn.stop')).toBe(true);
    const request = mocks.create.mock.calls[0][0];
    expect(request.name).toBe('Design review');
    expect(request.assistant.id).toBe('agent-claude');
    expect(request.assistant.conversation_overrides).toMatchObject({ model: 'opus', thought_level: 'high' });
    expect(request.extra.workbarn_thread).toBe('root');
    // The root lists the new part: one conversation, one sidebar row.
    expect(mocks.update.mock.calls[0][0]).toMatchObject({
      id: 'root',
      updates: { extra: { workbarn_thread_parts: ['new-part'] } },
    });
    const first = JSON.parse(sessionStorage.getItem('acp_initial_message_new-part') || '{}');
    expect(stripWorkbarnContext(first.input)).toBe('make it C');
    expect(first.input).toContain('User: what is the plan');
    expect(first.input).toContain('Assistant: the plan is A');
    expect(first.input).not.toContain('make it B');
    expect(first.input).not.toContain('switched to B');
    // The edited message and its answer are hidden in the root.
    expect(isInEditedTurn(300, readEditedTurns('root'))).toBe(true);
    expect(isInEditedTurn(200, readEditedTurns('root'))).toBe(false);
  });

  it('re-runs with the agent picked in the switcher, with the model and effort picked for it', async () => {
    // The incident: Codex was picked, an earlier message was edited, and Claude (the last part's agent) answered.
    const root = {
      id: 'root',
      name: 'Deal scan',
      type: 'acp',
      extra: { backend: 'claude', agent_id: 'claude', current_model_id: 'opus', thought_level: 'high' },
      assistant: { id: 'agent-claude', backend: 'claude', name: 'Claude Code' },
    };
    const agent = (id: string, backend: string) => ({
      id,
      source: 'generated',
      enabled: true,
      agent_id: backend,
      agent: { acp_backend: backend },
      agent_status: 'ok',
    });
    mocks.assistants.mockResolvedValue([agent('agent-claude', 'claude'), agent('agent-codex', 'codex')]);
    mocks.messages.mockResolvedValue({
      items: [text('u1', 'right', 'scan the deals', 100), text('a1', 'left', 'found 3', 200)],
    });
    mocks.create.mockResolvedValue({ id: 'codex-part', extra: {} });
    // A cache of its own: the agent list of an earlier test must not be reused.
    const fresh = ({ children }: { children: React.ReactNode }) => (
      <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>
    );
    const { result } = renderHook(() => useAgentThread(root as never), { wrapper: fresh });
    await waitFor(() => expect(result.current.agents).toHaveLength(2));
    await waitFor(() => expect(result.current.parts).toHaveLength(1));
    act(() => result.current.choose('agent-codex'));
    act(() => result.current.setNextSettings({ model: 'gpt-6.2-sol', thoughtLevel: 'xhigh' }));
    await waitFor(() => expect(result.current.next?.id).toBe('agent-codex'));
    await act(() => result.current.rerunFrom({ partId: 'root', cutoff: 100, text: 'scan again', files: [] }));
    const request = mocks.create.mock.calls[0][0];
    expect(request.assistant.id).toBe('agent-codex');
    expect(request.assistant.conversation_overrides).toMatchObject({ model: 'gpt-6.2-sol', thought_level: 'xhigh' });
    // The pick is used up: the next message goes to the new part's agent as usual.
    expect(result.current.next).toBeUndefined();
  });

  it('shows a thread without the turns that were replaced', async () => {
    const parts = [
      { id: 'root', name: 'Claude Code', backend: 'claude', conversation: { id: 'root' } },
      { id: 'p2', name: 'Claude Code', backend: 'claude', conversation: { id: 'p2' } },
    ] as never[];
    mocks.feeds.root = [text('u1', 'right', 'keep me', 100), text('u2', 'right', 'replace me', 300)] as TMessage[];
    mocks.feeds.p2 = [text('u3', 'right', 'new text', 500)] as TMessage[];
    render(<ThreadTimeline parts={parts} />);
    await waitFor(() => expect(screen.getByTestId('timeline').textContent).toContain('replace me'));
    act(() => hideFrom(['root', 'p2'], 'root', 300));
    await waitFor(() => expect(screen.getByTestId('timeline').textContent).not.toContain('replace me'));
    expect(screen.getByTestId('timeline').textContent).toContain('keep me');
  });
});
