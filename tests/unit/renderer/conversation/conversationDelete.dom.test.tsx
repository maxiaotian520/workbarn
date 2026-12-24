import type { TChatConversation } from '@/common/config/storage';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  remove: vi.fn(),
  removeTeam: vi.fn(),
  emit: vi.fn(),
  navigate: vi.fn(),
  routeId: undefined as string | undefined,
  message: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  /** The last confirmation asked for; the test answers it. */
  confirm: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string; count?: number }) => {
      const detail = options?.name ?? options?.count;
      return detail === undefined ? key : `${key}:${detail}`;
    },
  }),
}));
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual<typeof import('react-router-dom')>('react-router-dom')),
  useNavigate: () => mocks.navigate,
  useParams: () => ({ id: mocks.routeId }),
}));
vi.mock('@arco-design/web-react', async (original) => ({
  ...(await original<typeof import('@arco-design/web-react')>()),
  Message: mocks.message,
  Modal: { confirm: mocks.confirm },
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: { remove: { invoke: mocks.remove }, update: { invoke: vi.fn() } },
    team: { remove: { invoke: mocks.removeTeam } },
  },
}));
vi.mock('@/renderer/utils/emitter', () => ({ emitter: { emit: mocks.emit } }));
vi.mock('@/renderer/hooks/chat/useSendBoxDraft', () => ({ requestConversationSendBoxPrefill: vi.fn() }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({ refreshConversationCache: vi.fn() }));
vi.mock('@/renderer/utils/ui/focus', () => ({ blockMobileInputFocus: vi.fn(), blurActiveElement: vi.fn() }));
vi.mock('@/renderer/hooks/agent/usePresetAssistantInfo', () => ({ usePresetAssistantInfo: () => ({ info: null }) }));
vi.mock('@/renderer/hooks/context/LayoutContext', () => ({ useLayoutContext: () => ({ isMobile: false }) }));
vi.mock('@/renderer/pages/conversation/utils/conversationAssistantIdentity', () => ({
  resolveConversationLeadingMark: () => ({ kind: 'default' }),
}));
vi.mock('@/renderer/pages/cron', () => ({ CronJobIndicator: () => null }));
vi.mock('@/renderer/utils/model/agentLogo', () => ({ useAgentLogos: () => ({}) }));
vi.mock('@/renderer/utils/ui/siderTooltip', () => ({
  cleanupSiderTooltips: vi.fn(),
  getSiderTooltipProps: () => ({ disabled: true }),
}));

import { deleteConversationThread } from '@/renderer/pages/conversation/GroupedHistory/utils/deleteConversation';
import { useConversationActions } from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationActions';
import ConversationRow from '@/renderer/pages/conversation/GroupedHistory/ConversationRow';
import type { ConversationRowProps } from '@/renderer/pages/conversation/GroupedHistory/types';

type ConfirmConfig = { title: string; content: string; okText: string; onOk: () => Promise<void> };
const asked = (): ConfirmConfig => mocks.confirm.mock.calls.at(-1)?.[0] as ConfirmConfig;

/** A conversation continued by another agent: one row, three backend conversations. */
const threaded = {
  id: 'root',
  name: 'Login bug',
  type: 'acp',
  created_at: 1,
  modified_at: 1,
  extra: { backend: 'claude', workbarn_thread_parts: ['part-2', 'part-3'] },
  model: {},
} as unknown as TChatConversation;

/** A conversation that gained members: its group chat is a team linked from it. */
const withTeam = {
  ...threaded,
  id: 'grouped',
  name: 'Group',
  extra: { workbarn_team_id: 'team-1' },
} as unknown as TChatConversation;
const plain = { ...threaded, id: 'plain', name: 'Plain', extra: {} } as unknown as TChatConversation;

beforeEach(() => {
  mocks.remove.mockResolvedValue(true);
  mocks.removeTeam.mockResolvedValue(undefined);
  mocks.routeId = undefined;
});
afterEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

describe('deleteConversationThread', () => {
  it('deletes every part of the conversation, the root last', async () => {
    const deleted = await deleteConversationThread(threaded);

    expect(mocks.remove.mock.calls.map(([payload]) => payload.id)).toEqual(['part-2', 'part-3', 'root']);
    expect(deleted.toSorted()).toEqual(['part-2', 'part-3', 'root']);
    expect(mocks.emit).toHaveBeenCalledWith('conversation.deleted', 'root');
    expect(mocks.emit).toHaveBeenCalledWith('chat.history.refresh');
  });

  it('still deletes the conversation when a later part is already gone', async () => {
    mocks.remove.mockImplementation(async ({ id }: { id: string }) => {
      if (id === 'part-2') throw new Error('Not found');
      return true;
    });
    expect(await deleteConversationThread(threaded)).toEqual(['part-3', 'root']);
  });

  it('fails, and keeps the row, when the conversation itself cannot be deleted', async () => {
    mocks.remove.mockImplementation(async ({ id }: { id: string }) => id !== 'root');
    await expect(deleteConversationThread(threaded)).rejects.toThrow();
    expect(mocks.emit).not.toHaveBeenCalledWith('chat.history.refresh');
  });

  it('deletes the group chat of a conversation that gained members, before the list reloads', async () => {
    await deleteConversationThread(withTeam);

    expect(mocks.removeTeam).toHaveBeenCalledExactlyOnceWith({ id: 'team-1' });
    const refresh = mocks.emit.mock.calls.findIndex(([event]) => event === 'chat.history.refresh');
    expect(mocks.removeTeam.mock.invocationCallOrder[0]).toBeLessThan(mocks.emit.mock.invocationCallOrder[refresh]);
  });

  it('counts as deleted when only the group chat could not be removed', async () => {
    mocks.removeTeam.mockRejectedValue(new Error('Not found'));
    expect(await deleteConversationThread(withTeam)).toEqual(['grouped']);
  });

  it('keeps the group chat when the conversation itself cannot be deleted, and asks for none otherwise', async () => {
    mocks.remove.mockResolvedValueOnce(false);
    await expect(deleteConversationThread(withTeam)).rejects.toThrow();
    await deleteConversationThread(plain);
    expect(mocks.removeTeam).not.toHaveBeenCalled();
  });
});

describe('sidebar row delete', () => {
  const props = (overrides: Partial<ConversationRowProps> = {}): ConversationRowProps => ({
    conversation: threaded,
    isGenerating: false,
    hasUnread: false,
    collapsed: false,
    tooltipEnabled: false,
    batchMode: false,
    checked: false,
    selected: false,
    menuVisible: true,
    onToggleChecked: vi.fn(),
    onConversationClick: vi.fn(),
    onOpenMenu: vi.fn(),
    onMenuVisibleChange: vi.fn(),
    onEditStart: vi.fn(),
    onCreateCronTask: vi.fn(),
    onArchive: vi.fn(),
    onDelete: vi.fn(),
    onTogglePin: vi.fn(),
    getJobStatus: () => 'none',
    ...overrides,
  });

  it('offers Delete after Archive in the row menu', async () => {
    const onDelete = vi.fn();
    const onArchive = vi.fn();
    render(<ConversationRow {...props({ onDelete, onArchive })} />);

    const archive = await screen.findByText('conversation.history.archive');
    const remove = screen.getByText('conversation.history.deleteTitle');
    expect(archive.compareDocumentPosition(remove) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(remove);
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(threaded));
    expect(onArchive).not.toHaveBeenCalled();
  });

  const actions = () =>
    renderHook(() =>
      useConversationActions({
        conversations: [],
        batchMode: false,
        selectedConversationIds: new Set(),
        setSelectedConversationIds: vi.fn(),
        toggleSelectedConversation: vi.fn(),
        markAsRead: vi.fn(),
      })
    );

  it('asks first, naming the conversation, and deletes nothing until confirmed', () => {
    const { result } = actions();
    act(() => result.current.handleDelete(threaded));

    expect(asked()).toMatchObject({
      title: 'conversation.history.deleteTitle',
      content: 'conversation.history.deleteConfirmNamed:Login bug',
      okText: 'conversation.history.confirmDelete',
    });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('deletes every part after confirmation and leaves the conversation if it was open', async () => {
    mocks.routeId = 'part-3';
    const { result } = actions();
    act(() => result.current.handleDelete(threaded));

    await act(() => asked().onOk());

    await waitFor(() => expect(mocks.message.success).toHaveBeenCalledWith('conversation.history.deleteSuccess'));
    expect(mocks.remove.mock.calls.map(([payload]) => payload.id).toSorted()).toEqual(['part-2', 'part-3', 'root']);
    expect(mocks.navigate).toHaveBeenCalledWith('/');
  });

  it('reports a failed delete', async () => {
    mocks.remove.mockResolvedValue(false);
    const { result } = actions();
    act(() => result.current.handleDelete(threaded));

    await act(() => asked().onOk());

    await waitFor(() => expect(mocks.message.error).toHaveBeenCalledWith('conversation.history.deleteFailed'));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
});

describe('sidebar batch delete', () => {
  const setSelected = vi.fn();
  const setBatchMode = vi.fn();
  const batch = (selected: string[]) =>
    renderHook(() =>
      useConversationActions({
        conversations: [threaded, withTeam, plain],
        batchMode: true,
        onBatchModeChange: setBatchMode,
        selectedConversationIds: new Set(selected),
        setSelectedConversationIds: setSelected,
        toggleSelectedConversation: vi.fn(),
        markAsRead: vi.fn(),
        markManualUnread: vi.fn(),
        clearManualUnread: vi.fn(),
        isManualUnread: () => false,
      })
    );

  it('asks first with the number selected, and deletes nothing until confirmed', () => {
    const { result } = batch(['root', 'plain']);
    act(() => result.current.handleBatchDelete());

    expect(asked()).toMatchObject({
      title: 'conversation.history.batchDelete',
      content: 'conversation.history.batchDeleteConfirm:2',
    });
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('only warns when nothing is selected', () => {
    const { result } = batch([]);
    act(() => result.current.handleBatchDelete());

    expect(mocks.message.warning).toHaveBeenCalledWith('conversation.history.batchNoSelection');
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('deletes the selected conversations with their later parts, and nothing else', async () => {
    mocks.routeId = 'part-2';
    const { result } = batch(['root', 'plain']);
    act(() => result.current.handleBatchDelete());
    await act(() => asked().onOk());

    expect(mocks.remove.mock.calls.map(([payload]) => payload.id)).toEqual(['part-2', 'part-3', 'root', 'plain']);
    expect(mocks.removeTeam).not.toHaveBeenCalled();
    expect(mocks.message.success).toHaveBeenCalledWith('conversation.history.batchDeleteSuccess:2');
    expect(mocks.navigate).toHaveBeenCalledWith('/');
    expect(setBatchMode).toHaveBeenCalledWith(false);
  });

  it('goes on after a failure, and leaves the failed one selected', async () => {
    mocks.remove.mockImplementation(async ({ id }: { id: string }) => id !== 'grouped');
    const { result } = batch(['root', 'grouped', 'plain']);
    act(() => result.current.handleBatchDelete());
    await act(() => asked().onOk());

    expect(mocks.remove).toHaveBeenCalledWith({ id: 'plain' });
    expect(mocks.message.success).toHaveBeenCalledWith('conversation.history.batchDeleteSuccess:2');
    expect(mocks.message.error).toHaveBeenCalledWith('conversation.history.deleteFailed');
    expect(setSelected).toHaveBeenLastCalledWith(new Set(['grouped']));
    expect(setBatchMode).not.toHaveBeenCalled();
  });
});
