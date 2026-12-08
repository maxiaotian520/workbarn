/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { type PropsWithChildren } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMessageAcpToolCall, IMessageText, IMessageToolGroup, TMessage } from '@/common/chat/chatLib';
import type { MessageFileChangesProps } from '@/renderer/pages/conversation/Messages/MessageFileChanges';
import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useUpdateMessageList,
} from '@/renderer/pages/conversation/Messages/hooks';
import MessageList from '@/renderer/pages/conversation/Messages/MessageList';
import { AppTabContext } from '@/renderer/components/layout/Navigation/AppTabsContext';

const { parseDiffMock, useTeamPermissionMock, loadPageMock } = vi.hoisted(() => ({
  parseDiffMock: vi.fn(),
  useTeamPermissionMock: vi.fn(),
  loadPageMock: vi.fn(),
}));

vi.mock('@/renderer/utils/chat/messagePagination', async (original) => ({
  ...(await original<object>()),
  loadConversationMessagePage: loadPageMock,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
  }),
}));

vi.mock('react-router-dom', () => ({
  useLocation: () => ({
    key: 'location-key',
    state: {},
  }),
}));

vi.mock('@arco-design/web-react', () => ({
  Button: ({ children, onClick, ...rest }: PropsWithChildren<{ onClick?: () => void; 'data-testid'?: string }>) => (
    <button data-testid={rest['data-testid']} onClick={onClick}>
      {children}
    </button>
  ),
  Image: {
    PreviewGroup: ({ children }: PropsWithChildren) => <>{children}</>,
  },
}));

vi.mock('@/renderer/hooks/context/ConversationContext', () => ({
  useConversationContextSafe: () => ({ conversation_id: 'conversation-1', type: 'acp' }),
}));

vi.mock('@/renderer/pages/team/hooks/TeamPermissionContext', () => ({
  useTeamPermission: useTeamPermissionMock,
}));

let mockIsProcessing = false;
vi.mock('@/renderer/pages/conversation/runtime/useConversationRuntimeView', () => ({
  useConversationRuntimeView: () => ({ isProcessing: mockIsProcessing }),
}));

vi.mock('@/renderer/pages/conversation/Messages/artifacts', () => ({
  useConversationArtifacts: () => [],
}));

vi.mock('@/renderer/pages/conversation/Messages/useAutoScroll', () => ({
  useAutoScroll: () => ({
    handleScrollerRef: () => {},
    handleContentRef: () => {},
    handleScroll: () => {},
    handleWheel: () => {},
    handlePointerDown: () => {},
    showScrollButton: false,
    scrollToBottom: () => {},
    scrollElementIntoView: () => {},
    hideScrollButton: () => {},
  }),
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageText', () => ({
  default: ({ message, showCopyRow }: { message: IMessageText; showCopyRow?: boolean }) => (
    <div data-testid={`msgtext-${message.id}`} data-copy-row={String(showCopyRow ?? true)}>
      {message.content.content}
    </div>
  ),
}));

// The card has its own tests; here only where the list puts it matters.
vi.mock('@/renderer/pages/conversation/Messages/question/AskBlockCard', () => ({
  default: ({
    card,
    sourceConversationId,
    conversationId,
  }: {
    card: { messageId: string; questions: Array<{ question: string }> };
    sourceConversationId: string;
    conversationId: string;
  }) => (
    <div data-testid='ask-card' data-message-id={card.messageId} data-source={sourceConversationId}>
      {conversationId}:{card.questions.map((question) => question.question).join('|')}
    </div>
  ),
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageTips', () => ({
  default: () => <div>tips</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageToolCall', () => ({
  default: () => <div>tool_call</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageToolGroup', () => ({
  default: ({ message }: { message: IMessageToolGroup }) => (
    <div data-testid='tool-group' data-message-id={message.id}>
      tool_group
    </div>
  ),
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageAgentStatus', () => ({
  default: () => <div>agent_status</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessagePermission', () => ({
  default: () => <div>permission</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/acp/MessageAcpPermission', () => ({
  default: () => <div>acp_permission</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/acp/MessageAcpToolCall', () => ({
  default: ({ message }: { message: IMessageAcpToolCall }) => (
    <div
      data-testid='acp-tool-call'
      data-message-id={message.id}
      data-diff-count={message.content.update.content?.filter((item) => item.type === 'diff').length ?? 0}
    >
      acp_tool_call
    </div>
  ),
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessagePlan', () => ({
  default: () => <div>plan</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageThinking', () => ({
  default: () => <div>thinking</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageCronTrigger', () => ({
  default: () => <div>cron_trigger</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageSkillSuggest', () => ({
  default: () => <div>skill_suggest</div>,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/MessageToolGroupSummary', () => ({
  default: ({ messages }: { messages: Array<IMessageToolGroup | IMessageAcpToolCall> }) => (
    <div data-testid='tool-summary'>{messages.map((message) => message.id).join(',')}</div>
  ),
}));

