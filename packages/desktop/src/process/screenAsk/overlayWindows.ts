/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, screen, type Display, type WebContents } from 'electron';
import { ADAPTER_BRIDGE_EVENT_KEY } from '@/common/adapter/constant';
import { SCREEN_ASK_RESET_EVENT, SCREEN_ASK_SELECT_ROUTE, SCREEN_ASK_SHOT_EVENT } from '@/common/types/screenAsk';
import { markSatelliteWindow } from '@process/services/workbarn/workspace/browser/host/frameWindows';
import { getZoomFactor } from '@process/utils/zoom';

/**
 * The selection overlays of the screen ask: one window per display, covering it exactly, that shows the frozen
 * screenshot so the user can mark part of it. They are made ready while Alt is still being held (`arm`), hidden,
 * so the screenshot can be shown at once; idle ones are closed a minute later. A window is shown only after its
 * page has drawn the screenshot of the current session (`screenAskReady`), so a page that fails never leaves a
 * black screen over the desktop.
 */

/** Idle overlays (no session, no `arm`) are closed after this long. */
export const OVERLAY_IDLE_MS = 60_000;

type Overlay = {
  displayId: string;
  display: Display;
  window: BrowserWindow;
  /** The page loaded and said it is ready to receive a screenshot. */
  pageReady: boolean;
  /** The session whose shot event this page got. */
  sentSession: string;
  /** The session this window is shown for. */
  shownSession: string;
};

export type OverlayHooks = {
  /** The interface entry (file or dev-server URL, without the route); the packaged file when undefined. */
  entry: () => string | undefined;
  /** The session under way, or '' (a page that becomes ready during one gets its shot event). */
  activeSession: () => string;
  /** Displays were added, removed or changed size: the overlays were closed. */
  onDisplaysChanged: () => void;
  /** An overlay's page went away (crash, closed) while it was in use. */
  onOverlayGone: () => void;
  /** Called with a window just shown and given the keyboard (the key watcher brings it to the front). */
  onFocused: (window: BrowserWindow) => void;
};

const overlays = new Map<string, Overlay>();
let hooks: OverlayHooks | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let screenWatched = false;

export function configureOverlays(value: OverlayHooks): void {
  hooks = value;
  watchScreens();
}

const alive = (overlay: Overlay | undefined): overlay is Overlay =>
  Boolean(overlay && !overlay.window.isDestroyed() && !overlay.window.webContents.isDestroyed());

function send(overlay: Overlay, name: string, data: unknown): void {
  if (!alive(overlay)) return;
  overlay.window.webContents.send(ADAPTER_BRIDGE_EVENT_KEY, JSON.stringify({ name, data }));
}

function watchScreens(): void {
  if (screenWatched) return;
  screenWatched = true;
  // The bridges are set up before Electron is ready, and the 'screen' module throws until then
  // (a main-process error box that stops Workbarn from starting).
  if (!app.isReady()) {
    void app.whenReady().then(listenToScreens);
    return;
  }
  listenToScreens();
}

function listenToScreens(): void {
  const changed = (): void => {
    if (!overlays.size) return;
    destroyOverlays();
    hooks?.onDisplaysChanged();
  };
  screen.on('display-added', changed);
  screen.on('display-removed', changed);
  // Only a new size or scale makes the overlays wrong; a work area that changes (taskbar) does not.
  screen.on('display-metrics-changed', (_event: unknown, _display: Display, metrics: string[]) => {
    if (metrics.some((metric) => metric === 'bounds' || metric === 'scaleFactor' || metric === 'rotation')) changed();
  });
}

function create(display: Display): Overlay {
  const displayId = String(display.id);
  const window = new BrowserWindow({
    ...display.bounds,
    frame: false,
    // Opaque: the page paints the screenshot over the whole window; black until it does.
    backgroundColor: '#000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    enableLargerThanScreen: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    roundedCorners: false,
    show: false,
    title: 'Workbarn',
    webPreferences: {
      preload: path.join(app.getAppPath(), 'out/preload/index.js'),
      // A hidden overlay must draw the screenshot before it is shown.
      backgroundThrottling: false,
    },
  });
  const overlay: Overlay = { displayId, display, window, pageReady: false, sentSession: '', shownSession: '' };
  overlays.set(displayId, overlay);
  markSatelliteWindow(window);
  if (process.platform !== 'darwin') window.removeMenu();
  window.setAlwaysOnTop(true, 'screen-saver');
  window.on('page-title-updated', (event) => event.preventDefault());
  window.webContents.once('did-finish-load', () => {
    if (!window.isDestroyed()) window.webContents.setZoomFactor(getZoomFactor());
  });
  // A reload starts the page over: it says again when it is ready.
  window.webContents.on('did-start-loading', () => {
    overlay.pageReady = false;
    overlay.sentSession = '';
  });
  const gone = (): void => {
    if (overlays.get(displayId) !== overlay) return;
    overlays.delete(displayId);
    if (overlay.shownSession) hooks?.onOverlayGone();
  };
  window.webContents.on('render-process-gone', () => {
    gone();
    if (!window.isDestroyed()) window.destroy();
  });
  window.on('closed', gone);

  const base = hooks?.entry() ?? pathToFileURL(path.join(app.getAppPath(), 'out/renderer/index.html')).href;
  void window
    .loadURL(`${base}#${SCREEN_ASK_SELECT_ROUTE}?display=${encodeURIComponent(displayId)}`)
    .catch((error: unknown) => console.warn('[ScreenAsk] overlay did not load:', error));
  return overlay;
}

