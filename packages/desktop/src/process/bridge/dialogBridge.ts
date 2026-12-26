/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { BrowserWindow, dialog } from 'electron';
import { ipcBridge } from '@/common';
import { isSecondaryWindow } from '@process/services/workbarn/workspace/browser/host/frameWindows';
import { ProcessConfig } from '@process/utils/initStorage';

export function initDialogBridge(): void {
  ipcBridge.dialog.showOpen.provider(async (options) => {
    // Get the focused window or the first available window as parent
    // This ensures the dialog appears in front on Windows and has proper modal behavior
    // A standalone browser window or the desk assistant is never picked as the fallback: the dialog belongs to the
    // main window.
    const parentWindow =
      BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows().find((win) => !isSecondaryWindow(win));
    const dialogOptions = {
      // Without a folder of its own Electron opens Downloads every time; start where the user last picked something.
      defaultPath:
        options?.defaultPath ?? (await ProcessConfig.get('dialog.lastFolder').catch((): undefined => undefined)),
      properties: options?.properties,
    };

    const { filePaths } = await (parentWindow
      ? dialog.showOpenDialog(parentWindow, dialogOptions)
      : dialog.showOpenDialog(dialogOptions));
    if (filePaths[0]) {
      void ProcessConfig.set('dialog.lastFolder', path.dirname(filePaths[0])).catch((error: unknown) =>
        console.warn('[Dialog] Failed to remember the folder:', error)
      );
    }
    return filePaths;
  });
}
