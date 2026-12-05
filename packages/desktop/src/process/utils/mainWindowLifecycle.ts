/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { dialog } from 'electron';
import i18n from '@process/services/i18n';
import { setApplicationMainWindow } from '../bridge/applicationBridge';
import { setNotificationMainWindow } from '../bridge/notificationBridge';
import { setDeepLinkMainWindow } from './deepLink';
import { setTrayMainWindow } from './tray';

export const bindMainWindowReferences = (window: BrowserWindow): void => {
  setTrayMainWindow(window);
  setDeepLinkMainWindow(window);
  setApplicationMainWindow(window);
  setNotificationMainWindow(window);
};

export const showAndFocusMainWindow = (window: BrowserWindow): void => {
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
  window.focus();
};

export const showOrCreateMainWindow = ({
  mainWindow,
  createWindow,
}: {
  mainWindow: BrowserWindow | null | undefined;
  createWindow: () => void;
}): void => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    showAndFocusMainWindow(mainWindow);
    return;
  }

  createWindow();
};

/** Where a request to close the main window came from (logged with every close). */
export type CloseSource =
  | 'titlebar' // the window's own × button (title-bar IPC)
  | 'system-menu' // WM_SYSCOMMAND/SC_CLOSE: Alt+F4, taskbar "Close window", system menu
  | 'wm-close' // a bare WM_CLOSE with no user command before it: usually another program
  | 'unknown'; // no native message seen (e.g. a renderer window.close())

/** A close the user may want: they get asked. Anything else is blocked and logged. */
const USER_SOURCES: ReadonlySet<CloseSource> = new Set<CloseSource>(['titlebar', 'system-menu']);
/** A noted source only counts for the close event that follows it closely. */
const SOURCE_TTL_MS = 3000;
/** How long an allowance (app quitting, user confirmed, installer) stays valid. */
const ALLOW_TTL_MS = 60_000;

export type CloseGuardDeps = {
  now: () => number;
  log: (message: string) => void;
  /** True while the app is quitting through app.quit()/tray quit. */
  isQuitting: () => boolean;
  /** True (once) when the Workbarn installer asked the app to close. */
  takeInstallerRequest: () => boolean;
  /** Ask the user; resolves true to quit. */
  confirm: (source: CloseSource) => Promise<boolean>;
  /** Close the window again after the user confirmed. */
  closeWindow: () => void;
};

export type CloseGuard = {
  /** Remember where the next close comes from (title-bar IPC, native message hooks). */
  note: (source: CloseSource) => void;
  /** Let closes through for a while (app quit, Windows session end). */
  allow: (reason: string) => void;
  /** Called from the window's 'close' event: true lets it close, false means preventDefault. */
  shouldClose: () => boolean;
};

/**
 * Guards the main window against closes nobody meant: every close is logged with its source,
 * the user confirms × / Alt+F4, and a close sent by another program is blocked. App quits,
 * Windows shutdown and the Workbarn installer still close normally.
 */
export const createCloseGuard = (deps: CloseGuardDeps): CloseGuard => {
  let noted: { source: CloseSource; at: number } | null = null;
  let allowedUntil = 0;
  let allowedReason = '';
  let asking = false;

  const allow = (reason: string): void => {
    allowedUntil = deps.now() + ALLOW_TTL_MS;
    allowedReason = reason;
  };

  const note = (source: CloseSource): void => {
    // A user command beats the bare WM_CLOSE it turns into.
    if (source === 'wm-close' && noted && noted.source !== 'wm-close' && deps.now() - noted.at < SOURCE_TTL_MS) return;
    noted = { source, at: deps.now() };
  };

  const shouldClose = (): boolean => {
    const source: CloseSource = noted && deps.now() - noted.at < SOURCE_TTL_MS ? noted.source : 'unknown';
    noted = null;
    if (deps.isQuitting()) {
      deps.log(`[Workbarn] main window close allowed (source=${source}, reason=app-quit)`);
      return true;
    }
    if (deps.now() < allowedUntil) {
      deps.log(`[Workbarn] main window close allowed (source=${source}, reason=${allowedReason})`);
      return true;
    }
    if (deps.takeInstallerRequest()) {
      deps.log(`[Workbarn] main window close allowed (source=${source}, reason=installer)`);
      return true;
    }
    if (!USER_SOURCES.has(source)) {
      deps.log(`[Workbarn] main window close BLOCKED (source=${source}): not requested by the user`);
      return false;
    }
    deps.log(`[Workbarn] main window close requested (source=${source}); asking the user`);
    if (!asking) {
      asking = true;
      deps
        .confirm(source)
        .then((quit) => {
          asking = false;
          deps.log(`[Workbarn] close confirmation (source=${source}): ${quit ? 'quit' : 'cancelled'}`);
          if (!quit) return;
          allow('user-confirmed');
          deps.closeWindow();
        })
        .catch((error: unknown) => {
          asking = false;
          deps.log(`[Workbarn] close confirmation failed (source=${source}): ${String(error)}`);
        });
    }
    return false;
  };

  return { note, allow, shouldClose };
};

