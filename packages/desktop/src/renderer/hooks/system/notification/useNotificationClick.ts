/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { ipcBridge } from '@/common';
import type { DeskOpenTarget } from '@/common/platformTypes';
import { appTabPath } from '@/renderer/components/layout/Navigation/tabModel';

/** Pages a notification may open besides a conversation. */
const NOTIFICATION_ROUTES = new Set(['/inbox', '/intelligence']);

/**
 * Where the main window goes for an item of the desk assistant: its conversation (which finds its own page), the
 * Messages page with that message open, the Messages page, a scheduled task's detail page, or an application of the
 * application library. `home` stays where the window is.
 */
export function deskTargetRoute(target: DeskOpenTarget): { path: string; state?: Record<string, string> } | null {
  if (target.kind === 'conversation' && target.conversationId)
    return { path: `/conversation/${target.conversationId}` };
  if (target.kind === 'message' && target.key) return { path: '/inbox', state: { inboxMail: target.key } };
  if (target.kind === 'inbox') return { path: '/inbox' };
  if (target.kind === 'cron' && target.jobId) return { path: `/scheduled/${encodeURIComponent(target.jobId)}` };
  // An application opens in its own tab.
  if (target.kind === 'app' && target.appId) return { path: appTabPath(target.appId) };
  if (target.kind === 'newConversation') return { path: '/guid' };
  return null;
}

/**
 * Hook to listen for notification click events from main process.
 * Navigates to the corresponding conversation page (or an allowed page) when a notification is clicked.
 * The desk assistant's double-clicks arrive the same way (see `deskTargetRoute`).
 */
export const useNotificationClick = () => {
  const navigate = useNavigate();

  const handler = useCallback(
    (payload: { conversation_id?: string; route?: string }) => {
      console.log('[useNotificationClick] Received notification click:', payload);
      if (payload.conversation_id) {
        // Navigate to the conversation page / 导航到会话页面
        console.log('[useNotificationClick] Navigating to conversation:', payload.conversation_id);
        void navigate(`/conversation/${payload.conversation_id}`);
      } else if (payload.route && NOTIFICATION_ROUTES.has(payload.route)) {
        void navigate(payload.route);
      } else {
        console.warn('[useNotificationClick] No conversation_id in payload');
      }
    },
    [navigate]
  );

  useEffect(() => {
    console.log('[useNotificationClick] Registering notification click handler');
    return ipcBridge.notification.clicked.on(handler);
  }, [handler]);

  useEffect(
    () =>
      ipcBridge.deskAssistant.navigate.on((target) => {
        const route = deskTargetRoute(target);
        if (route) void navigate(route.path, route.state ? { state: route.state } : undefined);
      }),
    [navigate]
  );
};
