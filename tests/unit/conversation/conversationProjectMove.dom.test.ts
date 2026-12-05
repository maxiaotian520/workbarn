/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import type { TChatConversation } from '@/common/config/storage';
import { act, renderHook } from '@testing-library/react';
import type React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { updateInvoke, mutateMock, emitMock, messageMock } = vi.hoisted(() => ({
  updateInvoke: vi.fn(),
  mutateMock: vi.fn(),
  emitMock: vi.fn(),
  messageMock: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('swr', () => ({
  useSWRConfig: () => ({ mutate: mutateMock }),
}));

vi.mock('@/common', () => ({
  ipcBridge: { conversation: { update: { invoke: updateInvoke } } },
}));

vi.mock('@/renderer/utils/emitter', () => ({
  emitter: { emit: emitMock },
}));

vi.mock('@arco-design/web-react', () => ({
  Message: messageMock,
}));

import {
  CONVERSATION_DRAG_MIME,
  useConversationProjectMove,
} from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationProjectMove';

const conversation = {
  id: 'conv-1',
  type: 'acp',
  name: 'Chat',
  created_at: 1,
  modified_at: 1,
  extra: { backend: 'claude', workspace: 'D:/Projects/old', custom_workspace: true },
  model: {},
} as unknown as TChatConversation;

const makeDropEvent = (conversationId: string) =>
  ({
    preventDefault: vi.fn(),
    dataTransfer: {
      types: [CONVERSATION_DRAG_MIME],
      getData: (type: string) => (type === CONVERSATION_DRAG_MIME ? conversationId : ''),
    },
  }) as unknown as React.DragEvent<HTMLDivElement>;

const renderMove = (options: { enabled?: boolean; generating?: boolean } = {}) =>
  renderHook(() =>
    useConversationProjectMove({
      conversations: [conversation],
      enabled: options.enabled ?? true,
      isConversationGenerating: () => options.generating ?? false,
    })
  );

describe('useConversationProjectMove', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    updateInvoke.mockResolvedValue(true);
  });

  it('moves a dropped conversation into the target project folder', async () => {
    const { result } = renderMove();

    await act(async () => {
      result.current.getDropTargetProps('D:/Projects/new', 'New project').onDrop?.(makeDropEvent('conv-1'));
    });

    expect(updateInvoke).toHaveBeenCalledWith({
      id: 'conv-1',
      updates: { extra: { workspace: 'D:/Projects/new', custom_workspace: true } },
      merge_extra: true,
    });
    expect(mutateMock).toHaveBeenCalledWith('conversation/conv-1');
    expect(emitMock).toHaveBeenCalledWith('chat.history.refresh');
    expect(messageMock.success).toHaveBeenCalledWith('conversation.history.movedToProject');
  });

  it('does nothing when dropped on its current project', async () => {
    const { result } = renderMove();

    await act(async () => {
      result.current.getDropTargetProps('D:\\Projects\\old\\', 'Old').onDrop?.(makeDropEvent('conv-1'));
    });

    expect(updateInvoke).not.toHaveBeenCalled();
  });

  it('refuses to move a conversation that is still running', async () => {
    const { result } = renderMove({ generating: true });

    await act(async () => {
      result.current.getDropTargetProps('D:/Projects/new', 'New project').onDrop?.(makeDropEvent('conv-1'));
    });

    expect(updateInvoke).not.toHaveBeenCalled();
    expect(messageMock.warning).toHaveBeenCalledWith('conversation.history.moveWhileGenerating');
  });

  it('exposes no drag handlers while dragging is disabled', () => {
    const { result } = renderMove({ enabled: false });

    expect(result.current.getDragSourceProps('conv-1')).toEqual({});
    expect(result.current.getDropTargetProps('D:/Projects/new', 'New project')).toEqual({});
  });
});
