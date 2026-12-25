/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { BackendHttpError } from '@/common/adapter/httpBridge';
import AcpSendBox from '@/renderer/pages/conversation/platforms/acp/AcpSendBox';
import type { UseAcpMessageReturn } from '@/renderer/pages/conversation/platforms/acp/useAcpMessage';
import type { TeamSendBoxRuntime } from '@/renderer/pages/team/components/teamSendRuntime';

const {
  sendMessageInvokeMock,
  addOrUpdateMessageMock,
  resetStateMock,
  emitterEmitMock,
  setSendBoxHandlerMock,
  useAcpConfigOptionsMock,
  useTeamPermissionMock,
  isMobileMock,
  mobileActionSheetEntries,
  sendBoxPropsSpy,
  runtimeViewMock,
  useConversationCommandQueueSpy,
  enqueueMock,
  removeMock,
  prioritizeMock,
  commandQueuePanelPropsSpy,
  clearFilesMock,
  draftMutateMock,
  draftContentRef,
  messageWarningMock,
  stopInvokeMock,
  optimisticMock,
  recycleMock,
  backgroundMock,
  busySendMock,
  stopFollowUpMock,
  teamStopMock,
} = vi.hoisted(() => ({
  teamStopMock: vi.fn(async (_conversation: { id: string }): Promise<boolean> => true),
  optimisticMock: {
    show: vi.fn(() => 'local-send:1'),
    settle: vi.fn(),
    discard: vi.fn(),
  },
  sendMessageInvokeMock: vi.fn(),
  addOrUpdateMessageMock: vi.fn(),
  resetStateMock: vi.fn(),
  emitterEmitMock: vi.fn(),
  setSendBoxHandlerMock: vi.fn(),
  useAcpConfigOptionsMock: vi.fn(),
  useTeamPermissionMock: vi.fn(),
  sendBoxPropsSpy: vi.fn(),
  isMobileMock: { current: false },
  mobileActionSheetEntries: {
    current: [] as Array<{
      key: string;
      submenu?: {
        onSelect?: (value: string) => void;
      };
    }>,
  },
  runtimeViewMock: {
    hydrated: true,
    state: 'idle' as const,
    isProcessing: false,
    canSendMessage: true,
    activeTurnId: null as string | null,
    supportsMidturnDelivery: false,
    markSendStarted: vi.fn(),
    markSendAccepted: vi.fn(),
    markSendFailed: vi.fn(),
    markStopRequested: vi.fn(),
    markStopAcknowledged: vi.fn(),
    resetLocalGate: vi.fn(),
    view: { hydrated: true, hasBackendRuntime: true },
  },
  useConversationCommandQueueSpy: vi.fn(),
  enqueueMock: vi.fn(),
  removeMock: vi.fn(),
  prioritizeMock: vi.fn(),
  commandQueuePanelPropsSpy: vi.fn(),
  clearFilesMock: vi.fn(),
  draftMutateMock: vi.fn(),
  draftContentRef: { current: '' },
  messageWarningMock: vi.fn(),
  stopInvokeMock: vi.fn().mockResolvedValue(undefined),
  recycleMock: vi.fn().mockResolvedValue(true),
  backgroundMock: {
    steps: [] as unknown[],
    markStopped: vi.fn(),
    stopSurvivors: vi.fn(async (): Promise<boolean> => true),
  },
  busySendMock: {
    route: vi.fn(async (_text: string): Promise<'parallel' | 'queue' | 'now' | undefined> => undefined),
    workers: { steps: [] as unknown[], stop: vi.fn(async (): Promise<boolean> => true) },
  },
  stopFollowUpMock: vi.fn().mockResolvedValue(undefined),
}));

const handOff = vi.hoisted(() => ({
  pending: vi.fn(async (): Promise<string | undefined> => undefined),
  unanswered: vi.fn(async (_id: string): Promise<string | undefined> => undefined),
  getConversation: vi.fn(async (id: string) => ({ id, extra: {} })),
}));
vi.mock('@/renderer/components/agentThread/agentThread', () => ({
  pendingHandOffContext: handOff.pending,
  requestsWithoutReply: handOff.unanswered,
}));
vi.mock('@/renderer/pages/team/utils/stopTeamWork', () => ({ stopTeamWorkOf: teamStopMock }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: handOff.getConversation,
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    acpConversation: {
      sendMessage: {
        invoke: sendMessageInvokeMock,
      },
    },
    conversation: {
      stop: {
        invoke: stopInvokeMock,
      },
    },
  },
}));

vi.mock('@/renderer/components/chat/SendBox', () => ({
  default: ({
    onSend,
    onChange,
    rightTools,
    sendButtonPrefix,
    topRightOverlay,
    active,
    onFocused,
    disabled,
    sendDisabled,
    onAddToDraft,
    addToDraftDisabled,
    selectedSessions,
    onSelectedSessionsChange,
    crossSessionEnabled,
    isTeamConversation,
    onStop,
    loading,
  }: {
    onSend: (message: string) => Promise<void>;
    onChange?: (value: string) => void;
    rightTools?: React.ReactNode;
    sendButtonPrefix?: React.ReactNode;
    topRightOverlay?: React.ReactNode;
    active?: boolean;
    onFocused?: () => void;
    disabled?: boolean;
    sendDisabled?: boolean;
    onAddToDraft?: () => void;
    addToDraftDisabled?: boolean;
    selectedSessions?: Array<{ id: string }>;
    onSelectedSessionsChange?: (sessions: Array<{ id: string }>) => void;
    crossSessionEnabled?: boolean;
    isTeamConversation?: boolean;
    onStop?: () => Promise<void>;
    loading?: boolean;
  }) => {
    sendBoxPropsSpy({
      active,
      onFocused,
      disabled,
      sendDisabled,
      onAddToDraft,
      addToDraftDisabled,
      selectedSessions,
      crossSessionEnabled,
      isTeamConversation,
      loading,
    });
    return (
      <div>
        {rightTools}
        {sendButtonPrefix}
        {topRightOverlay}
        <button type='button' onClick={() => onChange?.('hello')}>
          change
        </button>
        <button type='button' onClick={() => void onStop?.()}>
          stop-reply
        </button>
        {/* Stands in for choosing a conversation in the `@@` picker. */}
        <button type='button' onClick={() => onSelectedSessionsChange?.([{ id: 'conv_target' }])}>
          pick-session
        </button>
        <button type='button' onClick={() => onAddToDraft?.()}>
          add-to-draft
        </button>
        <button
          type='button'
          onClick={() => {
            // Models the Enter-key submit path: in the real component Enter
            // reaches `onSend` regardless of the button's visual `sendDisabled`
            // state (only a mouse click on the real, disabled button is
            // blocked natively) — the parent decides whether to block+toast.
            void onSend('Hello').catch(() => {});
          }}
        >
          send
        </button>
      </div>
    );
  },
}));

