/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * System Notification Module
 *
 * Provides showNotification() for direct use in main process,
 * and registers an IPC provider so renderer can invoke it cross-process.
 */

import { getPlatformServices } from '@/common/platform';
import { ipcBridge } from '@/common';
import { electronNotification } from '@/common/electronSafe';
import { ProcessConfig } from '@process/utils/initStorage';
import type { BrowserWindow } from 'electron';
import path from 'path';
import fs from 'fs';

// Main window reference, used to gate on focus and to focus + navigate on click.
let mainWindowRef: BrowserWindow | null = null;

export const setNotificationMainWindow = (win: BrowserWindow): void => {
  mainWindowRef = win;
};

type NotificationClick = { conversation_id?: string; route?: string };
const clickListeners = new Set<(click: NotificationClick) => void>();

/** Main-process listeners for a clicked notification (the renderer gets `notification.clicked`). */
export const onNotificationClick = (listener: (click: NotificationClick) => void): (() => void) => {
  clickListeners.add(listener);
  return () => {
    clickListeners.delete(listener);
  };
};

/**
 * Get app icon path for notifications
 */
const getNotificationIcon = (): string | undefined => {
  try {
    const resourcesPath = getPlatformServices().paths.isPackaged()
      ? process.resourcesPath
      : path.join(process.cwd(), 'resources');
    const iconPath = path.join(resourcesPath, 'app.png');
    if (fs.existsSync(iconPath)) {
      return iconPath;
    }
  } catch {
    // Ignore icon error, notification will still show
  }
  return undefined;
};

/**
 * Show a system notification.
 * Can be called directly from main process or via IPC from renderer.
 *
 * Skips when `system.notificationEnabled` is off, or when the main window is
 * already focused (no nagging; `whileFocused` shows it anyway). When a real Electron notification is available,
 * clicking it focuses the main window and emits `notification.clicked` so the
 * renderer can navigate to the originating conversation.
 *
 * In non-Electron mode this falls back to the platform service, which is a no-op.
 */
export async function showNotification({
  title,
  body,
  conversation_id,
  route,
  whileFocused = false,
  onClick,
}: {
  title: string;
  body: string;
  conversation_id?: string;
  /** Page to open on click when the notification is not about a conversation (e.g. "/inbox"). */
  route?: string;
  /** The notice answers something the user just did: shown also while the main window is focused. */
  whileFocused?: boolean;
  /** Runs on click instead of bringing the main window to the front (main process only). */
  onClick?: () => void;
}): Promise<void> {
  // Check if notification is enabled
  const notificationEnabled = await ProcessConfig.get('system.notificationEnabled');
  if (notificationEnabled === false) {
    console.log('[Notification] Skipped: notifications are disabled in settings');
    return;
  }

  // Do not notify while the user is already looking at the app.
  if (!whileFocused && mainWindowRef && !mainWindowRef.isDestroyed() && mainWindowRef.isFocused()) {
    console.log('[Notification] Skipped: main window is focused');
    return;
  }

  const iconPath = getNotificationIcon();

  // Prefer a real Electron notification so the click can focus + navigate.
  if (electronNotification) {
    try {
      const notification = new electronNotification({ title, body, ...(iconPath ? { icon: iconPath } : {}) });
      notification.on('click', () => {
        if (onClick) {
          onClick();
          return;
        }
        const win = mainWindowRef;
        if (win && !win.isDestroyed()) {
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        }
        ipcBridge.notification.clicked.emit({ conversation_id, route });
        for (const listener of clickListeners) {
          try {
            listener({ conversation_id, route });
          } catch (error) {
            console.warn('[Notification] click listener failed:', error);
          }
        }
      });
      notification.show();
      console.log(`[Notification] show() called (isSupported=${electronNotification.isSupported()})`);
    } catch (error) {
      console.error('[Notification] Error creating notification:', error);
    }
    return;
  }

  // Non-Electron fallback (no-op in node mode).
  try {
    getPlatformServices().notification.send({ title, body, icon: iconPath });
  } catch (error) {
    console.error('[Notification] Error creating notification:', error);
  }
}

/**
 * Register IPC provider so renderer can trigger notifications cross-process.
 */
export function initNotificationBridge(): void {
  ipcBridge.notification.show.provider(async (options) => {
    await showNotification(options);
  });
}
