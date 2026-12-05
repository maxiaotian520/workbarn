import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ dialog: {} }));
vi.mock('@process/services/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@process/bridge/applicationBridge', () => ({ setApplicationMainWindow: vi.fn() }));
vi.mock('@process/bridge/notificationBridge', () => ({ setNotificationMainWindow: vi.fn() }));
vi.mock('@process/utils/deepLink', () => ({ setDeepLinkMainWindow: vi.fn() }));
vi.mock('@process/utils/tray', () => ({ setTrayMainWindow: vi.fn() }));

import {
  markBrowserFrameWindow,
  markSatelliteWindow,
  passInstallerClose,
  setInstallerCloseTarget,
} from '@process/services/workbarn/workspace/browser/host/frameWindows';
import {
  createCloseGuard,
  hasInstallerCloseRequest,
  INSTALLER_CLOSE_FILE,
  takeInstallerCloseRequest,
} from '@process/utils/mainWindowLifecycle';

const fakeWindow = () => new EventEmitter() as EventEmitter & BrowserWindow;
const nextTurn = () => new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve)));

describe('a close request of the installer that reaches another window', () => {
  let dir = '';
  let file = '';
  let now = 0;
  const log = vi.fn();
  /** The main window's answers to being asked to close, through the real close guard. */
  let answers: boolean[] = [];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'installer-close-'));
    file = path.join(dir, INSTALLER_CLOSE_FILE);
    now = Date.now();
    answers = [];
    log.mockReset();
    const guard = createCloseGuard({
      now: () => now,
      log,
      isQuitting: () => false,
      takeInstallerRequest: () => takeInstallerCloseRequest(dir, now),
      confirm: async () => false,
      closeWindow: () => {},
    });
    setInstallerCloseTarget({
      pending: () => hasInstallerCloseRequest(dir, now),
      closeMain: () => answers.push(guard.shouldClose()),
    });
  });

  afterEach(() => {
    setInstallerCloseTarget(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const marks: Array<[string, (window: EventEmitter & BrowserWindow) => void]> = [
    ['the desk assistant', (window) => markSatelliteWindow(window)],
    ['a standalone browser window', (window) => markBrowserFrameWindow(window, 'group')],
    ['a parked browser page', (window) => passInstallerClose(window)],
  ];

  it.each(marks)('closes the main window when it reaches %s', async (_name, mark) => {
    const window = fakeWindow();
    mark(window);
    fs.writeFileSync(file, 'now');
    window.emit('close');
    // Only after the window's own close is through.
    expect(answers).toEqual([]);
    await nextTurn();
    expect(answers).toEqual([true]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('reason=installer'));
    expect(fs.existsSync(file)).toBe(false);
  });

  it.each(marks)('leaves the main window alone when %s closes without a request', async (_name, mark) => {
    const window = fakeWindow();
    mark(window);
    window.emit('close');
    await nextTurn();
    expect(answers).toEqual([]);
  });

  it('ignores a stale request', async () => {
    const window = fakeWindow();
    markSatelliteWindow(window);
    fs.writeFileSync(file, 'old');
    now += 11 * 60_000;
    window.emit('close');
    await nextTurn();
    expect(answers).toEqual([]);
  });

  it('does nothing once the main window is gone', async () => {
    const window = fakeWindow();
    markSatelliteWindow(window);
    fs.writeFileSync(file, 'now');
    setInstallerCloseTarget(null);
    window.emit('close');
    await nextTurn();
    expect(answers).toEqual([]);
  });

  it('looks at the request without using it up', () => {
    expect(hasInstallerCloseRequest(dir)).toBe(false);
    fs.writeFileSync(file, 'now');
    expect(hasInstallerCloseRequest(dir)).toBe(true);
    expect(hasInstallerCloseRequest(dir)).toBe(true);
    expect(takeInstallerCloseRequest(dir)).toBe(true);
  });
});