vi.mock('@/renderer/components/agent/AgentModeSelector', () => ({ default: () => null }));
vi.mock('@/renderer/components/agent/AcpRuntimeRestartButton', () => ({ recycleRuntimeAfterStop: recycleMock }));
vi.mock('@/renderer/pages/conversation/platforms/acp/TaskStatusChip', () => ({
  default: () => null,
  stopTaskFollowUp: stopFollowUpMock,
}));
vi.mock('@/renderer/pages/conversation/platforms/acp/useBackgroundSteps', () => ({
  useBackgroundSteps: () => backgroundMock,
}));
vi.mock('@/renderer/pages/conversation/platforms/acp/useBusySend', () => ({
  useBusySend: () => busySendMock.route,
  useWorkerSteps: () => busySendMock.workers,
}));
vi.mock('@/renderer/components/chat/CommandQueuePanel', () => ({
  default: (props: { onSendNow: (item: unknown) => void }) => {
    commandQueuePanelPropsSpy(props);
    return null;
  },
}));
vi.mock('@/renderer/components/chat/MobileActionSheet', () => ({
  default: ({
    entries,
  }: {
    entries?: Array<{
      key: string;
      submenu?: {
        onSelect?: (value: string) => void;
      };
    }>;
  }) => {
    mobileActionSheetEntries.current = entries ?? [];
    return null;
  },
  useAttachEntry: () => ({ entries: [], hiddenFileInput: null }),
}));
vi.mock('@/renderer/components/chat/ThoughtDisplay', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/FileAttachButton', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/FilePreview', () => ({ default: () => null }));
vi.mock('@/renderer/components/media/HorizontalFileList', () => ({
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/renderer/hooks/agent/useAcpModelInfo', () => ({
  useAcpModelInfo: () => ({
    model_info: null,
    canSwitch: false,
    selectModel: vi.fn(),
  }),
}));
vi.mock('@/renderer/hooks/agent/useAcpConfigOptions', () => ({
  classifyConfigSetError: () => 'unknown',
  findConfigOption: () => undefined,
  getLatestConfigOptions: () => undefined,
  useAcpConfigOptions: useAcpConfigOptionsMock,
}));
vi.mock('@/renderer/hooks/chat/useSendBoxDraft', () => ({
  getSendBoxDraftHook: () => () => ({
    data: {
      atPath: [],
      uploadFile: [],
      content: draftContentRef.current,
    },
    mutate: draftMutateMock,
  }),
}));
vi.mock('@/renderer/hooks/chat/useSendBoxFiles', () => ({
  useSendBoxFiles: () => ({
    handleFilesAdded: vi.fn(),
    clearFiles: clearFilesMock,
  }),
  createSetUploadFile: () => vi.fn(),
}));
vi.mock('@/renderer/hooks/chat/useAutoTitle', () => ({
  useAutoTitle: () => ({
    checkAndUpdateTitle: vi.fn(),
  }),
}));
vi.mock('@/renderer/hooks/context/ConversationContext', () => ({
  useConversationContextSafe: () => null,
}));
vi.mock('@/renderer/hooks/context/LayoutContext', () => ({
  useLayoutContext: () => ({ isMobile: isMobileMock.current }),
}));
vi.mock('@/renderer/hooks/file/useOpenFileSelector', () => ({
  useOpenFileSelector: () => ({
    openFileSelector: vi.fn(),
    onSlashBuiltinCommand: vi.fn(),
  }),
}));
vi.mock('@/renderer/hooks/ui/useLatestRef', () => ({
  useLatestRef: <T,>(value: T) => ({ current: value }),
}));
vi.mock('@/renderer/pages/conversation/Messages/hooks', () => ({
  useAddOrUpdateMessage: () => addOrUpdateMessageMock,
  useOptimisticUserMessage: () => optimisticMock,
}));
vi.mock('@/renderer/pages/conversation/platforms/useConversationCommandQueue', () => ({
  useConversationCommandQueue: (args: unknown) => {
    useConversationCommandQueueSpy(args);
    return {
      items: [],
      isPaused: false,
      isInteractionLocked: false,
      hasPendingCommands: false,
      enqueue: enqueueMock,
      remove: removeMock,
      prioritize: prioritizeMock,
      clear: vi.fn(),
      reorder: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      lockInteraction: vi.fn(),
      unlockInteraction: vi.fn(),
      resetActiveExecution: vi.fn(),
    };
  },
}));
vi.mock('@/renderer/pages/conversation/runtime/useConversationRuntimeView', () => ({
  useConversationRuntimeView: () => runtimeViewMock,
}));
vi.mock('@/renderer/pages/conversation/Preview', () => ({
  usePreviewContext: () => ({
    setSendBoxHandler: setSendBoxHandlerMock,
  }),
}));
vi.mock('@/renderer/pages/team/hooks/TeamPermissionContext', () => ({
  useTeamPermission: useTeamPermissionMock,
}));
vi.mock('@/renderer/services/FileService', () => ({
  allSupportedExts: [],
}));
vi.mock('@/renderer/utils/emitter', () => ({
  emitter: {
    emit: emitterEmitMock,
  },
  useAddEventListener: vi.fn(),
}));
vi.mock('@/renderer/utils/file/fileSelection', () => ({
  mergeFileSelectionItems: vi.fn(),
}));
vi.mock('@/renderer/utils/file/messageFiles', () => ({
  collectChatFileRefs: () => [],
  splitChatFileRefs: () => ({ uploadFiles: [], atPath: [] }),
}));
vi.mock('@/renderer/pages/conversation/platforms/acp/useAcpInitialMessage', () => ({
  useAcpInitialMessage: vi.fn(),
}));
vi.mock('@arco-design/web-react', () => ({
  Message: {
    success: vi.fn(),
    error: vi.fn(),
    warning: messageWarningMock,
  },
  Tag: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Popover: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button type='button' onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}));