/** Overlays for every display now, created hidden where missing. Idle ones close after `OVERLAY_IDLE_MS`. */
export function warmOverlays(displays: Display[] = screen.getAllDisplays()): void {
  for (const display of displays) {
    const existing = overlays.get(String(display.id));
    if (alive(existing)) continue;
    create(display);
  }
  scheduleIdle();
}

/** (Re)starts the idle countdown; it does nothing while a session is under way. */
export function scheduleIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (hooks?.activeSession()) return scheduleIdle();
    destroyOverlays();
  }, OVERLAY_IDLE_MS);
  idleTimer.unref?.();
}

/** The overlay a request comes from. */
export function overlayOf(sender: WebContents): { displayId: string } | undefined {
  for (const overlay of overlays.values()) if (alive(overlay) && overlay.window.webContents === sender) return overlay;
  return undefined;
}

/** Whether this sender is one of the overlays. */
export const isOverlaySender = (sender: WebContents): boolean => overlayOf(sender) !== undefined;

/** Tells each ready overlay that the session's screenshot is waiting; overlays not ready yet get it when they are. */
export function announceShot(session: string, displayIds: readonly string[]): void {
  for (const displayId of displayIds) {
    const overlay = overlays.get(displayId);
    if (!alive(overlay) || !overlay.pageReady || overlay.sentSession === session) continue;
    overlay.sentSession = session;
    send(overlay, SCREEN_ASK_SHOT_EVENT, { session });
  }
}

/** The overlay's page loaded and waits for a screenshot (`screenAskReady` with an empty session). */
export function overlayPageReady(displayId: string, hasShot: (displayId: string) => boolean): void {
  const overlay = overlays.get(displayId);
  if (!alive(overlay)) return;
  overlay.pageReady = true;
  const session = hooks?.activeSession() ?? '';
  if (session && hasShot(displayId) && overlay.sentSession !== session) {
    overlay.sentSession = session;
    send(overlay, SCREEN_ASK_SHOT_EVENT, { session });
  }
}

/**
 * The overlay drew this session's screenshot: it is put exactly over its display and shown. The overlay on the
 * display under the pointer takes the keyboard; the others are shown without taking it.
 */
export function showOverlay(displayId: string, session: string, takeKeyboard: boolean): void {
  const overlay = overlays.get(displayId);
  if (!alive(overlay) || overlay.shownSession === session) return;
  overlay.shownSession = session;
  const { window, display } = overlay;
  window.setBounds(display.bounds);
  window.setAlwaysOnTop(true, 'screen-saver');
  if (takeKeyboard) window.show();
  else window.showInactive();
  // Placed again once shown: a window that appears on a display with another scale can come out the wrong size.
  window.setBounds(display.bounds);
  if (!takeKeyboard) return;
  window.moveTop();
  window.focus();
  window.webContents.focus();
  hooks?.onFocused(window);
}

/** Ends what the overlays show: each page is told to reset and the windows are hidden (kept warm). */
export function resetOverlays(): void {
  for (const overlay of overlays.values()) {
    if (!alive(overlay)) continue;
    if (overlay.sentSession || overlay.shownSession) send(overlay, SCREEN_ASK_RESET_EVENT, null);
    overlay.sentSession = '';
    overlay.shownSession = '';
    if (overlay.window.isVisible()) overlay.window.hide();
  }
  scheduleIdle();
}

/** Closes every overlay. */
export function destroyOverlays(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  const all = [...overlays.values()];
  overlays.clear();
  for (const overlay of all) if (!overlay.window.isDestroyed()) overlay.window.destroy();
}

/** Sends one bridge event to every overlay (e.g. the theme changed). */
export function sendToOverlays(name: string, data: unknown): void {
  for (const overlay of overlays.values()) send(overlay, name, data);
}

/** Ids of the displays that have an overlay (for tests and diagnostics). */
export const overlayDisplayIds = (): string[] => [...overlays.keys()];
