import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, screen } from 'electron';
import { ADAPTER_BRIDGE_EVENT_KEY } from '@/common/adapter/constant';
import { markSatelliteWindow } from '@process/services/workbarn/workspace/browser/host/frameWindows';
import { getZoomFactor } from '@process/utils/zoom';
import {
  clampPanelSize,
  deskSizes,
  expandedBounds,
  resolveBallPosition,
  type DeskAnchor,
  type Point,
  type Rect,
  type Size,
} from './deskGeometry';

/**
 * The desk assistant's window: a small always-on-top ball that grows into a panel. It loads Workbarn's own
 * interface (same entry and preload as the main window) on a route of its own, so the page can use the same
 * requests as the main window. This file only owns the window (place, size, focus, dragging); what it shows is
 * decided in `index.ts`.
 */

/** Route of the interface the window shows (see the renderer's `pages/deskAssistant`). */
export const DESK_ASSISTANT_ROUTE = '/desk-assistant';
/** Bridge event that tells the page its panel was closed from here. */
export const DESK_COLLAPSED_EVENT = 'desk-assistant:collapsed';
/** Bridge event that tells the page the ball stopped following the pointer without being dropped by the page. */
export const DESK_DRAG_ENDED_EVENT = 'desk-assistant:drag-ended';
/** How often the window follows the pointer while the ball is dragged. */
const DRAG_INTERVAL_MS = 16;
/** A drag that never reports its end (the page went away) stops by itself. */
const DRAG_MAX_MS = 60_000;
/**
 * The pointer rested this long during a drag: the ball is dropped where it is. The page's drop can get lost (the
 * button is released while the pointer is just outside the moving window); without this the ball stayed glued to
 * the pointer until DRAG_MAX_MS.
 */
export const DRAG_REST_MS = 3_000;
/**
 * Windows mouse messages of the ball's window that end a drag. The page alone cannot be trusted with the release:
 * when the button goes up while the pointer is just outside the moving window, the page never hears of it and even
 * believes the button is still held. The window's own messages carry the real button state, whatever the page
 * believes: a release, any new press, or a move with the left button no longer down all drop the ball.
 */
export const DRAG_DROP_MESSAGES = {
  mouseMove: 0x0200,
  leftDown: 0x0201,
  leftUp: 0x0202,
  rightDown: 0x0204,
  middleDown: 0x0207,
} as const;
/** In a mouse message's `wParam`: the left button is down. */
const MK_LBUTTON = 0x0001;
/**
 * The pointer is held at least this far inside the ball while it is dragged. The drag begins only once the page has
 * seen the pointer travel and has told the main process; in a quick fling the pointer is already beyond the ball by
 * then. Keeping it on the ball keeps the window's mouse messages (and the release, and a click) coming to the ball.
 */
const GRAB_MARGIN = 8;
/**
 * The panel lost the keyboard: this long later it is checked where the keyboard went. Another window of the desk
 * assistant (the conversation beside the panel) keeps it open; anything else (a click on the desktop, another
 * program, the main window) closes it, like a menu.
 */
export const FOCUS_LEFT_MS = 120;
/** The page says when it has drawn itself; a page that never does is reported. */
const READY_TIMEOUT_MS = 30_000;

type DeskWindowOptions = {
  /** The interface entry (file or dev-server URL, without the route); the packaged file when absent. */
  entry?: string;
  /** Where the user left the ball. */
  position?: Point;
  /** The ball was dropped at a new place (already inside a screen). */
  onMoved: (position: Point) => void;
  /** The size the user dragged the panel to last time (interface pixels). */
  panelSize?: Size | null;
  /** The user finished dragging the panel to a new size (`null`: back to the normal size). */
  onPanelResized?: (size: Size | null) => void;
};

