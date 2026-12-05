/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { BrowserWindow, dialog } from 'electron';
import { ipcBridge } from '@/common';
import { isSecondaryWindow } from '@process/services/workbarn/workspace/browser/host/frameWindows';

export function initDialogBridge(): void {
  ipcBridge.dialog.showOpen.provider((options) => {
    // Get the focused window or the first available window as parent
    // This ensures the dialog appears in front on Windows and has proper modal behavior
    // A standalone browser window or the desk assistant is never picked as the fallback: the dialog belongs to the
    // main window.
    const parentWindow =
      BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows().find((win) => !isSecondaryWindow(win));
    const dialogOptions = {
      defaultPath: options?.defaultPath,
      properties: options?.properties,
    };

    const showDialogPromise = parentWindow
      ? dialog.showOpenDialog(parentWindow, dialogOptions)
      : dialog.showOpenDialog(dialogOptions);

    return showDialogPromise.then((res) => {
      return res.filePaths;
    });
  });
}
