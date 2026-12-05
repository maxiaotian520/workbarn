/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { ipcBridge } from '@/common';
import type { TChatConversation } from '@/common/config/storage';
import { emitter } from '@/renderer/utils/emitter';
import { Message } from '@arco-design/web-react';
import type React from 'react';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSWRConfig } from 'swr';

/** Drag payload type for moving a sidebar conversation into a project. */
export const CONVERSATION_DRAG_MIME = 'application/x-workbarn-conversation';

const normalizeWorkspace = (value?: string): string =>
  (value ?? '').replaceAll('\\', '/').replace(/\/$/, '').toLowerCase();

type UseConversationProjectMoveParams = {
  conversations: TChatConversation[];
  enabled: boolean;
  isConversationGenerating: (conversationId: string) => boolean;
};

/**
 * Native drag-and-drop that moves a conversation into another sidebar project
 * by switching its working directory (`extra.workspace`).
 */
export const useConversationProjectMove = ({
  conversations,
  enabled,
  isConversationGenerating,
}: UseConversationProjectMoveParams) => {
  const { t } = useTranslation();
  const { mutate } = useSWRConfig();
  const [dropTargetWorkspace, setDropTargetWorkspace] = useState<string | null>(null);

  const moveConversationToProject = useCallback(
    async (conversationId: string, workspace: string, projectName: string) => {
      const conversation = conversations.find((item) => item.id === conversationId);
      if (!conversation) return;
      const extra = conversation.extra as { workspace?: string; custom_workspace?: boolean } | undefined;
      if (extra?.custom_workspace && normalizeWorkspace(extra.workspace) === normalizeWorkspace(workspace)) return;
      if (isConversationGenerating(conversationId)) {
        Message.warning(t('conversation.history.moveWhileGenerating'));
        return;
      }
      try {
        const success = await ipcBridge.conversation.update.invoke({
          id: conversationId,
          updates: { extra: { workspace, custom_workspace: true } } as Partial<TChatConversation>,
          merge_extra: true,
        });
        if (!success) {
          Message.error(t('common.saveFailed'));
          return;
        }
        await mutate(`conversation/${conversationId}`);
        emitter.emit('acp.workspace.refresh');
        emitter.emit('codex.workspace.refresh');
        emitter.emit('chat.history.refresh');
        Message.success(t('conversation.history.movedToProject', { name: projectName }));
      } catch (error) {
        console.error('[ConversationProjectMove] Failed to move conversation:', error);
        Message.error(t('common.saveFailed'));
      }
    },
    [conversations, isConversationGenerating, mutate, t]
  );

  const getDragSourceProps = useCallback(
    (conversationId: string): React.HTMLAttributes<HTMLDivElement> & { draggable?: boolean } =>
      enabled
        ? {
            draggable: true,
            onDragStart: (event) => {
              event.dataTransfer.setData(CONVERSATION_DRAG_MIME, conversationId);
              event.dataTransfer.effectAllowed = 'move';
            },
            onDragEnd: () => setDropTargetWorkspace(null),
          }
        : {},
    [enabled]
  );

  const getDropTargetProps = useCallback(
    (workspace: string, projectName: string): React.HTMLAttributes<HTMLDivElement> => {
      if (!enabled) return {};
      const accepts = (event: React.DragEvent) => event.dataTransfer.types.includes(CONVERSATION_DRAG_MIME);
      return {
        onDragOver: (event) => {
          if (!accepts(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          if (dropTargetWorkspace !== workspace) setDropTargetWorkspace(workspace);
        },
        onDragLeave: (event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setDropTargetWorkspace((current) => (current === workspace ? null : current));
        },
        onDrop: (event) => {
          if (!accepts(event)) return;
          event.preventDefault();
          setDropTargetWorkspace(null);
          const conversationId = event.dataTransfer.getData(CONVERSATION_DRAG_MIME);
          if (conversationId) void moveConversationToProject(conversationId, workspace, projectName);
        },
      };
    },
    [dropTargetWorkspace, enabled, moveConversationToProject]
  );

  return { dropTargetWorkspace, getDragSourceProps, getDropTargetProps, moveConversationToProject };
};