let window: BrowserWindow | null = null;
let ready = false;
/** The ball's place on screen; the window is exactly this while collapsed. */
let ball: Rect = { x: 0, y: 0, width: 0, height: 0 };
/** Set while the panel is open: the corner of the window the ball keeps. */
let anchor: DeskAnchor | null = null;
let drag: {
  timer: NodeJS.Timeout;
  stop: NodeJS.Timeout;
  /** Where the pointer was last seen, and since when it rests there. */
  last: Point;
  restingSince: number;
} | null = null;
let moved: (position: Point) => void = () => {};
/** The panel size the user chose by dragging its edges (interface pixels); null: the normal size. */
let chosen: Size | null = null;
let resized: (size: Size | null) => void = () => {};
/** Other windows that belong to the open panel: focus moving to them does not close it. */
let companion: () => BrowserWindow | null = () => null;
let focusTimer: ReturnType<typeof setTimeout> | null = null;
/** The open panel: the expanded window's bounds and the ball's corner in it. */
export type DeskPanel = { bounds: Rect; anchor: DeskAnchor };
let panel: DeskPanel | null = null;
let panelListener: (panel: DeskPanel | null) => void = () => {};

/** The open panel, or null while only the ball is shown. */
export const deskPanel = (): DeskPanel | null => (alive() ? panel : null);

/**
 * Tells one listener whenever the panel opens, changes its place or size, or closes (`null`); the conversation
 * window stands beside the panel and follows it.
 */
export function onDeskPanelChange(listener: (panel: DeskPanel | null) => void): void {
  panelListener = listener;
}

function setPanel(next: DeskPanel | null): void {
  if (!next && !panel) return;
  panel = next;
  panelListener(next);
}
let screenWatched = false;

const alive = (): BrowserWindow | null => (window && !window.isDestroyed() ? window : null);
const workAreaOf = (rect: Rect): Rect => screen.getDisplayMatching(rect).workArea;
const ballSize = (): number => deskSizes(getZoomFactor()).ball;

/** The window, when the desk assistant is shown. */
export const deskWindow = (): BrowserWindow | null => alive();

/** Whether a request comes from the desk assistant's own page. */
export const isDeskWindowSender = (sender: Electron.WebContents): boolean => alive()?.webContents === sender;

/** Sends one bridge event to the desk assistant only (the main window and WebUI clients do not get it). */
export function sendToDeskWindow(name: string, data: unknown): void {
  const target = alive();
  if (!target || !ready || target.webContents.isDestroyed()) return;
  target.webContents.send(ADAPTER_BRIDGE_EVENT_KEY, JSON.stringify({ name, data }));
}

function applyBall(): void {
  const target = alive();
  if (!target) return;
  // The size goes along with every move: a frameless window moved alone can drift in size on scaled displays.
  target.setBounds(ball);
}

function stopDrag(): void {
  if (!drag) return;
  clearInterval(drag.timer);
  clearTimeout(drag.stop);
  drag = null;
  unwatchButtons();
}

const dropMessages = Object.values(DRAG_DROP_MESSAGES);

/** Reads a message parameter (a pointer-sized number) as delivered to `hookWindowMessage`. */
const wordOf = (value: unknown): number =>
  Buffer.isBuffer(value) && value.length >= 4 ? value.readUInt32LE(0) : Number(value) || 0;

/** While the ball is dragged on Windows, the window's own mouse messages say when the button is no longer down. */
function watchButtons(target: BrowserWindow): void {
  if (process.platform !== 'win32' || typeof target.hookWindowMessage !== 'function') return;
  for (const message of dropMessages)
    target.hookWindowMessage(message, (wParam: unknown) => {
      if (!drag) return;
      if (message === DRAG_DROP_MESSAGES.mouseMove && (wordOf(wParam) & MK_LBUTTON) !== 0) return;
      // Out of the window procedure first: the drop moves the window.
      setImmediate(dropBySelf);
    });
}

function unwatchButtons(): void {
  const target = alive();
  if (!target || process.platform !== 'win32' || typeof target.unhookWindowMessage !== 'function') return;
  for (const message of dropMessages) target.unhookWindowMessage(message);
}

/** Back to the ball alone. */
export function collapseDeskWindow(): void {
  const target = alive();
  if (!target) return;
  anchor = null;
  applyBall();
  // The ball must not take the keyboard away from the program the user works in.
  target.setFocusable(false);
  target.setSkipTaskbar(true);
  setPanel(null);
}

/**
 * Opens the panel around the ball; returns the corner the ball keeps, for the page's layout. Called again while
 * the panel is open it only changes the panel's height (`panelHeight`, interface pixels: what the content asks
 * for, within the limits of `panelHeightFor`); the ball's corner stays the same.
 */
