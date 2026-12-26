/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Options = { defaultPath?: string; properties?: string[] };
const hooks = vi.hoisted(() => ({
  open: undefined as undefined | ((options?: Options) => Promise<string[]>),
  shown: [] as Options[],
  picked: [] as string[],
  config: {} as Record<string, unknown>,
}));

vi.mock('electron', () => ({
  BrowserWindow: { getFocusedWindow: (): null => null, getAllWindows: (): unknown[] => [] },
  dialog: {
    showOpenDialog: async (options: Options) => {
      hooks.shown.push(options);
      return { filePaths: hooks.picked };
    },
  },
}));
vi.mock('@/common', () => ({
  ipcBridge: { dialog: { showOpen: { provider: (handler: typeof hooks.open) => (hooks.open = handler) } } },
}));
vi.mock('@process/services/workbarn/workspace/browser/host/frameWindows', () => ({ isSecondaryWindow: () => false }));
vi.mock('@process/utils/initStorage', () => ({
  ProcessConfig: {
    get: async (key: string) => hooks.config[key],
    set: async (key: string, value: unknown) => (hooks.config[key] = value),
  },
}));

import { initDialogBridge } from '@process/bridge/dialogBridge';

describe('the open dialog', () => {
  beforeEach(() => {
    Object.assign(hooks, { shown: [], picked: [], config: {} });
    initDialogBridge();
  });

  it('starts where the user last picked something, unless the caller names a folder', async () => {
    const folder = path.resolve('models');
    hooks.picked = [path.join(folder, 'part.stl')];
    expect(await hooks.open?.()).toEqual(hooks.picked);
    hooks.picked = [];
    await hooks.open?.({ properties: ['openFile'] });
    await hooks.open?.({ defaultPath: path.resolve('other') });
    expect(hooks.shown.map((options) => options.defaultPath)).toEqual([undefined, folder, path.resolve('other')]);
    expect(hooks.config['dialog.lastFolder']).toBe(folder);
  });
});
