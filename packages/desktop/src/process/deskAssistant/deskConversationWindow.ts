import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, screen } from 'electron';
import { ADAPTER_BRIDGE_EVENT_KEY } from '@/common/adapter/constant';
import { initMainAdapterWithWindow } from '@/common/adapter/main';
import { markSatelliteWindow } from '@process/services/workbarn/workspace/browser/host/frameWindows';
import { getZoomFactor } from '@process/utils/zoom';
import {
  conversationBounds,
  conversationBoundsAlone,
  conversationSizes,
  deskSizes,
  panelRectOf,
  type ConversationSide,
  type DeskAnchor,
  type Rect,
} from './deskGeometry';

/**
 * The desk assistant's conversation window: one conversation, opened beside the panel by a click on its row, so it
 * can be talked to without opening Workbarn's main window. Like the ball's window it loads Workbarn's own
 * interface on a route of its own (the page embeds the normal chat). There is at most one; another conversation
 * replaces the one shown.
 *
 * A click must show it at once, and loading the interface takes about a second. So the window is made ready ahead of
 * time: whenever the panel opens, a hidden window loads the page without a conversation (`prewarmConversationWindow`),
 * and a click only tells that page which conversation to show. The spare window does not stay for long: it is
 * destroyed a minute after the panel closed (`WARM_IDLE_MS`), and with the desk assistant.
 *
 * Unlike the ball's window it is one of the bridge's windows (`initMainAdapterWithWindow`): the chat uses a few
 * requests whose answers come back over the bridge (the file picker of the attach button, the theme). The chat's
 * streams do not come that way; they arrive over the page's own connection to the backend.
 */

/** Route of the page the window shows (see the renderer's `pages/deskAssistant/conversation`). */
export const DESK_CONVERSATION_ROUTE = '/desk-conversation';
/**
 * Bridge event that tells the page which conversation to show now, and on which side of the panel it stands. An
 * empty id: none (the window is hidden and kept ready for the next one).
 */
export const CONVERSATION_SHOW_EVENT = 'desk-conversation:show';
/** A window without a conversation is destroyed this long after the panel closed. */
export const WARM_IDLE_MS = 60_000;

/** The open panel the window stands beside: the desk assistant's expanded window and the ball's corner in it. */
export type DeskPanelPlace = { bounds: Rect; anchor: DeskAnchor };

type ShowOptions = {
  /** The open panel; null when there is none (the window then stands in the corner of the screen). */
  panel: DeskPanelPlace | null;
  /** The interface entry (file or dev-server URL, without the route); the packaged file when absent. */
  entry?: string;
  /** The conversation's project, for the window's head. */
  project?: string;
  /** Called when the conversation is not open any more (closed by the user, or the window was destroyed). */
  onClosed: () => void;
};

let window: BrowserWindow | null = null;
/** The page runs: it can be told which conversation to show. */
let ready = false;
/** The conversation open; kept while the window is hidden with the panel. Null: the window is only kept ready. */
let current: string | null = null;
/** The conversation the page says it has drawn ('' for none); the window is shown only for the one asked for. */
let drawn: string | null = null;
let project = '';
let side: ConversationSide = 'left';
/** Hidden together with the panel (collapsed, or the ball is being dragged); shown again when the panel opens. */
let parked = false;
/** Take the keyboard when the window shows: the user just asked for this conversation. */
let focusOnShow = false;
/** Told once when the conversation is not open any more, however that came. */
let closedListener: (() => void) | null = null;
/** The panel is open: the window is kept ready beside it. */
let panelOpen = false;
/** Told when the window loses the keyboard (the panel closes when it went to no window of the desk assistant). */
let blurListener: () => void = () => {};

/** Listens for the window losing the keyboard. */
export function onConversationBlur(listener: () => void): void {
  blurListener = listener;
}
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function stopIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

/** No conversation is open any more: tells whoever opened it, once. */
function endConversation(): void {
  current = null;
  parked = false;
  focusOnShow = false;
  const notify = closedListener;
  closedListener = null;
  notify?.();
}

/** Forgets the window and tells whoever opened its conversation, once. */
function forget(): void {
  window = null;
  ready = false;
  drawn = null;
  stopIdleTimer();
  endConversation();
}

const alive = (): BrowserWindow | null => (window && !window.isDestroyed() ? window : null);

/** The window: showing a conversation, or only kept ready. */
export const conversationWindow = (): BrowserWindow | null => alive();

/** The conversation the window shows (also while it is hidden with the panel); null when none is open. */
export const openConversationId = (): string | null => (alive() ? current : null);

/** Whether a request comes from the conversation window's own page. */
export const isConversationWindowSender = (sender: Electron.WebContents): boolean => alive()?.webContents === sender;

function place(panel: DeskPanelPlace | null): Rect {
  const zoom = getZoomFactor();
  const sizes = conversationSizes(zoom);
  const placed = panel
    ? conversationBounds(
        panelRectOf(panel.bounds, panel.anchor, deskSizes(zoom)),
        panel.anchor,
        screen.getDisplayMatching(panel.bounds).workArea,
        sizes
      )
    : conversationBoundsAlone(screen.getPrimaryDisplay().workArea, sizes);
  side = placed.side;
  return placed.bounds;
}