export function expandDeskWindow(panelHeight?: number, focus = false): DeskAnchor {
  const target = alive();
  if (!target) throw new Error('The desk assistant is not shown.');
  stopDrag();
  const wasOpen = anchor !== null;
  const expanded = expandedBounds(ball, workAreaOf(ball), deskSizes(getZoomFactor(), panelHeight, chosen));
  anchor = expanded.anchor;
  target.setBounds(expanded.bounds);
  setPanel(expanded);
  if (wasOpen) return expanded.anchor;
  // The input boxes of the panel need the keyboard.
  target.setFocusable(true);
  target.setSkipTaskbar(true);
  // Opened by a click: the panel takes the keyboard, so a click anywhere else is noticed and closes it.
  if (focus) target.focus();
  return expanded.anchor;
}

/**
 * The user drags the panel's free edges or corner: the panel gets this size (interface pixels, within the limits),
 * the ball keeps its corner. `save` at the end of the drag remembers it; `null` goes back to the normal size.
 */
export function resizeDeskPanel(size: Size | null, save = false): void {
  chosen = size ? clampPanelSize(size) : null;
  if (anchor && alive()) expandDeskWindow();
  if (save) resized(chosen);
}

/** The panel size the user chose (interface pixels), or null for the normal size. */
export const deskPanelSize = (): Size | null => chosen;

/** Windows that belong to the open panel (the conversation beside it): moving the keyboard to them keeps it open. */
export function setDeskCompanion(find: () => BrowserWindow | null): void {
  companion = find;
}

/**
 * The panel or a window beside it lost the keyboard. A moment later, when the keyboard went to none of the desk
 * assistant's windows, the panel closes and the page is told.
 */
export function deskFocusLeft(): void {
  if (focusTimer) clearTimeout(focusTimer);
  focusTimer = setTimeout(() => {
    focusTimer = null;
    const target = alive();
    if (!target || !anchor || drag) return;
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && (focused === target || focused === companion())) return;
    collapseDeskWindow();
    sendToDeskWindow(DESK_COLLAPSED_EVENT, null);
  }, FOCUS_LEFT_MS);
  focusTimer.unref?.();
}

/** The press on the ball became a drag: the window follows the pointer until `endDeskDrag`. */
export function startDeskDrag(): void {
  const target = alive();
  if (!target || drag) return;
  if (anchor) collapseDeskWindow();
  const cursor = screen.getCursorScreenPoint();
  // Where on the ball it is held: where the pointer is, but never outside the ball (see GRAB_MARGIN).
  const margin = Math.min(GRAB_MARGIN, Math.floor(ball.width / 2));
  const hold = (offset: number, size: number): number => Math.min(Math.max(offset, margin), size - margin);
  const grab = { x: hold(cursor.x - ball.x, ball.width), y: hold(cursor.y - ball.y, ball.height) };
  const follow = (pointer: Point): void => {
    ball = { ...ball, x: pointer.x - grab.x, y: pointer.y - grab.y };
    applyBall();
  };
  const timer = setInterval(() => {
    if (!alive() || !drag) return stopDrag();
    const now = screen.getCursorScreenPoint();
    if (now.x !== drag.last.x || now.y !== drag.last.y) {
      drag.last = now;
      drag.restingSince = Date.now();
    } else if (Date.now() - drag.restingSince >= DRAG_REST_MS) {
      return dropBySelf();
    }
    follow(now);
  }, DRAG_INTERVAL_MS);
  drag = { timer, stop: setTimeout(dropBySelf, DRAG_MAX_MS), last: cursor, restingSince: Date.now() };
  // A pointer that is already off the ball gets the ball under it at once.
  if (grab.x !== cursor.x - ball.x || grab.y !== cursor.y - ball.y) follow(cursor);
  watchButtons(target);
}

/** The drag ends here, not by the page: the ball is dropped where it is and the page is told to let go too. */
function dropBySelf(): void {
  if (!drag) return;
  endDeskDrag();
  sendToDeskWindow(DESK_DRAG_ENDED_EVENT, null);
}