vi.mock('@/renderer/pages/conversation/Messages/acp/MessageSubagentGroup', () => ({
  default: ({ runs }: { runs: Array<{ key: string; steps: Array<{ id: string }> }> }) => (
    <div data-testid='subagent-group'>
      {runs.map((run) => `${run.key}:${run.steps.map((step) => step.id).join('+')}`).join('|')}
    </div>
  ),
}));

vi.mock('@/renderer/pages/conversation/Messages/MessageFileChanges', () => ({
  __esModule: true,
  default: ({ diffsChanges }: MessageFileChangesProps) => (
    <div data-testid='file-changes' data-file-count={diffsChanges?.length ?? 0}>
      file_changes
    </div>
  ),
  parseDiff: parseDiffMock,
}));

vi.mock('@/renderer/pages/conversation/Messages/components/SelectionReplyButton', () => ({
  default: () => null,
}));

vi.mock('@/renderer/pages/conversation/PlanBar/PlanChecklist', () => ({
  default: ({ items, live }: { items: Array<{ content: string; status: string }>; live: boolean }) => (
    <div data-testid='plan-checklist' data-live={String(live)}>
      {items.map((item) => `${item.status}:${item.content}`).join('|')}
    </div>
  ),
}));

vi.mock('@icon-park/react', () => ({
  Down: () => <span>down</span>,
}));

function createTextMessage(): IMessageText {
  return {
    id: 'message-1',
    msg_id: 'msg-1',
    conversation_id: 'conversation-1',
    type: 'text',
    position: 'left',
    content: {
      content: 'streaming reply',
    },
    created_at: 1,
  };
}

type AcpToolCallOptions = {
  id?: string;
  status?: IMessageAcpToolCall['content']['update']['status'];
  content?: IMessageAcpToolCall['content']['update']['content'];
  truncated?: boolean;
};

function createAcpToolCall({
  id = 'acp-edit-1',
  status = 'in_progress',
  content,
  truncated = false,
}: AcpToolCallOptions = {}): IMessageAcpToolCall {
  return {
    id,
    msg_id: id,
    conversation_id: 'conversation-1',
    type: 'acp_tool_call',
    position: 'left',
    content: {
      session_id: 'session-1',
      ...(truncated
        ? {
            _compact: {
              truncated: true,
              original_size: 90000,
              preview_chars: 4096,
            },
          }
        : {}),
      update: {
        sessionUpdate: 'tool_call_update',
        tool_call_id: id,
        status,
        title: 'Edit file',
        kind: 'edit',
        content,
      },
    },
    created_at: 2,
  } as IMessageAcpToolCall;
}

function createToolGroup(content: IMessageToolGroup['content'], id = 'tool-group-1'): IMessageToolGroup {
  return {
    id,
    msg_id: id,
    conversation_id: 'conversation-1',
    type: 'tool_group',
    position: 'left',
    content,
    created_at: 2,
  };
}

function createToolCall(id: string, content: Record<string, unknown>, created_at: number): TMessage {
  return {
    id,
    msg_id: id,
    conversation_id: 'conversation-1',
    type: 'tool_call',
    position: 'left',
    content: { call_id: id, name: id, args: {}, ...content },
    created_at,
  } as unknown as TMessage;
}

/** The call that starts a sub-agent: the backend keeps it running for as long as the sub-agent works. */
function createSubagentLaunch(id: string, status: string, created_at: number): TMessage {
  return createToolCall(id, { status, args: { subagent_type: 'general-purpose', prompt: `do ${id}` } }, created_at);
}

function Wrapper({
  children,
  messages = [createTextMessage()],
  loading = false,
}: PropsWithChildren<{ messages?: TMessage[]; loading?: boolean }>): JSX.Element {
  return (
    <MessageListLoadingProvider value={loading}>
      <MessagePaginationProvider
        value={{ hasMoreBefore: false, hasMoreAfter: false, isLoadingBefore: false, isLoadingAnchor: false }}
      >
        <MessageListProvider value={messages}>{children}</MessageListProvider>
      </MessagePaginationProvider>
    </MessageListLoadingProvider>
  );
}

function textRow(id: string, content: string, created_at: number, position: 'left' | 'right' = 'left'): IMessageText {
  return {
    id,
    msg_id: id,
    conversation_id: 'conversation-1',
    type: 'text',
    position,
    content: { content },
    created_at,
  };
}

/** jsdom lays nothing out, so a test states the size of the list itself. Returns the undo. */
function mockListLayout(scrollHeight: number, clientHeight: number): () => void {
  const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(scrollHeight);
  const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(clientHeight);
  return () => {
    height.mockRestore();
    client.mockRestore();
  };
}