function tellPage(): void {
  const target = alive();
  if (!target || !ready || target.webContents.isDestroyed()) return;
  target.webContents.send(
    ADAPTER_BRIDGE_EVENT_KEY,
    JSON.stringify({ name: CONVERSATION_SHOW_EVENT, data: { conversationId: current ?? '', side, project } })
  );
}

function reveal(): void {
  const target = alive();
  // Only with the conversation asked for on the page: never an empty window, never the one shown before.
  if (!target || !ready || parked || !current || drawn !== current) return;
  if (focusOnShow) {
    focusOnShow = false;
    target.show();
    target.focus();
  } else if (!target.isVisible()) target.showInactive();
  target.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'pop-up-menu');
  target.moveTop();
}

/** Creates the hidden window and loads the page: with the conversation asked for, or with none. */
function create(bounds: Rect, entry: string | undefined): void {
  ready = false;
  drawn = null;
  const created = new BrowserWindow({
    ...bounds,
    frame: false,
    transparent: true,
    // Fully transparent: nothing is painted before the page draws itself.
    backgroundColor: '#00000000',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    // It is typed into: unlike the ball it takes the keyboard.
    focusable: true,
    show: false,
    title: 'Workbarn',
    webPreferences: {
      preload: path.join(app.getAppPath(), 'out/preload/index.js'),
      // The page works while the window is hidden (it draws the conversation before the window is shown): a hidden
      // page would otherwise run its timers only about once a second.
      backgroundThrottling: false,
    },
  });
  window = created;
  // Never "the main window" for dialogs and window controls.
  markSatelliteWindow(created);
  initMainAdapterWithWindow(created);
  if (process.platform !== 'darwin') created.removeMenu();
  created.setAlwaysOnTop(true, process.platform === 'darwin' ? 'floating' : 'pop-up-menu');
  created.on('page-title-updated', (event) => event.preventDefault());
  created.on('blur', () => blurListener());
  created.webContents.once('did-finish-load', () => {
    if (!created.isDestroyed()) created.webContents.setZoomFactor(getZoomFactor());
  });
  created.on('closed', () => {
    if (window === created) forget();
  });
  const base = entry ?? pathToFileURL(path.join(app.getAppPath(), 'out/renderer/index.html')).href;
  const query = new URLSearchParams({ side, project }).toString();
  const route = current ? `${DESK_CONVERSATION_ROUTE}/${encodeURIComponent(current)}` : DESK_CONVERSATION_ROUTE;
  void created
    .loadURL(`${base}#${route}?${query}`)
    .catch((error: unknown) => console.warn('[DeskAssistant] conversation window did not load:', error));
}

/**
 * Shows a conversation: in the window that is there (kept ready, or showing another conversation), or in a new one.
 * The window appears once its page has drawn that conversation (`conversationWindowReady`).
 */
export function showConversation(conversationId: string, options: ShowOptions): void {
  stopIdleTimer();
  current = conversationId;
  project = options.project ?? '';
  parked = false;
  focusOnShow = true;
  closedListener = options.onClosed;
  const bounds = place(options.panel);
  const existing = alive();
  if (!existing) {
    create(bounds, options.entry);
    return;
  }
  existing.setBounds(bounds);
  tellPage();
  reveal();
}

/**
 * Makes the window ready before it is asked for: hidden, with the page loaded and no conversation. Called when the
 * panel opens, so that the click on a row that follows only has to show it.
 */
export function prewarmConversationWindow(panel: DeskPanelPlace | null, entry?: string): void {
  if (alive()) return;
  project = '';
  create(place(panel), entry);
}

/**
 * The page has drawn a conversation (`shown`; '' when it shows none). The window is shown when that is the one asked
 * for; when another one was asked for meanwhile (or the first one, of a window kept ready), the page is told.
 */
export function conversationWindowReady(shown = ''): void {
  if (!alive()) return;
  ready = true;
  drawn = shown;
  if (shown !== (current ?? '')) tellPage();
  reveal();
}

/**
 * The panel opened, moved or closed. Open: the window stands beside it again (and is shown if it was hidden with
 * it). Closed (`null`): the window is hidden with it, but keeps its conversation for when the panel opens again.
 */
export function followDeskPanel(panel: DeskPanelPlace | null): void {
  panelOpen = Boolean(panel);
  stopIdleTimer();
  const target = alive();
  if (!target) return;
  if (!panel) {
    if (!current) {
      // Only kept ready: not for long once the panel is closed.
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (!current && !panelOpen) closeConversationWindow();
      }, WARM_IDLE_MS);
      idleTimer.unref?.();
      return;
    }
    parked = true;
    if (target.isVisible()) target.hide();
    return;
  }
  if (!current) return;
  const before = side;
  target.setBounds(place(panel));
  if (side !== before) tellPage();
  parked = false;
  reveal();
}

/**
 * The user closed the conversation. Beside an open panel the window is only hidden and emptied, ready for the next
 * click; without a panel it is destroyed.
 */
export function dismissConversation(): void {
  const target = alive();
  if (!target) return;
  if (!panelOpen || !ready) {
    closeConversationWindow();
    return;
  }
  if (target.isVisible()) target.hide();
  endConversation();
  project = '';
  tellPage();
}

/** Destroys the conversation window; nothing of it stays in memory. */
export function closeConversationWindow(): void {
  const target = alive();
  if (!target) return;
  target.destroy();
  // Whether or not the window reported its end already.
  if (window === target) forget();
}