/** The ball was dropped: it is pulled fully onto the screen it is on, and the place is remembered. */
export function endDeskDrag(): void {
  if (!drag) return;
  stopDrag();
  refitDeskWindow(true);
}

/**
 * Keeps the ball visible and the right size: after a drag, a change of resolution or monitors, or a new zoom
 * factor. The place is remembered when it changed (or when `save` asks for it).
 */
export function refitDeskWindow(save = false): void {
  const target = alive();
  if (!target || drag) return;
  const size = ballSize();
  const position = resolveBallPosition(
    { x: ball.x, y: ball.y },
    workAreaOf({ ...ball, width: size, height: size }),
    size
  );
  const changed = position.x !== ball.x || position.y !== ball.y || size !== ball.width;
  if (!changed && !save) return;
  ball = { ...position, width: size, height: size };
  // An open panel closes: its place was worked out for the old screen.
  const wasOpen = anchor !== null;
  collapseDeskWindow();
  if (wasOpen) sendToDeskWindow(DESK_COLLAPSED_EVENT, null);
  moved({ x: ball.x, y: ball.y });
}

/** The page has drawn itself (with a transparent background): the window may be shown. */
export function showDeskWindow(): void {
  const target = alive();
  if (!target) return;
  ready = true;
  if (!target.isVisible()) target.showInactive();
  target.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'pop-up-menu');
}

/** Creates the window (hidden until its page reports ready). Does nothing when it already exists. */
export function createDeskWindow(options: DeskWindowOptions): BrowserWindow {
  const existing = alive();
  if (existing) return existing;
  moved = options.onMoved;
  resized = options.onPanelResized ?? (() => {});
  chosen = clampPanelSize(options.panelSize);
  ready = false;
  anchor = null;
  const size = ballSize();
  const primary = screen.getPrimaryDisplay().workArea;
  // The saved place decides the screen; a place no screen shows any more falls back to the nearest one.
  const wanted = options.position ? { ...options.position, width: size, height: size } : null;
  const position = resolveBallPosition(options.position, wanted ? workAreaOf(wanted) : primary, size);
  ball = { ...position, width: size, height: size };

  const created = new BrowserWindow({
    ...ball,
    frame: false,
    transparent: true,
    // Fully transparent: nothing is painted before the page draws the ball.
    backgroundColor: '#00000000',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    focusable: false,
    show: false,
    title: 'Workbarn',
    webPreferences: { preload: path.join(app.getAppPath(), 'out/preload/index.js') },
  });
  window = created;
  markSatelliteWindow(created);
  if (process.platform !== 'darwin') created.removeMenu();
  created.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'pop-up-menu');
  created.on('page-title-updated', (event) => event.preventDefault());
  created.on('blur', () => deskFocusLeft());
  created.webContents.once('did-finish-load', () => {
    if (!created.isDestroyed()) created.webContents.setZoomFactor(getZoomFactor());
  });
  const readyTimer = setTimeout(() => {
    if (!ready && !created.isDestroyed()) console.warn('[DeskAssistant] The page did not report ready.');
  }, READY_TIMEOUT_MS);
  readyTimer.unref?.();
  created.on('closed', () => {
    clearTimeout(readyTimer);
    if (window !== created) return;
    stopDrag();
    window = null;
    ready = false;
    anchor = null;
    setPanel(null);
  });
  // A page reload starts collapsed again.
  created.webContents.on('did-start-loading', () => {
    if (anchor && !created.isDestroyed()) collapseDeskWindow();
  });

  if (!screenWatched) {
    screenWatched = true;
    const refit = (): void => refitDeskWindow();
    screen.on('display-metrics-changed', refit);
    screen.on('display-added', refit);
    screen.on('display-removed', refit);
  }

  const base = options.entry ?? pathToFileURL(path.join(app.getAppPath(), 'out/renderer/index.html')).href;
  void created
    .loadURL(`${base}#${DESK_ASSISTANT_ROUTE}`)
    .catch((error: unknown) => console.warn('[DeskAssistant] window did not load:', error));
  return created;
}

/** Closes the window; nothing of it stays in memory. */
export function destroyDeskWindow(): void {
  stopDrag();
  const target = alive();
  window = null;
  ready = false;
  anchor = null;
  setPanel(null);
  if (target) target.destroy();
}