const makeMessageState = (): UseAcpMessageReturn => ({
  thought: { subject: '', description: '' },
  setThought: vi.fn(),
  running: true,
  hasHydratedRunningState: true,
  acpStatus: null,
  aiProcessing: false,
  setAiProcessing: vi.fn(),
  resetState: resetStateMock,
  tokenUsage: null,
  context_limit: 0,
  hasThinkingMessage: false,
  slashCommands: [],
  fetchSlashCommands: vi.fn(),
});

describe('AcpSendBox', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isMobileMock.current = false;
    mobileActionSheetEntries.current = [];
    runtimeViewMock.hydrated = true;
    backgroundMock.steps = [];
    backgroundMock.stopSurvivors.mockResolvedValue(true);
    busySendMock.route.mockResolvedValue(undefined);
    busySendMock.workers.steps = [];
    busySendMock.workers.stop.mockResolvedValue(true);
    runtimeViewMock.state = 'idle';
    runtimeViewMock.isProcessing = false;
    runtimeViewMock.canSendMessage = true;
    runtimeViewMock.activeTurnId = null;
    runtimeViewMock.supportsMidturnDelivery = false;
    draftContentRef.current = '';
    useTeamPermissionMock.mockReturnValue(null);
    useAcpConfigOptionsMock.mockReturnValue({
      setStatus: { state: 'idle' },
      mode: null,
      model: null,
      thoughtLevel: null,
      reload: vi.fn(),
      setConfigOption: vi.fn(),
    });
  });

  it('resets ACP loading state when sendMessage fails before any stream error arrives', async () => {
    sendMessageInvokeMock.mockRejectedValue(
      new BackendHttpError({
        method: 'POST',
        path: '/api/conversations/conv-1/messages',
        status: 400,
        body: {
          success: false,
          code: 'WORKSPACE_PATH_RUNTIME_UNAVAILABLE',
          error: 'Workspace path is unavailable during execution: /tmp/missing',
          details: { workspace_path: '/tmp/missing' },
        },
      })
    );

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='claude'
        workspacePath='/tmp/missing'
        messageState={makeMessageState()}
      />
    );

    await act(async () => {
      screen.getByRole('button', { name: 'send' }).click();
    });

    await waitFor(() => {
      expect(resetStateMock).toHaveBeenCalledTimes(1);
    });
  });

  it('shows a progress ring with a window size, a hollow ring without one, and nothing without usage', () => {
    const { container, rerender } = render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='gemini'
        workspacePath='/tmp/workspace'
        messageState={{ ...makeMessageState(), tokenUsage: { total_tokens: 500_000 }, context_limit: 1_000_000 }}
      />
    );
    expect(container.querySelector('.context-usage-indicator')).not.toBeNull();
    expect(container.querySelectorAll('.context-usage-indicator circle')).toHaveLength(2);

    // Usage without an agent-reported denominator renders a hollow ring
    // (track circle only) — the count is real, but a percentage against a
    // made-up window size would lie.
    rerender(
      <AcpSendBox
        conversation_id='conv-1'
        backend='gemini'
        workspacePath='/tmp/workspace'
        messageState={{ ...makeMessageState(), tokenUsage: { total_tokens: 500_000 }, context_limit: 0 }}
      />
    );
    expect(container.querySelector('.context-usage-indicator')).not.toBeNull();
    expect(container.querySelectorAll('.context-usage-indicator circle')).toHaveLength(1);

    rerender(
      <AcpSendBox
        conversation_id='conv-1'
        backend='gemini'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );
    expect(container.querySelector('.context-usage-indicator')).toBeNull();
  });

  it('suppresses internal error cards and loading reset for active-turn busy conflicts', async () => {
    sendMessageInvokeMock.mockRejectedValue(
      new BackendHttpError({
        method: 'POST',
        path: '/api/conversations/conv-1/messages',
        status: 409,
        body: {
          success: false,
          code: 'CONFLICT',
          error: 'conversation conv-1 is already running',
        },
      })
    );

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='codex'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    await act(async () => {
      screen.getByRole('button', { name: 'send' }).click();
    });

    await waitFor(() => {
      expect(sendMessageInvokeMock).toHaveBeenCalledTimes(1);
    });
    expect(addOrUpdateMessageMock).not.toHaveBeenCalled();
    expect(resetStateMock).not.toHaveBeenCalled();
  });

  it('uses container-responsive fluid width instead of a fixed max width', () => {
    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='codex'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    const wrapper = screen.getByRole('button', { name: 'send' }).closest('.chat-surface-fluid');
    expect(wrapper?.className).toContain('chat-surface-fluid');
    expect(wrapper?.className).not.toContain('w-[calc(100%-24px)]');
    expect(wrapper?.className).not.toContain('md:w-[calc(100%-clamp(80px,10vw,240px))]');
    expect(wrapper?.className).not.toContain('max-w-800px');
  });

  it('uses the same container-responsive width in team mode', () => {
    // The send box shares one width class with standalone mode; the container query
    // decides whether gutters appear, so a narrow team column still fills its width.
    useTeamPermissionMock.mockReturnValue({
      isTeamMode: true,
      isLeaderAgent: true,
      leaderConversationId: 'conv-1',
      allConversationIds: ['conv-1'],
      propagateMode: vi.fn(),
      warmupSession: vi.fn().mockResolvedValue(undefined),
    });

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='codex'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    const wrapper = screen.getByRole('button', { name: 'send' }).closest('.chat-surface-fluid');
    expect(wrapper?.className).toContain('chat-surface-fluid');
    expect(wrapper?.className).not.toContain('w-[calc(100%-24px)]');
    expect(wrapper?.className).not.toContain('md:w-[calc(100%-clamp(80px,10vw,240px))]');
  });

  it('does not warm up team session on mount or draft content changes', async () => {
    const warmupSession = vi.fn().mockResolvedValue(undefined);
    useTeamPermissionMock.mockReturnValue({
      isTeamMode: true,
      isLeaderAgent: true,
      leaderConversationId: 'conv-1',
      allConversationIds: ['conv-1'],
      propagateMode: vi.fn(),
      warmupSession,
    });

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='codex'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    expect(warmupSession).not.toHaveBeenCalled();

    await act(async () => {
      screen.getByRole('button', { name: 'change' }).click();
    });

    expect(warmupSession).not.toHaveBeenCalled();
  });

  it('does not warm up team session when config options prepare runtime runs', async () => {
    const warmupSession = vi.fn().mockResolvedValue(undefined);
    useTeamPermissionMock.mockReturnValue({
      isTeamMode: true,
      isLeaderAgent: true,
      leaderConversationId: 'conv-1',
      allConversationIds: ['conv-1'],
      propagateMode: vi.fn(),
      warmupSession,
    });

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='codex'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    const configOptionsArgs = useAcpConfigOptionsMock.mock.calls[0]?.[0] as
      | { prepareRuntime?: () => Promise<void> }
      | undefined;
    await configOptionsArgs?.prepareRuntime?.();

    expect(warmupSession).not.toHaveBeenCalled();
  });

  it('still warms up team session before sending a message', async () => {
    sendMessageInvokeMock.mockResolvedValue({ turn_id: 'turn-1', runtime: null, msg_id: 'msg-1' });
    const warmupSession = vi.fn().mockResolvedValue(undefined);
    useTeamPermissionMock.mockReturnValue({
      isTeamMode: true,
      isLeaderAgent: true,
      leaderConversationId: 'conv-1',
      allConversationIds: ['conv-1'],
      propagateMode: vi.fn(),
      warmupSession,
    });

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='codex'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    await act(async () => {
      screen.getByRole('button', { name: 'send' }).click();
    });

    await waitFor(() => {
      expect(warmupSession).toHaveBeenCalledTimes(1);
    });
  });

  describe('immediate user bubble', () => {
    it('shows the bubble before the send resolves, then hands it the server id', async () => {
      let accept: (value: unknown) => void = () => undefined;
      sendMessageInvokeMock.mockReturnValue(new Promise((resolve) => (accept = resolve)));
      render(<AcpSendBox conversation_id='conv-1' backend='claude' messageState={makeMessageState()} />);

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      expect(optimisticMock.show).toHaveBeenCalledWith({ conversation_id: 'conv-1', input: 'Hello', files: [] });
      expect(optimisticMock.settle).not.toHaveBeenCalled();
      await act(async () => {
        accept({ turn_id: 'turn-1', runtime: null, msg_id: 'msg-1' });
      });
      expect(optimisticMock.settle).toHaveBeenCalledWith('local-send:1', 'msg-1');
    });

    it('removes the bubble and keeps the error handling when the send fails', async () => {
      sendMessageInvokeMock.mockRejectedValue(new Error('boom'));
      render(<AcpSendBox conversation_id='conv-1' backend='claude' messageState={makeMessageState()} />);

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      await waitFor(() => expect(optimisticMock.discard).toHaveBeenCalledWith('local-send:1'));
      expect(runtimeViewMock.markSendFailed).toHaveBeenCalledWith({ kind: 'ordinary', reason: 'boom' });
      expect(optimisticMock.settle).not.toHaveBeenCalled();
    });

    it('sends the handed-over conversation again, hidden, when the new agent has not answered with it yet', async () => {
      handOff.pending.mockResolvedValueOnce('Earlier: User: import the open items');
      sendMessageInvokeMock.mockResolvedValue({ turn_id: 'turn-1', runtime: null, msg_id: 'msg-1' });
      render(<AcpSendBox conversation_id='conv-1' backend='claude' messageState={makeMessageState()} />);

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledTimes(1));
      const sent = sendMessageInvokeMock.mock.calls[0][0].input as string;
      expect(sent.startsWith('Hello\n\n<!--workbarn-project-memory:v1-->')).toBe(true);
      expect(sent).toContain('Earlier: User: import the open items');
      // The chat bubble shows only what the user typed.
      expect(optimisticMock.show).toHaveBeenCalledWith({ conversation_id: 'conv-1', input: 'Hello', files: [] });
      expect(handOff.getConversation).toHaveBeenCalledWith('conv-1');
      // The handed-over block already lists the requests that got no reply.
      expect(handOff.unanswered).not.toHaveBeenCalled();
    });

    it('sends a request whose reply was stopped again, hidden, with the next message to the same agent', async () => {
      handOff.unanswered.mockResolvedValueOnce('No reply: User: import the open items');
      sendMessageInvokeMock.mockResolvedValue({ turn_id: 'turn-1', runtime: null, msg_id: 'msg-1' });
      render(<AcpSendBox conversation_id='conv-1' backend='claude' messageState={makeMessageState()} />);

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledTimes(1));
      const sent = sendMessageInvokeMock.mock.calls[0][0].input as string;
      expect(sent.startsWith('Hello\n\n<!--workbarn-project-memory:v1-->')).toBe(true);
      expect(sent).toContain('No reply: User: import the open items');
      expect(handOff.unanswered).toHaveBeenCalledWith('conv-1');
      expect(optimisticMock.show).toHaveBeenCalledWith({ conversation_id: 'conv-1', input: 'Hello', files: [] });
    });

    it('does not send the request being answered again with a message delivered mid-turn', async () => {
      runtimeViewMock.supportsMidturnDelivery = true;
      runtimeViewMock.isProcessing = true;
      handOff.unanswered.mockResolvedValue('No reply: User: import the open items');
      sendMessageInvokeMock.mockResolvedValue({ turn_id: 'turn-1', runtime: null, msg_id: 'msg-1' });
      render(<AcpSendBox conversation_id='conv-1' backend='claude' messageState={makeMessageState()} />);

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledTimes(1));
      expect(sendMessageInvokeMock.mock.calls[0][0].input).toBe('Hello');
      expect(handOff.unanswered).not.toHaveBeenCalled();
      handOff.unanswered.mockReset();
    });

    it('sends the message as typed when the lookup fails', async () => {
      handOff.getConversation.mockRejectedValueOnce(new Error('offline'));
      sendMessageInvokeMock.mockResolvedValue({ turn_id: 'turn-1', runtime: null, msg_id: 'msg-1' });
      render(<AcpSendBox conversation_id='conv-1' backend='claude' messageState={makeMessageState()} />);

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalledTimes(1));
      expect(sendMessageInvokeMock.mock.calls[0][0].input).toBe('Hello');
    });

    it('leaves team sends to the team flow', async () => {
      const teamSendMessage = vi.fn().mockResolvedValue(undefined);
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          messageState={makeMessageState()}
          teamSendMessage={teamSendMessage}
        />
      );

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      await waitFor(() => expect(teamSendMessage).toHaveBeenCalledTimes(1));
      expect(optimisticMock.show).not.toHaveBeenCalled();
    });
  });

  it('keeps ACP config options enabled on desktop without rendering a standalone thought selector', () => {
    useAcpConfigOptionsMock.mockReturnValue({
      setStatus: { state: 'idle' },
      mode: null,
      model: null,
      thoughtLevel: {
        id: 'reasoning_effort',
        category: 'thought_level',
        currentValue: 'high',
        options: [{ value: 'high', label: 'High' }],
      },
      reload: vi.fn(),
      setConfigOption: vi.fn(),
    });

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='codex'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    expect(useAcpConfigOptionsMock).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
    expect(screen.queryByTestId('mock-thought-selector')).not.toBeInTheDocument();
  });

  it('applies runtime thought level from the mobile action sheet without persisting a global preference', async () => {
    isMobileMock.current = true;
    const setConfigOption = vi.fn().mockResolvedValue([]);
    useAcpConfigOptionsMock.mockReturnValue({
      mode: null,
      model: null,
      thoughtLevel: {
        id: 'reasoning_effort',
        category: 'thought_level',
        currentValue: 'medium',
        options: [
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
        ],
      },
      setStatus: { state: 'idle' },
      setConfigOption,
      reload: vi.fn(),
      isLoading: false,
      configOptions: [],
    });

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='codex'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    await act(async () => {
      mobileActionSheetEntries.current.find((entry) => entry.key === 'thought-level')?.submenu?.onSelect?.('high');
    });

    // This branch dropped global-preference persistence: only the runtime
    // config option is set; nothing is saved to a global agent preference.
    await waitFor(() => {
      expect(setConfigOption).toHaveBeenCalledWith('reasoning_effort', 'high');
    });
  });

  it('does not apply runtime thought level when observed confirmation fails', async () => {
    isMobileMock.current = true;
    const setConfigOption = vi.fn().mockRejectedValue(new Error('command_ack'));
    useAcpConfigOptionsMock.mockReturnValue({
      mode: null,
      model: null,
      thoughtLevel: {
        id: 'reasoning_effort',
        category: 'thought_level',
        currentValue: 'medium',
        options: [{ value: 'high', label: 'High' }],
      },
      setStatus: { state: 'idle' },
      setConfigOption,
      reload: vi.fn(),
      isLoading: false,
      configOptions: [],
    });

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='codex'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    await act(async () => {
      mobileActionSheetEntries.current.find((entry) => entry.key === 'thought-level')?.submenu?.onSelect?.('high');
    });

    await waitFor(() => {
      expect(setConfigOption).toHaveBeenCalledWith('reasoning_effort', 'high');
    });
  });

  it('passes teamRuntime.isActive and onFocus down to SendBox as active/onFocused', () => {
    const onFocus = vi.fn();
    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='claude'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
        teamRuntime={{ loading: false, startedAtMs: null, isActive: true, onFocus } as unknown as TeamSendBoxRuntime}
      />
    );
    const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { active?: boolean; onFocused?: () => void };
    expect(props.active).toBe(true);
    props.onFocused?.();
    expect(onFocus).toHaveBeenCalledTimes(1);
  });

  it('keeps the client command queue enabled for backends that can deliver mid-turn (queued items still auto-send)', () => {
    runtimeViewMock.supportsMidturnDelivery = true;

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='claude'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    expect(useConversationCommandQueueSpy).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
  });

  it('keeps the client command queue enabled for backends that cannot deliver mid-turn', () => {
    runtimeViewMock.supportsMidturnDelivery = false;

    render(
      <AcpSendBox
        conversation_id='conv-1'
        backend='antigravity'
        workspacePath='/tmp/workspace'
        messageState={makeMessageState()}
      />
    );

    expect(useConversationCommandQueueSpy).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
  });

  describe('mid-turn interjection controls', () => {
    it('shows the add-to-draft-box entry for a supporting agent with a non-empty draft, and clicking it enqueues without executing', async () => {
      runtimeViewMock.supportsMidturnDelivery = true;
      runtimeViewMock.isProcessing = true;
      runtimeViewMock.canSendMessage = true;
      draftContentRef.current = 'hello world';

      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { onAddToDraft?: () => void };
      expect(props.onAddToDraft).toBeDefined();
      await act(async () => {
        props.onAddToDraft?.();
      });

      expect(enqueueMock).toHaveBeenCalledWith({ input: 'hello world', files: [] });
      expect(sendMessageInvokeMock).not.toHaveBeenCalled();
      expect(clearFilesMock).toHaveBeenCalled();
      // setContent('') clears the draft the same way a send would.
      const updater = draftMutateMock.mock.calls.at(-1)?.[0] as (prev: { content: string }) => { content: string };
      expect(updater({ content: 'hello world' })).toEqual(expect.objectContaining({ content: '' }));
    });

    it('shows the add-to-draft-box option for a supporting agent that is idle, as long as the draft is non-empty', async () => {
      // Visibility is keyed only to the draft, not to the agent's busy state —
      // clicking while idle is semantically fine (the queue's own mode governs).
      runtimeViewMock.supportsMidturnDelivery = true;
      runtimeViewMock.isProcessing = false;
      draftContentRef.current = 'hello world';

      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { onAddToDraft?: () => void };
      expect(props.onAddToDraft).toBeDefined();
    });

    it('disables the Draft box action for a supporting agent with an empty draft, even while replying', () => {
      runtimeViewMock.supportsMidturnDelivery = true;
      runtimeViewMock.isProcessing = true;
      draftContentRef.current = '';

      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as {
        onAddToDraft?: () => void;
        addToDraftDisabled?: boolean;
      };
      expect(props.onAddToDraft).toBeDefined();
      expect(props.addToDraftDisabled).toBe(true);
    });

    it('blocks the message with a toast for a non-supporting agent while replying when it cannot be judged, without implicitly enqueuing', async () => {
      runtimeViewMock.supportsMidturnDelivery = false;
      runtimeViewMock.isProcessing = true;
      runtimeViewMock.canSendMessage = true;
      draftContentRef.current = 'hello world';

      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='antigravity'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      // The send button stays usable: a message sent now is judged (parallel agent, queue, or handed over).
      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { sendDisabled?: boolean };
      expect(props.sendDisabled).toBe(false);

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      expect(busySendMock.route).toHaveBeenCalledWith('Hello');
      expect(sendMessageInvokeMock).not.toHaveBeenCalled();
      expect(enqueueMock).not.toHaveBeenCalled();
      expect(clearFilesMock).not.toHaveBeenCalled();
      expect(messageWarningMock).toHaveBeenCalledWith(
        'This agent is still working, so the message can’t be sent directly. Save it to Draft box and send it later.'
      );
    });

    it('queues a message that has to wait for the current task, sent by itself when the agent is free', async () => {
      runtimeViewMock.isProcessing = true;
      busySendMock.route.mockResolvedValue('queue');
      enqueueMock.mockReturnValue({ id: 'q1' });
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });
      expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ input: 'Hello' }), { autoSend: true });
      expect(sendMessageInvokeMock).not.toHaveBeenCalled();
      expect(messageWarningMock).not.toHaveBeenCalled();
    });

    it('sends nothing to the busy agent when a parallel agent took the message', async () => {
      runtimeViewMock.isProcessing = true;
      runtimeViewMock.supportsMidturnDelivery = true;
      busySendMock.route.mockResolvedValue('parallel');
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });
      expect(sendMessageInvokeMock).not.toHaveBeenCalled();
      expect(enqueueMock).not.toHaveBeenCalled();
      expect(clearFilesMock).toHaveBeenCalled();
    });

    it('hands a message about the running task to the busy agent mid-turn', async () => {
      runtimeViewMock.isProcessing = true;
      runtimeViewMock.supportsMidturnDelivery = true;
      busySendMock.route.mockResolvedValue('now');
      sendMessageInvokeMock.mockResolvedValue({ turn_id: 'turn-1', runtime: null, msg_id: 'msg-1' });
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });
      await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalled());
      expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('does not judge a message sent while the agent is idle', async () => {
      sendMessageInvokeMock.mockResolvedValue({ turn_id: 'turn-1', runtime: null, msg_id: 'msg-1' });
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });
      expect(busySendMock.route).not.toHaveBeenCalled();
      await waitFor(() => expect(sendMessageInvokeMock).toHaveBeenCalled());
    });

    it('sends normally for a non-supporting agent while idle', async () => {
      runtimeViewMock.supportsMidturnDelivery = false;
      runtimeViewMock.isProcessing = false;
      runtimeViewMock.canSendMessage = true;
      sendMessageInvokeMock.mockResolvedValue({ turn_id: 'turn-1', runtime: null, msg_id: 'msg-1' });

      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='antigravity'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { sendDisabled?: boolean };
      expect(props.sendDisabled).toBe(false);

      await act(async () => {
        screen.getByRole('button', { name: 'send' }).click();
      });

      await waitFor(() => {
        expect(sendMessageInvokeMock).toHaveBeenCalledTimes(1);
      });
      expect(enqueueMock).not.toHaveBeenCalled();
      expect(messageWarningMock).not.toHaveBeenCalled();
    });
  });

  describe('queued command send-now', () => {
    const queuedItem = { id: 'q1', input: 'queued draft', files: [], created_at: 1 };

    const getOnSendNow = () => {
      const props = commandQueuePanelPropsSpy.mock.calls.at(-1)?.[0] as {
        onSendNow: (item: typeof queuedItem) => void;
      };
      return props.onSendNow;
    };

    it('delivers mid-turn for a supporting agent instead of stopping the turn', async () => {
      runtimeViewMock.supportsMidturnDelivery = true;
      sendMessageInvokeMock.mockResolvedValue({ turn_id: 'turn-1', runtime: null, msg_id: 'msg-1' });

      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      await act(async () => {
        await getOnSendNow()(queuedItem);
      });

      expect(removeMock).toHaveBeenCalledWith('q1');
      expect(stopInvokeMock).not.toHaveBeenCalled();
      expect(sendMessageInvokeMock).toHaveBeenCalledWith(expect.objectContaining({ input: 'queued draft', files: [] }));
      expect(prioritizeMock).not.toHaveBeenCalled();
      expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('the stop button cancels the reply and then recycles the agent so sub-agents end too', async () => {
      runtimeViewMock.activeTurnId = 'turn-3';
      stopInvokeMock.mockResolvedValueOnce({ runtime: {} });
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      await act(async () => {
        fireEvent.click(screen.getByText('stop-reply'));
      });
      await waitFor(() => expect(recycleMock).toHaveBeenCalledWith('conv-1', runtimeViewMock));
      expect(stopInvokeMock).toHaveBeenCalledWith({ conversation_id: 'conv-1', turn_id: 'turn-3' });
      expect(stopFollowUpMock).toHaveBeenCalledWith('conv-1'); // no automatic "continue" after the user's stop
      expect(messageWarningMock).not.toHaveBeenCalled();
    });

    it('warns when the agent could not be recycled after a stop', async () => {
      runtimeViewMock.activeTurnId = 'turn-4';
      stopInvokeMock.mockResolvedValueOnce({ runtime: {} });
      recycleMock.mockResolvedValueOnce(false);
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      await act(async () => {
        fireEvent.click(screen.getByText('stop-reply'));
      });
      await waitFor(() => expect(messageWarningMock).toHaveBeenCalledWith('conversation.stopBackgroundFailed'));
    });

    const stopNow = async () => {
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      await act(async () => {
        fireEvent.click(screen.getByText('stop-reply'));
      });
    };

    it('ends the agent process also when the cancel itself failed', async () => {
      runtimeViewMock.activeTurnId = 'turn-5';
      stopInvokeMock.mockRejectedValueOnce(new Error('409'));
      await stopNow();
      await waitFor(() => expect(recycleMock).toHaveBeenCalledWith('conv-1', runtimeViewMock));
      expect(backgroundMock.markStopped).toHaveBeenCalled();
    });

    it('still ends the parallel agents and the agent process when an old command cannot be stopped', async () => {
      runtimeViewMock.activeTurnId = 'turn-6';
      stopInvokeMock.mockResolvedValueOnce({ runtime: {} });
      backgroundMock.stopSurvivors.mockResolvedValue(false);
      await stopNow();
      await waitFor(() => expect(messageWarningMock).toHaveBeenCalledWith('conversation.stopBackgroundFailed'));
      expect(busySendMock.workers.stop).toHaveBeenCalled();
      expect(recycleMock).toHaveBeenCalled();
    });

    it('ends a reply the agent started by itself, which has no turn id', async () => {
      runtimeViewMock.activeTurnId = null;
      runtimeViewMock.isProcessing = true;
      await stopNow();
      await waitFor(() => expect(recycleMock).toHaveBeenCalledWith('conv-1', runtimeViewMock));
    });

    it('stops a team member opened on its own page through its team', async () => {
      runtimeViewMock.activeTurnId = 'turn-7';
      const member = { id: 'conv-1', extra: { teamId: 'team-1' }, runtime: { state: 'idle' } };
      handOff.getConversation.mockResolvedValueOnce(member as never).mockResolvedValueOnce(member as never);
      await stopNow();
      await waitFor(() => expect(teamStopMock).toHaveBeenCalledWith(member));
      expect(runtimeViewMock.markStopAcknowledged).toHaveBeenCalledWith('turn-7', member.runtime);
      // Cancelling only its turn would let the team start its next queued work at once.
      expect(stopInvokeMock).not.toHaveBeenCalled();
      expect(recycleMock).not.toHaveBeenCalled();
      expect(messageWarningMock).not.toHaveBeenCalled();
    });

    it('in a team the stop button ends everything, and stays while another member still works', async () => {
      const onStop = vi.fn(async () => {});
      const onStopEverything = vi.fn(async () => {});
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          messageState={makeMessageState()}
          teamRuntime={{
            runtimeGate: { hydrated: true, canSendMessage: true, isProcessing: false },
            loading: false,
            stoppable: true,
            queuedCount: 0,
            startedAtMs: null,
            onStop,
            onStopEverything,
          }}
        />
      );
      expect(sendBoxPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ loading: true }));
      await act(async () => {
        fireEvent.click(screen.getByText('stop-reply'));
      });
      expect(onStopEverything).toHaveBeenCalledOnce();
      expect(onStop).not.toHaveBeenCalled();
    });

    it('is not shown as finished while a sub-agent still runs after the reply', () => {
      runtimeViewMock.activeTurnId = null;
      backgroundMock.steps = [
        { key: 'a', kind: 'command', title: 'Run the tests', text: 'pytest -q', startedAt: 1, detached: true },
        { key: 'b', kind: 'subagent', title: 'Check prices', latest: 'WebSearch', startedAt: 1, detached: false },
      ];
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      expect(screen.getByTestId('background-running')).toHaveTextContent('conversation.backgroundRunning');
      expect(sendBoxPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ loading: true }));
      // What runs is named right above the send box, and a click shows the command itself.
      const lines = screen.getAllByTestId('background-step-header');
      expect(lines.map((line) => line.title)).toEqual([
        'conversation.backgroundActivity.command · Run the tests',
        'conversation.subagent.label · Check prices · WebSearch',
      ]);
      fireEvent.click(lines[0]);
      expect(screen.getByTestId('background-step-body')).toHaveTextContent('pytest -q');
    });

    it('keeps the stop button while a parallel agent or a command from before a restart runs, and stops them', async () => {
      runtimeViewMock.activeTurnId = null;
      runtimeViewMock.view = { hydrated: true, hasBackendRuntime: false };
      backgroundMock.steps = [
        {
          key: 's',
          kind: 'command',
          title: 'Build',
          text: 'bun run build',
          startedAt: 1,
          detached: true,
          survivorPath: 'D:/t/b1.output',
        },
      ];
      busySendMock.workers.steps = [
        {
          key: 'auto-worker:w',
          kind: 'subagent',
          title: 'Poem',
          agentType: 'codex',
          startedAt: 1,
          detached: true,
          worker: 'queued',
        },
      ];
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      expect(sendBoxPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ loading: true }));
      expect(screen.getAllByTestId('background-step-header').map((line) => line.title)).toEqual([
        'conversation.backgroundActivity.survivor · Build',
        'conversation.backgroundActivity.parallelAgent · Poem · conversation.backgroundActivity.waitingTurn',
      ]);
      await act(async () => {
        fireEvent.click(screen.getByText('stop-reply'));
      });
      await waitFor(() => expect(backgroundMock.markStopped).toHaveBeenCalled());
      expect(backgroundMock.stopSurvivors).toHaveBeenCalled();
      expect(busySendMock.workers.stop).toHaveBeenCalled();
      // Nothing of it runs in an agent: no agent restart is needed (none may exist after the restart).
      expect(recycleMock).not.toHaveBeenCalled();
      runtimeViewMock.view = { hydrated: true, hasBackendRuntime: true };
    });

    it('warns when a command from before a restart could not be stopped', async () => {
      runtimeViewMock.activeTurnId = null;
      backgroundMock.stopSurvivors.mockResolvedValue(false);
      backgroundMock.steps = [
        { key: 's', kind: 'command', title: 'Build', startedAt: 1, detached: true, survivorPath: 'D:/t/b1.output' },
      ];
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      await act(async () => {
        fireEvent.click(screen.getByText('stop-reply'));
      });
      await waitFor(() => expect(messageWarningMock).toHaveBeenCalledWith('conversation.stopBackgroundFailed'));
      expect(backgroundMock.markStopped).not.toHaveBeenCalled();
    });

    it('shows finished once no sub-agent runs any more', () => {
      runtimeViewMock.activeTurnId = null;
      backgroundMock.steps = [];
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      expect(screen.queryByTestId('background-running')).toBeNull();
      expect(screen.queryByTestId('background-steps')).toBeNull();
      expect(sendBoxPropsSpy).toHaveBeenLastCalledWith(expect.objectContaining({ loading: false }));
    });

    it('the stop button ends background sub-agents even when the reply already ended', async () => {
      runtimeViewMock.activeTurnId = null;
      backgroundMock.steps = [{ key: 'a', kind: 'subagent', title: 'A', startedAt: 1, detached: true }];
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      await act(async () => {
        fireEvent.click(screen.getByText('stop-reply'));
      });
      await waitFor(() => expect(recycleMock).toHaveBeenCalledWith('conv-1', runtimeViewMock));
      expect(backgroundMock.markStopped).toHaveBeenCalled();
      expect(stopInvokeMock).not.toHaveBeenCalled();
    });

    it('keeps the stop-then-prioritize path for a non-supporting agent', async () => {
      runtimeViewMock.supportsMidturnDelivery = false;
      runtimeViewMock.activeTurnId = 'turn-9';

      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='antigravity'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      await act(async () => {
        await getOnSendNow()(queuedItem);
      });

      expect(stopInvokeMock).toHaveBeenCalledWith({ conversation_id: 'conv-1', turn_id: 'turn-9' });
      expect(recycleMock).not.toHaveBeenCalled(); // send-now only cancels; the agent keeps running for the next item
      expect(stopFollowUpMock).not.toHaveBeenCalled();
      expect(prioritizeMock).toHaveBeenCalledWith('q1');
      expect(removeMock).not.toHaveBeenCalled();
      expect(sendMessageInvokeMock).not.toHaveBeenCalled();
    });

    it('re-enqueues at the front when a supporting agent fails to deliver mid-turn', async () => {
      runtimeViewMock.supportsMidturnDelivery = true;
      sendMessageInvokeMock.mockRejectedValue(new Error('boom'));
      enqueueMock.mockReturnValue({ id: 'restored-1', input: 'queued draft', files: [], created_at: 123 });

      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      await act(async () => {
        await getOnSendNow()(queuedItem);
      });

      expect(removeMock).toHaveBeenCalledWith('q1');
      expect(enqueueMock).toHaveBeenCalledWith({ input: 'queued draft', files: [], sessions: undefined });
      expect(prioritizeMock).toHaveBeenCalledWith('restored-1');
    });

    it.each([true, false])(
      'keeps the item and stops nobody while a group chat round runs (mid-turn delivery: %s)',
      async (supportsMidturnDelivery) => {
        runtimeViewMock.supportsMidturnDelivery = supportsMidturnDelivery;
        runtimeViewMock.activeTurnId = 'turn-9';
        const onStop = vi.fn();

        render(
          <AcpSendBox
            conversation_id='conv-1'
            backend='claude'
            workspacePath='/tmp/workspace'
            messageState={makeMessageState()}
            teamSendMessage={vi.fn()}
            teamRuntime={
              {
                loading: false,
                startedAtMs: null,
                queuedCount: 0,
                runtimeGate: { hydrated: true, canSendMessage: true, isProcessing: true },
                onStop,
                sendBlockedHint: 'round busy',
              } as unknown as TeamSendBoxRuntime
            }
          />
        );

        await act(async () => {
          await getOnSendNow()(queuedItem);
        });

        expect(messageWarningMock).toHaveBeenCalledWith('round busy');
        expect(onStop).not.toHaveBeenCalled();
        expect(stopInvokeMock).not.toHaveBeenCalled();
        expect(removeMock).not.toHaveBeenCalled();
        expect(prioritizeMock).not.toHaveBeenCalled();
        expect(sendMessageInvokeMock).not.toHaveBeenCalled();
      }
    );

    it('keeps the `@@` references when a failed mid-turn send is re-enqueued', async () => {
      // The restore path re-creates the queue item from scratch, so dropping
      // `sessions` here would silently strip the references the user picked.
      runtimeViewMock.supportsMidturnDelivery = true;
      sendMessageInvokeMock.mockRejectedValue(new Error('boom'));
      enqueueMock.mockReturnValue({ id: 'restored-1', input: 'queued draft', files: [], created_at: 123 });

      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      await act(async () => {
        await getOnSendNow()({ ...queuedItem, sessions: [{ id: 'conv_target' }] });
      });

      expect(enqueueMock).toHaveBeenCalledWith({
        input: 'queued draft',
        files: [],
        sessions: [{ id: 'conv_target' }],
      });
    });
  });

  describe('`@@` session references', () => {
    it('forwards them to sendMessage on a direct send and clears them afterwards', async () => {
      sendMessageInvokeMock.mockResolvedValue({ msg_id: 'm1', turn_id: 't1', runtime: {} });
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      await act(async () => {
        screen.getByText('pick-session').click();
      });
      await act(async () => {
        screen.getByText('send').click();
      });

      expect(sendMessageInvokeMock).toHaveBeenCalledWith(
        expect.objectContaining({ sessions: [{ id: 'conv_target' }] })
      );

      // Released with the draft: a leftover reference would silently attach
      // itself to the user's next, unrelated message.
      sendMessageInvokeMock.mockClear();
      await act(async () => {
        screen.getByText('send').click();
      });
      expect(sendMessageInvokeMock).toHaveBeenCalledWith(expect.objectContaining({ sessions: undefined }));
    });

    it('carries them into the draft box and clears them from the send box', async () => {
      // The draft box is the path most likely to lose them: enqueue rebuilds the
      // item, and a message that reaches the agent without its session block
      // fails silently on both sides.
      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );

      await act(async () => {
        screen.getByText('pick-session').click();
      });
      await act(async () => {
        screen.getByText('add-to-draft').click();
      });

      expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ sessions: [{ id: 'conv_target' }] }));

      const props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as { selectedSessions?: Array<{ id: string }> };
      expect(props.selectedSessions).toEqual([]);
    });

    it('offers the picker in an ordinary conversation but not in a team one', () => {
      const { unmount } = render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
        />
      );
      let props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as {
        crossSessionEnabled?: boolean;
        isTeamConversation?: boolean;
      };
      expect(props.crossSessionEnabled).toBe(true);
      expect(props.isTeamConversation).toBe(false);
      unmount();

      render(
        <AcpSendBox
          conversation_id='conv-1'
          backend='claude'
          workspacePath='/tmp/workspace'
          messageState={makeMessageState()}
          teamRuntime={{ loading: false, startedAtMs: null } as unknown as TeamSendBoxRuntime}
        />
      );
      props = sendBoxPropsSpy.mock.calls.at(-1)?.[0] as {
        crossSessionEnabled?: boolean;
        isTeamConversation?: boolean;
      };
      expect(props.isTeamConversation).toBe(true);
    });
  });
});
