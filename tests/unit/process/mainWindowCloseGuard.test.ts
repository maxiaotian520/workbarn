/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 *
 * The main-window close guard: every close is logged with its source, × / Alt+F4 ask first,
 * a close sent by another program is blocked, and app quits / the installer still close.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() } }));
vi.mock('@process/services/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@process/bridge/applicationBridge', () => ({ setApplicationMainWindow: vi.fn() }));
vi.mock('@process/bridge/notificationBridge', () => ({ setNotificationMainWindow: vi.fn() }));
vi.mock('@process/utils/deepLink', () => ({ setDeepLinkMainWindow: vi.fn() }));
vi.mock('@process/utils/tray', () => ({ setTrayMainWindow: vi.fn() }));

import {
  createCloseGuard,
  isSysClose,
  INSTALLER_CLOSE_FILE,
  takeInstallerCloseRequest,
  type CloseGuardDeps,
  type CloseSource,
} from '@process/utils/mainWindowLifecycle';

const setup = (overrides: Partial<CloseGuardDeps> = {}) => {
  let clock = 1_000_000;
  const logs: string[] = [];
  const asked: CloseSource[] = [];
  let answer = true;
  const deps: CloseGuardDeps = {
    now: () => clock,
    log: (m) => logs.push(m),
    isQuitting: () => false,
    takeInstallerRequest: () => false,
    confirm: (source) => {
      asked.push(source);
      return Promise.resolve(answer);
    },
    closeWindow: vi.fn(),
    ...overrides,
  };
  const guard = createCloseGuard(deps);
  return {
    guard,
    deps,
    logs,
    asked,
    tick: (ms: number) => (clock += ms),
    answer: (v: boolean) => (answer = v),
  };
};

const flush = () => new Promise((r) => setTimeout(r, 0));

/** A WM_SYSCOMMAND wParam of `size` bytes holding `value`. */
const buf = (value: number, size: number) => {
  const b = Buffer.alloc(size);
  b.writeUInt32LE(value, 0);
  return b;
};

describe('main window close guard', () => {
  it('asks before closing from the title-bar ×, and closes after the user confirms', async () => {
    const t = setup();
    t.guard.note('titlebar');
    expect(t.guard.shouldClose()).toBe(false);
    await flush();
    expect(t.asked).toEqual(['titlebar']);
    expect(t.deps.closeWindow).toHaveBeenCalledTimes(1);
    // the close that follows the confirmation goes through
    expect(t.guard.shouldClose()).toBe(true);
    expect(t.logs.join('\n')).toContain('reason=user-confirmed');
  });

  it('keeps the window when the user cancels', async () => {
    const t = setup();
    t.answer(false);
    t.guard.note('system-menu');
    expect(t.guard.shouldClose()).toBe(false);
    await flush();
    expect(t.deps.closeWindow).not.toHaveBeenCalled();
    expect(t.logs.join('\n')).toContain('close confirmation (source=system-menu): cancelled');
  });

  it('blocks a bare WM_CLOSE from another program without asking', async () => {
    const t = setup();
    t.guard.note('wm-close');
    expect(t.guard.shouldClose()).toBe(false);
    await flush();
    expect(t.asked).toEqual([]);
    expect(t.logs.join('\n')).toContain('close BLOCKED (source=wm-close)');
  });

  it('treats a close with no native message as unknown and blocks it', () => {
    const t = setup();
    expect(t.guard.shouldClose()).toBe(false);
    expect(t.logs[0]).toContain('source=unknown');
  });

  it('a user command is not overwritten by the WM_CLOSE it turns into', async () => {
    const t = setup();
    t.guard.note('system-menu');
    t.guard.note('wm-close');
    expect(t.guard.shouldClose()).toBe(false);
    await flush();
    expect(t.asked).toEqual(['system-menu']);
  });

  it('forgets a noted source after a few seconds', () => {
    const t = setup();
    t.guard.note('titlebar');
    t.tick(5000);
    expect(t.guard.shouldClose()).toBe(false);
    expect(t.logs[0]).toContain('source=unknown');
  });

  it('asks only once while a confirmation is open', async () => {
    let resolve: ((v: boolean) => void) | null = null;
    const t = setup({ confirm: () => new Promise<boolean>((r) => (resolve = r)) });
    t.guard.note('titlebar');
    t.guard.shouldClose();
    t.guard.note('titlebar');
    t.guard.shouldClose();
    resolve?.(false);
    await flush();
    expect(t.logs.filter((l) => l.includes('asking the user'))).toHaveLength(2);
    expect(t.logs.filter((l) => l.includes('close confirmation'))).toHaveLength(1);
  });

  it('lets app quits, Windows session end and the installer close without asking', async () => {
    expect(setup({ isQuitting: () => true }).guard.shouldClose()).toBe(true);

    const ending = setup();
    ending.guard.allow('session-end');
    ending.guard.note('wm-close');
    expect(ending.guard.shouldClose()).toBe(true);
    ending.tick(61_000); // an allowance does not last forever
    expect(ending.guard.shouldClose()).toBe(false);

    const installer = setup({ takeInstallerRequest: () => true });
    installer.guard.note('wm-close');
    expect(installer.guard.shouldClose()).toBe(true);
    expect(installer.logs[0]).toContain('reason=installer');
    await flush();
    expect(installer.asked).toEqual([]);
  });
});

describe('WM_SYSCOMMAND parsing', () => {
  it('recognises SC_CLOSE (with its reserved low bits) on 32- and 64-bit wParams', () => {
    expect(isSysClose(buf(0xf060, 8))).toBe(true);
    expect(isSysClose(buf(0xf063, 4))).toBe(true);
    expect(isSysClose(buf(0xf020, 8))).toBe(false); // SC_MINIMIZE
    expect(isSysClose(Buffer.alloc(0))).toBe(false);
  });
});

describe('installer close request', () => {
  let dir = '';
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'close-guard-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is honoured once when fresh, and removed', () => {
    const file = path.join(dir, INSTALLER_CLOSE_FILE);
    fs.writeFileSync(file, 'now');
    expect(takeInstallerCloseRequest(dir)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(takeInstallerCloseRequest(dir)).toBe(false);
  });

  it('ignores (and clears) a stale request', () => {
    const file = path.join(dir, INSTALLER_CLOSE_FILE);
    fs.writeFileSync(file, 'old');
    expect(takeInstallerCloseRequest(dir, Date.now() + 11 * 60_000)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });
});