/** Windows message ids the guard listens to. */
export const WM_CLOSE = 0x0010;
export const WM_QUERYENDSESSION = 0x0011;
export const WM_SYSCOMMAND = 0x0112;
const SC_CLOSE = 0xf060;

/** The command in a WM_SYSCOMMAND wParam buffer (little-endian; the low four bits are reserved). */
export const sysCommandOf = (wParam: Buffer): number => (wParam.length >= 4 ? wParam.readUInt32LE(0) & 0xfff0 : 0);

/** True when a WM_SYSCOMMAND wParam asks to close the window. */
export const isSysClose = (wParam: Buffer): boolean => sysCommandOf(wParam) === SC_CLOSE;

/** The file the Workbarn installer writes before it asks the running app to close. */
export const INSTALLER_CLOSE_FILE = 'workbarn-allow-close';
/** An installer request older than this is stale and ignored. */
const INSTALLER_REQUEST_TTL_MS = 10 * 60_000;

/** True while a fresh installer request is waiting; leaves it for the main window's close guard to take. */
export const hasInstallerCloseRequest = (userDataDir: string, now = Date.now()): boolean => {
  try {
    return now - fs.statSync(path.join(userDataDir, INSTALLER_CLOSE_FILE)).mtimeMs < INSTALLER_REQUEST_TTL_MS;
  } catch {
    return false;
  }
};

/** True (and the request is used up) when the installer asked to close within the last minutes. */
export const takeInstallerCloseRequest = (userDataDir: string, now = Date.now()): boolean => {
  const file = path.join(userDataDir, INSTALLER_CLOSE_FILE);
  try {
    const fresh = now - fs.statSync(file).mtimeMs < INSTALLER_REQUEST_TTL_MS;
    fs.rmSync(file, { force: true });
    return fresh;
  } catch {
    return false;
  }
};

/** Ask whether to quit; Cancel is the default so a stray Enter keeps Workbarn open. */
export const confirmQuit = async (window: BrowserWindow, source: CloseSource): Promise<boolean> => {
  if (window.isDestroyed()) return false;
  showAndFocusMainWindow(window);
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    buttons: [i18n.t('common.closeGuard.quit'), i18n.t('common.closeGuard.cancel')],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    title: i18n.t('common.closeGuard.title'),
    message: i18n.t('common.closeGuard.message'),
    detail: i18n.t(source === 'titlebar' ? 'common.closeGuard.detailButton' : 'common.closeGuard.detailKeyboard'),
  });
  return response === 0;
};

let activeCloseGuard: CloseGuard | null = null;

/** Make `guard` the one the title-bar controls report to. */
export const setMainWindowCloseGuard = (guard: CloseGuard | null): void => {
  activeCloseGuard = guard;
};

/** Tell the main window's guard where the coming close comes from (no-op without a guard). */
export const noteMainWindowCloseSource = (source: CloseSource): void => {
  activeCloseGuard?.note(source);
};

/**
 * The interface has not answered for `seconds`: offer to reload it (background work, running conversations and the
 * app itself are not affected) or keep waiting. Reload is the default: the stuck renderer rarely comes back soon.
 */
export const confirmRendererReload = async (window: BrowserWindow, seconds: number): Promise<boolean> => {
  if (window.isDestroyed()) return false;
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning',
    buttons: [i18n.t('common.rendererWatchdog.reload'), i18n.t('common.rendererWatchdog.wait')],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    title: i18n.t('common.rendererWatchdog.title'),
    message: i18n.t('common.rendererWatchdog.message', { seconds }),
    detail: i18n.t('common.rendererWatchdog.detail'),
  });
  return response === 0;
};
