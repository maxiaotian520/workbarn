import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow } from 'electron';
import type { WebContents } from 'electron';
import type { GroupId, Rect } from '../types';
import { markBrowserFrameWindow } from './frameWindows';

/** Route of the interface a standalone browser window shows (see the renderer's `BrowserWindowPage`). */
export const BROWSER_WINDOW_ROUTE = '/browser-window';

/** Height the window's tab strip and address bar take before the interface has measured itself. */
const CHROME_HEIGHT = 84;

/** The interface entry (file or dev-server URL, without the route) of a Workbarn window that sent a request. */
export function interfaceEntryOf(sender: WebContents): string | undefined {
  const url = sender.getURL();
  return url ? url.split('#')[0] : undefined;
}

/** Where the page goes until the window's interface reports the real place. */
export function provisionalBounds(window: BrowserWindow): Rect {
  const [width, height] = window.getContentSize();
  const zoom = window.webContents.getZoomFactor() || 1;
  return { x: 0, y: CHROME_HEIGHT, width: width / zoom, height: Math.max(1, height / zoom - CHROME_HEIGHT) };
}

/**
 * Opens a browser window for one tab group. It loads Workbarn's own interface (same entry, same preload as the main
 * window) on the route that only draws the browser chrome; the pages themselves are views the host moves in.
 */
export function openStandaloneWindow(groupId: GroupId, entry?: string): BrowserWindow {
  const window = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 480,
    minHeight: 360,
    show: true,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    title: 'Workbarn',
    webPreferences: { preload: path.join(app.getAppPath(), 'out/preload/index.js') },
  });
  markBrowserFrameWindow(window, groupId);
  if (process.platform !== 'darwin') window.removeMenu();
  // The window is named after its page, not after the interface document.
  window.on('page-title-updated', (event) => event.preventDefault());
  const base = entry ?? pathToFileURL(path.join(app.getAppPath(), 'out/renderer/index.html')).href;
  void window
    .loadURL(`${base}#${BROWSER_WINDOW_ROUTE}?group=${encodeURIComponent(groupId)}`)
    .catch((error: unknown) => console.warn('[Browser] standalone window did not load:', error));
  return window;
}