/** A conversation whose newest page shows only a few lines, with older history still on the server. */
function PagedWrapper({ children, messages }: PropsWithChildren<{ messages?: TMessage[] }>): JSX.Element {
  return (
    <MessageListLoadingProvider value={false}>
      <MessagePaginationProvider
        value={{
          oldestCursor: 'cursor-1',
          hasMoreBefore: true,
          hasMoreAfter: false,
          isLoadingBefore: false,
          isLoadingAnchor: false,
        }}
      >
        <MessageListProvider value={messages ?? [textRow('newest', 'Checking what finished before the restart.', 100)]}>
          {children}
        </MessageListProvider>
      </MessagePaginationProvider>
    </MessageListLoadingProvider>
  );
}

function ReplaceMessagesButton({ messages }: { messages: TMessage[] }): JSX.Element {
  const updateMessages = useUpdateMessageList();
  return <button onClick={() => updateMessages(messages)}>replace messages</button>;
}

describe('MessageList', () => {
  beforeEach(() => {
    mockIsProcessing = false;
    parseDiffMock.mockReset();
    parseDiffMock.mockReturnValue({
      file_name: 'file.ts',
      fullPath: '/workspace/file.ts',
      insertions: 1,
      deletions: 1,
      diff: 'diff',
    });
    useTeamPermissionMock.mockReturnValue(null);
  });

  it('loads earlier messages by itself when the newest page does not fill the window', async () => {
    // A page of folded agent steps: a few lines in a 600px window, so there is no scrollbar.
    const restoreLayout = mockListLayout(120, 600);
    loadPageMock.mockReset();
    loadPageMock
      .mockResolvedValueOnce({
        items: [textRow('older', 'The first question of this conversation', 10, 'right')],
        oldest_cursor: 'cursor-0',
        newest_cursor: null,
        has_more_before: false,
        has_more_after: false,
      })
      .mockResolvedValue({ items: [], oldest_cursor: null, has_more_before: false, has_more_after: false });
    try {
      render(<MessageList />, { wrapper: PagedWrapper });

      expect(await screen.findByTestId('msgtext-older')).toBeTruthy();
      expect(loadPageMock).toHaveBeenCalledTimes(1);
      expect(loadPageMock).toHaveBeenCalledWith('conversation-1', expect.objectContaining({ before: 'cursor-1' }));
      // The older message comes before the newest one.
      const ids = screen.getAllByTestId(/^msgtext-/).map((node) => node.dataset.testid);
      expect(ids).toEqual(['msgtext-older', 'msgtext-newest']);
    } finally {
      restoreLayout();
    }
  });

  it('loads nothing while its tab is in the background, then fills the list once the tab is shown', async () => {
    // A background tab is display:none: the list measures 0px, which says nothing about how long it is.
    let restoreLayout = mockListLayout(0, 0);
    loadPageMock.mockReset();
    loadPageMock.mockResolvedValue({
      items: [textRow('older', 'The first question of this conversation', 10, 'right')],
      oldest_cursor: 'cursor-0',
      newest_cursor: null,
      has_more_before: false,
      has_more_after: false,
    });
    const inTab = (active: boolean): JSX.Element => (
      <AppTabContext.Provider value={{ active, close: () => undefined }}>
        <PagedWrapper>
          <MessageList />
        </PagedWrapper>
      </AppTabContext.Provider>
    );
    try {
      const { rerender } = render(inTab(false));
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(loadPageMock).not.toHaveBeenCalled();

      // The tab comes to the front: the list now has a real height and is too short.
      restoreLayout();
      restoreLayout = mockListLayout(120, 600);
      rerender(inTab(true));

      await waitFor(() => expect(loadPageMock).toHaveBeenCalledTimes(1));
      expect(await screen.findByTestId('msgtext-older')).toBeTruthy();
    } finally {
      restoreLayout();
    }
  });

  it('stops filling by itself at the limit and offers a button for older messages instead', async () => {
    // 500 loaded rows that still do not fill the window, e.g. one long run of folded agent steps.
    const restoreLayout = mockListLayout(120, 600);
    const loaded = Array.from({ length: 500 }, (_, index) => textRow(`row-${index}`, `line ${index}`, 1000 + index));
    loadPageMock.mockReset();
    loadPageMock.mockResolvedValue({
      items: [textRow('older', 'An earlier message', 10, 'right')],
      oldest_cursor: 'cursor-0',
      newest_cursor: null,
      has_more_before: true,
      has_more_after: false,
    });
    try {
      render(
        <PagedWrapper messages={loaded}>
          <MessageList />
        </PagedWrapper>
      );
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(loadPageMock).not.toHaveBeenCalled();

      fireEvent.click(screen.getByTestId('message-list-load-earlier'));
      await waitFor(() => expect(loadPageMock).toHaveBeenCalledTimes(1));
      expect(loadPageMock).toHaveBeenCalledWith('conversation-1', expect.objectContaining({ before: 'cursor-1' }));
    } finally {
      restoreLayout();
    }
  });

  it('shows no button for older messages below the limit', () => {
    render(<MessageList />, { wrapper: PagedWrapper });
    expect(screen.queryByTestId('message-list-load-earlier')).toBeNull();
  });

  it('waits for the user to scroll up when the page already fills the window', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
    const client = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    loadPageMock.mockReset();
    try {
      render(<MessageList />, { wrapper: PagedWrapper });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(loadPageMock).not.toHaveBeenCalled();
    } finally {
      height.mockRestore();
      client.mockRestore();
    }
  });

  it('asks for the same older page only once, even if it brings nothing new', async () => {
    const restoreLayout = mockListLayout(120, 600);
    loadPageMock.mockReset();
    loadPageMock.mockResolvedValue({
      items: [],
      oldest_cursor: 'cursor-1',
      newest_cursor: null,
      has_more_before: true,
      has_more_after: false,
    });
    try {
      render(<MessageList />, { wrapper: PagedWrapper });
      await waitFor(() => expect(loadPageMock).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(loadPageMock).toHaveBeenCalledTimes(1);
    } finally {
      restoreLayout();
    }
  });

  it('renders a plan snapshot as the inline checklist instead of a raw plan row', () => {
    render(
      <>
        <MessageList />
        <ReplaceMessagesButton
          messages={[
            {
              id: 'text-before',
              msg_id: 'turn-a',
              conversation_id: 'conversation-1',
              type: 'text',
              position: 'left',
              created_at: 1,
              content: { content: 'before the plan' },
            } as TMessage,
            {
              id: 'plan:turn-a',
              msg_id: 'turn-a',
              conversation_id: 'conversation-1',
              type: 'plan',
              position: 'left',
              created_at: 2,
              content: { entries: [{ content: 'PLAN_ENTRY_MARKER', status: 'pending' }] },
            } as TMessage,
            {
              id: 'text-after',
              msg_id: 'turn-b',
              conversation_id: 'conversation-1',
              type: 'text',
              position: 'left',
              created_at: 3,
              content: { content: 'after the plan' },
            } as TMessage,
          ]}
        />
      </>,
      { wrapper: ({ children }) => <Wrapper>{children}</Wrapper> }
    );

    fireEvent.click(screen.getByText('replace messages'));

    // Assert on the ROW, not on rendered entry text: this file stubs the message
    // components, so entry text would be absent either way and the test would
    // pass against the unfixed code.
    const content = screen.getByTestId('message-list-content');
    expect(content.querySelectorAll('[data-message-type="plan"]')).toHaveLength(0);
    expect(content.querySelectorAll('[data-message-type="text"]')).toHaveLength(2);
    expect(screen.getByText('before the plan')).toBeInTheDocument();
    expect(screen.getByText('after the plan')).toBeInTheDocument();
    expect(screen.getByTestId('plan-checklist')).toHaveTextContent('pending:PLAN_ENTRY_MARKER');
  });

  it('keeps one checklist per turn at the first plan and updates it in place', () => {
    mockIsProcessing = true;
    const base = { conversation_id: 'conversation-1', position: 'left' as const };
    const planCall = (id: string, created_at: number, items: Array<{ content: string; status: string }>) =>
      ({
        ...base,
        id,
        msg_id: id,
        type: 'tool_call',
        created_at,
        content: {
          call_id: id,
          name: 'mcp__workbarn_project_memory__plan_update',
          args: { items },
          status: 'completed',
        },
      }) as TMessage;
    const messages = [
      {
        ...base,
        id: 'ask',
        msg_id: 'ask',
        type: 'text',
        position: 'right',
        created_at: 1,
        content: { content: 'do it' },
      },
      planCall('plan-1', 2, [
        { content: 'Read code', status: 'in_progress' },
        { content: 'Write tests', status: 'pending' },
      ]),
      { ...base, id: 'reply', msg_id: 'reply', type: 'text', created_at: 3, content: { content: 'working on it' } },
      planCall('plan-2', 4, [
        { content: 'Read code', status: 'completed' },
        { content: 'Write tests', status: 'in_progress' },
      ]),
    ] as TMessage[];

    render(<MessageList />, { wrapper: ({ children }) => <Wrapper messages={messages}>{children}</Wrapper> });

    const checklists = screen.getAllByTestId('plan-checklist');
    expect(checklists).toHaveLength(1);
    expect(checklists[0]).toHaveTextContent('completed:Read code|in_progress:Write tests');
    expect(checklists[0]).toHaveAttribute('data-live', 'true');
    // Placed where the plan was first published: before the later reply text.
    expect(
      checklists[0].compareDocumentPosition(screen.getByText('working on it')) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    // plan_update calls never show up as steps.
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  it('starts a new checklist on the next user turn and stops spinning once the turn ends', () => {
    const base = { conversation_id: 'conversation-1', position: 'left' as const, type: 'plan' as const };
    const messages = [
      {
        ...base,
        id: 'plan:a',
        msg_id: 'a',
        created_at: 1,
        content: { entries: [{ content: 'First', status: 'completed' }] },
      },
      {
        conversation_id: 'conversation-1',
        id: 'ask-2',
        msg_id: 'ask-2',
        type: 'text',
        position: 'right',
        created_at: 2,
        content: { content: 'next' },
      },
      {
        ...base,
        id: 'plan:b',
        msg_id: 'b',
        created_at: 3,
        content: { entries: [{ content: 'Second', status: 'in_progress' }] },
      },
    ] as TMessage[];

    render(<MessageList />, { wrapper: ({ children }) => <Wrapper messages={messages}>{children}</Wrapper> });

    const checklists = screen.getAllByTestId('plan-checklist');
    expect(checklists.map((item) => item.textContent)).toEqual(['completed:First', 'in_progress:Second']);
    expect(checklists.every((item) => item.getAttribute('data-live') === 'false')).toBe(true);
  });

  it('hides finished thinking and step groups and keeps only the active one', () => {
    const done = createAcpToolCall({ id: 'acp-done', status: 'completed' });
    const text = { ...createTextMessage(), id: 'between', created_at: 5 };
    const running = { ...createAcpToolCall({ id: 'acp-running', status: 'in_progress' }), created_at: 6 };

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[done, text, running]}>{children}</Wrapper>,
    });

    expect(screen.getAllByTestId('tool-summary').map((item) => item.textContent)).toEqual(['acp-running']);
  });

  it('keeps the latest finished step group visible only while the turn is still running', () => {
    const done = createAcpToolCall({ id: 'acp-last', status: 'completed' });
    const { rerender } = render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[done]}>{children}</Wrapper>,
    });
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
    mockIsProcessing = true;
    rerender(<MessageList />);
    expect(screen.getByTestId('tool-summary')).toHaveTextContent('acp-last');
  });

  it('gives each running sub-agent its own row and keeps its steps out of the main step line', () => {
    const messages = [
      createToolCall('main-step', { status: 'running' }, 10),
      createSubagentLaunch('agent-a', 'running', 11),
      createSubagentLaunch('agent-b', 'running', 12),
      createToolCall('a-1', { status: 'completed', parent_call_id: 'agent-a' }, 13),
      createToolCall('b-1', { status: 'running', parent_call_id: 'agent-b' }, 14),
      createToolCall('a-2', { status: 'running', parent_call_id: 'agent-a' }, 15),
    ];

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={messages}>{children}</Wrapper>,
    });

    expect(screen.getAllByTestId('tool-summary').map((item) => item.textContent)).toEqual(['main-step']);
    expect(screen.getAllByTestId('subagent-group').map((item) => item.textContent)).toEqual([
      'agent-a:a-1+a-2|agent-b:b-1',
    ]);
  });

  it('keeps sub-agent rows after the reply ended while one still runs, and drops them once all are done', () => {
    const reply = { ...createTextMessage(), id: 'reply', created_at: 20 };
    const stillRunning = [
      createSubagentLaunch('agent-a', 'completed', 11),
      createSubagentLaunch('agent-b', 'running', 12),
      createToolCall('b-1', { status: 'running', parent_call_id: 'agent-b' }, 13),
      reply,
    ];
    const { unmount } = render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={stillRunning}>{children}</Wrapper>,
    });
    expect(screen.getByTestId('subagent-group')).toHaveTextContent('agent-a:|agent-b:b-1');
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
    unmount();

    const allDone = [
      createSubagentLaunch('agent-a', 'completed', 11),
      createSubagentLaunch('agent-b', 'completed', 12),
      createToolCall('b-1', { status: 'completed', parent_call_id: 'agent-b' }, 13),
      reply,
    ];
    const { rerender } = render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={allDone}>{children}</Wrapper>,
    });
    expect(screen.queryByTestId('subagent-group')).not.toBeInTheDocument();

    // While the reply that started them is still being written, finished rows stay (with their check marks).
    mockIsProcessing = true;
    rerender(<MessageList />);
    expect(screen.getByTestId('subagent-group')).toHaveTextContent('agent-a:|agent-b:b-1');
  });

  it('does not bring back finished sub-agent rows of an earlier turn while a later reply runs', () => {
    mockIsProcessing = true;
    const messages = [
      createSubagentLaunch('old-agent', 'completed', 11),
      textRow('user-2', 'next question', 20, 'right'),
      createSubagentLaunch('new-agent', 'completed', 21),
    ];

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={messages}>{children}</Wrapper>,
    });

    expect(screen.getAllByTestId('subagent-group').map((item) => item.textContent)).toEqual(['new-agent:']);
  });

  it('leaves a sub-agent step in the main step line when its launch is not loaded', () => {
    const orphan = createToolCall('orphan-step', { status: 'running', parent_call_id: 'not-loaded' }, 10);

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[orphan]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent('orphan-step');
    expect(screen.queryByTestId('subagent-group')).not.toBeInTheDocument();
  });

  it('stops showing a sub-agent as running once the user has stopped everything', () => {
    localStorage.setItem('workbarn.backgroundStoppedAt.conversation-1', '50');
    try {
      render(<MessageList />, {
        wrapper: ({ children }) => (
          <Wrapper messages={[createSubagentLaunch('agent-a', 'running', 11)]}>{children}</Wrapper>
        ),
      });
      expect(screen.queryByTestId('subagent-group')).not.toBeInTheDocument();
    } finally {
      localStorage.removeItem('workbarn.backgroundStoppedAt.conversation-1');
    }
  });

  it('renders message rows with external margin spacing in the plain scroll list', () => {
    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper>{children}</Wrapper>,
    });

    expect(screen.getByTestId('message-list-scroller')).toBeInTheDocument();
    expect(screen.getByTestId('message-list-content')).toBeInTheDocument();

    const messageRow = screen.getByTestId('message-text-left');
    expect(messageRow.className).toContain('m-t-10px');
    expect(messageRow.className).not.toContain('pt-10px');
  });

  it('uses container-responsive fluid width for standalone message rows', () => {
    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper>{children}</Wrapper>,
    });

    const messageRow = screen.getByTestId('message-text-left');
    expect(messageRow.className).toContain('chat-surface-fluid');
    expect(messageRow.className).not.toContain('w-[calc(100%-24px)]');
    expect(messageRow.className).not.toContain('md:w-[calc(100%-clamp(80px,10vw,240px))]');
    expect(messageRow.className).not.toContain('max-w-780px');
  });

  it('uses the same container-responsive width in team mode', () => {
    // Team and standalone rows share one class. Width is decided by the column the
    // rows are given, not by the mode: `.chat-surface-fluid` is full-width until
    // its container passes the gutter threshold. A team parallel column (~400px)
    // therefore still renders full width, while team single view — which fills the
    // chat area — gets the same gutters as a standalone conversation, leaving room
    // for the anchor rail instead of crowding the text.
    useTeamPermissionMock.mockReturnValue({
      isTeamMode: true,
      isLeaderAgent: true,
      leaderConversationId: 'conversation-1',
      allConversationIds: ['conversation-1'],
      propagateMode: vi.fn(),
      warmupSession: vi.fn().mockResolvedValue(undefined),
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper>{children}</Wrapper>,
    });

    const messageRow = screen.getByTestId('message-text-left');
    expect(messageRow.className).toContain('chat-surface-fluid');
    // No hardcoded viewport-based widths: the container query owns the breakpoint.
    expect(messageRow.className).not.toContain('w-[calc(100%-24px)]');
    expect(messageRow.className).not.toContain('md:w-[calc(100%-clamp(80px,10vw,240px))]');
  });

  it('shows the copy row only on the last AI text of each turn', () => {
    // Turn 1: thinking + text(a) + tool + text(b) -> row only on text(b).
    // A user message ends the turn. Turn 2: text(c) -> row on text(c).
    const messages = [
      { id: 'think-1', type: 'thinking', position: 'left', content: { content: 'thinking' }, created_at: 1 },
      { id: 'text-a', type: 'text', position: 'left', content: { content: 'a' }, created_at: 2 },
      { id: 'tool-1', type: 'tool_call', position: 'left', content: { content: 't' }, created_at: 3 },
      { id: 'text-b', type: 'text', position: 'left', content: { content: 'b' }, created_at: 4 },
      { id: 'user-1', type: 'text', position: 'right', content: { content: 'q' }, created_at: 5 },
      { id: 'text-c', type: 'text', position: 'left', content: { content: 'c' }, created_at: 6 },
    ] as unknown as IMessageText[];

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={messages}>{children}</Wrapper>,
    });

    // Intermediate AI text (followed by a tool then another text) hides the row.
    expect(screen.getByTestId('msgtext-text-a').getAttribute('data-copy-row')).toBe('false');
    // Last AI text of turn 1 (after the tool block) keeps the row — fallback strategy.
    expect(screen.getByTestId('msgtext-text-b').getAttribute('data-copy-row')).toBe('true');
    // User message always keeps its own row.
    expect(screen.getByTestId('msgtext-user-1').getAttribute('data-copy-row')).toBe('true');
    // Turn 2's only/last text keeps the row.
    expect(screen.getByTestId('msgtext-text-c').getAttribute('data-copy-row')).toBe('true');
  });

  it('withholds the streaming turn copy row but keeps earlier finished turns', () => {
    mockIsProcessing = true;
    // Turn 1 finished (text-a), then a user message, then turn 2 still streaming (text-b).
    const messages = [
      { id: 'text-a', type: 'text', position: 'left', content: { content: 'a' }, created_at: 1 },
      { id: 'user-1', type: 'text', position: 'right', content: { content: 'q' }, created_at: 2 },
      { id: 'text-b', type: 'text', position: 'left', content: { content: 'b' }, created_at: 3 },
    ] as unknown as IMessageText[];

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={messages}>{children}</Wrapper>,
    });

    // Earlier finished turn keeps its row even while a later turn streams.
    expect(screen.getByTestId('msgtext-text-a').getAttribute('data-copy-row')).toBe('true');
    // The in-progress final turn withholds its row until streaming ends.
    expect(screen.getByTestId('msgtext-text-b').getAttribute('data-copy-row')).toBe('false');
  });

  it('puts the question card of an ask block right under the latest reply', () => {
    const ask = '<!--ask {"questions":[{"question":"Which port?","options":[{"label":"8080"}]}]} -->';
    const messages = [
      { id: 'user-1', type: 'text', position: 'right', content: { content: 'Start it' }, created_at: 1 },
      { id: 'text-a', type: 'text', position: 'left', content: { content: `Which port?\n${ask}` }, created_at: 2 },
    ] as unknown as IMessageText[];

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={messages}>{children}</Wrapper>,
    });

    const card = screen.getByTestId('ask-card');
    expect(card.getAttribute('data-message-id')).toBe('text-a');
    expect(card.textContent).toBe('conversation-1:Which port?');
    // Directly after the reply's own row.
    expect(document.getElementById('message-text-a')?.nextElementSibling).toBe(card);
  });

  it('shows no question card for an earlier reply, or once the user has sent something after it', () => {
    const ask = '<!--ask {"questions":[{"question":"Which port?"}]} -->';
    const asking = {
      id: 'text-a',
      type: 'text',
      position: 'left',
      content: { content: `Port?\n${ask}` },
      created_at: 1,
    };
    const answered = [
      asking,
      { id: 'user-1', type: 'text', position: 'right', content: { content: '8080' }, created_at: 2 },
    ] as unknown as IMessageText[];
    const first = render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={answered}>{children}</Wrapper>,
    });
    expect(screen.queryByTestId('ask-card')).toBeNull();
    first.unmount();

    const superseded = [
      asking,
      { id: 'text-b', type: 'text', position: 'left', content: { content: 'Found it myself.' }, created_at: 2 },
    ] as unknown as IMessageText[];
    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={superseded}>{children}</Wrapper>,
    });
    expect(screen.queryByTestId('ask-card')).toBeNull();
  });

  it('renders the empty slot when there are no messages', () => {
    render(<MessageList emptySlot={<div>empty state</div>} />, {
      wrapper: ({ children }) => <Wrapper messages={[]}>{children}</Wrapper>,
    });

    expect(screen.getByText('empty state')).toBeInTheDocument();
  });

  it('renders a skeleton while the initial message batch is loading', () => {
    render(<MessageList emptySlot={<div>empty state</div>} />, {
      wrapper: ({ children }) => (
        <Wrapper messages={[]} loading>
          {children}
        </Wrapper>
      ),
    });

    expect(screen.getByTestId('message-list-skeleton')).toBeInTheDocument();
    expect(screen.queryByText('empty state')).not.toBeInTheDocument();
  });

  it('renders complete ACP diffs through the specialized file-change message', () => {
    const message = createAcpToolCall({
      content: [
        { type: 'content', content: { type: 'text', text: 'updated both files' } },
        { type: 'diff', path: '/workspace/a.ts', old_text: 'old a', new_text: 'new a' },
        { type: 'diff', path: '/workspace/b.ts', old_text: 'old b', new_text: 'new b' },
      ],
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('acp-tool-call')).toHaveAttribute('data-diff-count', '2');
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  it('renders a newly created file when only new text is present', () => {
    const message = createAcpToolCall({
      content: [{ type: 'diff', path: '/workspace/new-file.ts', new_text: 'export const created = true;' }],
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('acp-tool-call')).toHaveAttribute('data-diff-count', '1');
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  it('keeps ACP calls without diffs in View Steps', () => {
    const message = createAcpToolCall({
      id: 'acp-read-1',
      content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent('acp-read-1');
    expect(screen.queryByTestId('acp-tool-call')).not.toBeInTheDocument();
  });

  it('keeps malformed ACP diffs in View Steps instead of showing misleading stats', () => {
    const message = createAcpToolCall({
      content: [
        { type: 'diff', path: '/workspace/valid.ts', old_text: 'old', new_text: 'new' },
        null,
        { type: 'diff', new_text: 'missing path' },
      ] as unknown as IMessageAcpToolCall['content']['update']['content'],
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent(message.id);
    expect(screen.queryByTestId('acp-tool-call')).not.toBeInTheDocument();
  });

  it('keeps an ACP message without an update in View Steps', () => {
    mockIsProcessing = true;
    const message = {
      ...createAcpToolCall({ id: 'acp-missing-update' }),
      content: { session_id: 'session-1' },
    } as unknown as IMessageAcpToolCall;

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent(message.id);
    expect(screen.queryByTestId('acp-tool-call')).not.toBeInTheDocument();
  });

  it('keeps truncated ACP diffs in View Steps instead of calculating stats from the preview', () => {
    const message = createAcpToolCall({
      truncated: true,
      content: [{ type: 'diff', path: '/workspace/file.ts', old_text: 'partial old', new_text: 'partial new' }],
    });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent(message.id);
    expect(screen.queryByTestId('acp-tool-call')).not.toBeInTheDocument();
  });

  it('switches a running tool from View Steps when its completed update adds a diff', () => {
    const runningMessage = createAcpToolCall({ status: 'in_progress' });
    const completedMessage = createAcpToolCall({
      content: [{ type: 'diff', path: '/workspace/file.ts', old_text: 'old', new_text: 'new' }],
    });
    render(
      <Wrapper messages={[runningMessage]}>
        <MessageList />
        <ReplaceMessagesButton messages={[completedMessage]} />
      </Wrapper>
    );

    expect(screen.getByTestId('tool-summary')).toHaveTextContent(runningMessage.id);

    fireEvent.click(screen.getByText('replace messages'));

    expect(screen.getByTestId('acp-tool-call')).toHaveAttribute('data-message-id', completedMessage.id);
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  it('preserves surrounding tool summaries when an ACP edit contains multiple diffs', () => {
    const readMessage = createAcpToolCall({ id: 'acp-read-1' });
    const editMessage = createAcpToolCall({
      id: 'acp-edit-1',
      content: [
        { type: 'diff', path: '/workspace/a.ts', old_text: 'old a', new_text: 'new a' },
        { type: 'diff', path: '/workspace/b.ts', old_text: 'old b', new_text: 'new b' },
      ],
    });
    const executeMessage = createAcpToolCall({ id: 'acp-execute-1' });

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[readMessage, editMessage, executeMessage]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('acp-tool-call')).toHaveAttribute('data-diff-count', '2');
    expect(screen.getAllByTestId('tool-summary')).toHaveLength(2);
    expect(screen.getAllByTestId('tool-summary').map((item) => item.textContent)).toEqual([
      'acp-read-1',
      'acp-execute-1',
    ]);
  });

  it('preserves the legacy single WriteFile summary path', () => {
    const message = createToolGroup([
      {
        call_id: 'write-1',
        description: 'Write file',
        name: 'WriteFile',
        render_output_as_markdown: false,
        result_display: {
          file_diff: 'diff --git a/file.ts b/file.ts\n-old\n+new',
          file_name: '/workspace/file.ts',
        },
        status: 'Success',
      },
    ]);

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('file-changes')).toHaveAttribute('data-file-count', '1');
    expect(parseDiffMock).toHaveBeenCalledWith('diff --git a/file.ts b/file.ts\n-old\n+new', '/workspace/file.ts');
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  it('aggregates legacy groups containing only structured WriteFile results', () => {
    const message = createToolGroup([
      {
        call_id: 'write-1',
        description: 'Write file',
        name: 'WriteFile',
        render_output_as_markdown: false,
        result_display: {
          file_diff: 'diff --git a/file.ts b/file.ts\n-old\n+new',
          file_name: '/workspace/file.ts',
        },
        status: 'Success',
      },
      {
        call_id: 'write-2',
        description: 'Write second file',
        name: 'WriteFile',
        render_output_as_markdown: false,
        result_display: {
          file_diff: 'diff --git a/second.ts b/second.ts\n-old\n+new',
          file_name: '/workspace/second.ts',
        },
        status: 'Success',
      },
    ]);

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('file-changes')).toHaveAttribute('data-file-count', '2');
    expect(parseDiffMock).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('tool-summary')).not.toBeInTheDocument();
  });

  it('keeps mixed legacy tool groups in View Steps without dropping non-file tools', () => {
    mockIsProcessing = true;
    const message = createToolGroup([
      {
        call_id: 'write-1',
        description: 'Write file',
        name: 'WriteFile',
        render_output_as_markdown: false,
        result_display: {
          file_diff: 'diff --git a/file.ts b/file.ts\n-old\n+new',
          file_name: '/workspace/file.ts',
        },
        status: 'Success',
      },
      {
        call_id: 'read-1',
        description: 'Read file',
        name: 'ReadFile',
        render_output_as_markdown: false,
        result_display: 'done',
        status: 'Success',
      },
    ]);

    render(<MessageList />, {
      wrapper: ({ children }) => <Wrapper messages={[message]}>{children}</Wrapper>,
    });

    expect(screen.getByTestId('tool-summary')).toHaveTextContent(message.id);
    expect(screen.queryByTestId('file-changes')).not.toBeInTheDocument();
    expect(screen.queryByTestId('tool-group')).not.toBeInTheDocument();
  });
});
