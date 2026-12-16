import fs from 'node:fs';
import path from 'node:path';
import { app, Menu } from 'electron';
import type { BrowserWindow, WebContents } from 'electron';
import { ADAPTER_BRIDGE_EVENT_KEY } from '@/common/adapter/constant';
import {
  stripTaskMarker,
  type DeskAssistantState,
  type DeskOpenTarget,
  type InboxBackfillState,
  type InboxInsightsState,
  type InboxMessage,
  type InboxReminder,
  type InboxState,
  type PlatformAction,
} from '@/common/platformTypes';
import { onNotificationClick, showNotification } from '@process/bridge/notificationBridge';
import { onThemeChanged } from '@process/bridge/themeBridge';
import { isFollowed, onTaskLoopChange, readTurn, taskLoop, type TaskEntry } from '@process/startup/taskLoop';
import { ProcessConfig } from '@process/utils/initStorage';
import {
  buildDeskTasks,
  deskTaskState,
  isListed,
  pruneDismissed,
  recentUnread,
  reminderNotice,
  snippetOf,
  type DeskConversationMeta,
  type DeskDismissed,
} from './deskState';
import {
  closeConversationWindow,
  conversationWindow,
  conversationWindowReady,
  dismissConversation,
  followDeskPanel,
  isConversationWindowSender,
  onConversationBlur,
  openConversationId,
  prewarmConversationWindow,
  showConversation,
} from './deskConversationWindow';
import {
  collapseDeskWindow,
  createDeskWindow,
  DESK_COLLAPSED_EVENT,
  deskFocusLeft,
  deskPanel,
  deskWindow,
  destroyDeskWindow,
  endDeskDrag,
  expandDeskWindow,
  isDeskWindowSender,
  onDeskPanelChange,
  refitDeskWindow,
  resizeDeskPanel,
  sendToDeskWindow,
  setDeskCompanion,
  showDeskWindow,
  startDeskDrag,
} from './deskWindow';

/**
 * 桌面小助手 (desk assistant): a small ball that stays on top of the desktop and opens three panels: messages that
 * await a reply, conversations that wait for the user or just finished, and conversations that are running. This
 * file gathers what the panels show (from the task follow-up and the Messages module), pushes it to the window, and
 * serves the window's requests. The window itself is in `deskWindow.ts`, the rules in `deskState.ts`.
 */

export const DESK_ACTIONS: ReadonlySet<PlatformAction> = new Set<PlatformAction>([
  'deskAssistantState',
  'deskAssistantOpen',
  'deskAssistantWindow',
  'deskAssistantSend',
]);

/** Bridge events sent to one window only (see `ipcBridge.deskAssistant`). */
const STATE_EVENT = 'desk-assistant:state';
const ATTENTION_EVENT = 'desk-assistant:attention';
const NAVIGATE_EVENT = 'desk-assistant:navigate';
const THEME_EVENT = 'theme:changed';

/** Changes are gathered for this long before the window is told. */
const PUSH_DELAY_MS = 150;
/** Changes of the Messages module (a mailbox scan reports progress often) are gathered longer: the list is re-read. */
const MAIL_PUSH_DELAY_MS = 1000;
/** Slow refresh in case a push was missed (unread count, zoom, a backend that was not reachable). */
const FALLBACK_REFRESH_MS = 60_000;
/** Conversations looked up at the same time. */
const LOOKUPS = 4;

export type DeskAssistantDeps = {
  /** Where the dismissed items are remembered (a small JSON file). */
  stateFile: string;
  backendPort: () => number;
  /** The Messages list as stored: every row, and the count of unread messages that are not ads. */
  inbox: () => Pick<InboxState, 'messages' | 'unreadCount'>;
  /** Messages that await the user's reply, and the progress of the first scan of the mailboxes. */
  insights: () =>
    | Pick<InboxInsightsState, 'reminders' | 'backfill'>
    | Promise<Pick<InboxInsightsState, 'reminders' | 'backfill'>>;
  /** Name of the project a workspace folder belongs to, or ''. */
  projectName: (workspace: string) => string;
  t: (key: string, options?: Record<string, unknown>) => string;
};

type ConversationInfo = { name?: string; source?: string | null; extra?: Record<string, unknown> | null };
type CachedMeta = DeskConversationMeta & {
  /** The ledger entry's `updatedAt` this row was read for. */
  at: number;
};

let deps: DeskAssistantDeps | null = null;
let mainWindow: BrowserWindow | null = null;
/** Set once startup asked for the window, so a main window created again brings it back. */
let started = false;
let dismissed: DeskDismissed = {};
const metaCache = new Map<string, CachedMeta>();
/** The end of the reply that just ended a turn, until the conversation is looked up. */
const replies = new Map<string, { at: number; snippet: string }>();
let inbox: {
  reminders: InboxReminder[];
  unreadCount: number;
  unread: InboxMessage[];
  backfill?: InboxBackfillState;
} = { reminders: [], unreadCount: 0, unread: [] };
let pushTimer: NodeJS.Timeout | null = null;
let fallbackTimer: NodeJS.Timeout | null = null;
let inboxDirty = true;
let collecting: Promise<DeskAssistantState> | null = null;
let lastPushed = '';
/** Conversations on screen in the main window now, as its pages report them (`onScreen`). */
let onScreen: string[] = [];
/** Most conversations taken from one `onScreen` report. */
const ON_SCREEN_MAX = 20;

const url = (pathname: string): string => `http://127.0.0.1:${deps?.backendPort() ?? 0}${pathname}`;

/** `null` = conversation gone, `undefined` = backend unreachable. */
async function getConversation(conversationId: string): Promise<ConversationInfo | null | undefined> {
  const response = await fetch(url(`/api/conversations/${encodeURIComponent(conversationId)}`)).catch(
    (): undefined => undefined
  );
  if (!response) return undefined;
  if (response.status === 404) return null;
  if (!response.ok) return undefined;
  const body = (await response.json().catch((): undefined => undefined)) as
    | ({ data?: ConversationInfo } & ConversationInfo)
    | undefined;
  return body ? (body.data ?? body) : undefined;
}

/** The end of the conversation's last answer as one line; `undefined` when it could not be read. */
async function lastReply(conversationId: string): Promise<string | undefined> {
  const response = await fetch(url(`/api/conversations/${encodeURIComponent(conversationId)}/messages?limit=80`)).catch(
    (): undefined => undefined
  );
  if (!response?.ok) return undefined;
  const body = (await response.json().catch((): undefined => undefined)) as { data?: { items?: unknown } } | undefined;
  const items = body?.data?.items;
  if (!Array.isArray(items)) return undefined;
  return snippetOf(stripTaskMarker(readTurn(items as Array<Record<string, unknown>>).reply));
}

/** The chat about one message lives in that message's reminder, not in the task list. */
const isMessageChat = (conversation: ConversationInfo): boolean => {
  const key = conversation.extra?.workbarn_inbox;
  return typeof key === 'string' && key !== '' && key !== 'all';
};

function projectOf(conversation: ConversationInfo): string {
  const extra = conversation.extra ?? {};
  if (extra.workbarn_inbox === 'all') return deps?.t('desk.source.inbox') ?? '';
  if (typeof extra.workbarn_improvement === 'string' && extra.workbarn_improvement)
    return deps?.t('desk.source.improvement') ?? '';
  const workspace = typeof extra.workspace === 'string' ? extra.workspace : '';
  if (!workspace) return '';
  try {
    return deps?.projectName(workspace) ?? '';
  } catch {
    return '';
  }
}

/** Reads title, project and last answer of a listed conversation, unless that was done for this state already. */
async function loadMeta(entry: TaskEntry): Promise<void> {
  const id = entry.conversationId;
  const cached = metaCache.get(id);
  if (cached?.at === entry.updatedAt) return;
  const conversation = await getConversation(id);
  if (conversation === undefined) return;
  if (conversation === null) {
    metaCache.set(id, { title: '', project: '', snippet: '', hidden: true, at: entry.updatedAt });
    return;
  }
  const hidden = !isFollowed(conversation) || isMessageChat(conversation);
  let snippet = '';
  if (!hidden && deskTaskState(entry.state) !== 'running') {
    const known = replies.get(id);
    // The reply that just ended is known already; after a restart it is read from the conversation.
    const found = known?.at === entry.updatedAt ? known.snippet : await lastReply(id);
    if (found === undefined) return;
    snippet = found;
  }
  replies.delete(id);
  metaCache.set(id, {
    title: (conversation.name ?? '').trim(),
    project: projectOf(conversation),
    snippet,
    hidden,
    at: entry.updatedAt,
  });
}

async function refreshInbox(): Promise<void> {
  if (!deps) return;
  inboxDirty = false;
  // Each source keeps what it showed last when it cannot be read now.
  let { reminders, backfill, unreadCount, unread } = inbox;
  try {
    const insights = await deps.insights();
    reminders = insights.reminders;
    backfill = insights.backfill;
  } catch (error) {
    console.warn('[DeskAssistant] reminders unavailable:', error);
  }
  try {
    const list = deps.inbox();
    unreadCount = list.unreadCount;
    // A message with a reminder is listed there; it is not listed a second time as unread.
    unread = recentUnread(list.messages, new Set(reminders.map((reminder) => reminder.key)));
  } catch (error) {
    console.warn('[DeskAssistant] messages unavailable:', error);
  }
  inbox = { reminders, backfill, unreadCount, unread };
}

async function collectNow(): Promise<DeskAssistantState> {
  if (inboxDirty) await refreshInbox();
  const entries = taskLoop()?.list() ?? [];
  const now = Date.now();
  // The conversation shown in the conversation window stays listed while it is open there.
  const open = openConversationId();
  const listed = entries.filter((entry) => isListed(entry, dismissed, now, open));
  for (let index = 0; index < listed.length; index += LOOKUPS)
    await Promise.all(listed.slice(index, index + LOOKUPS).map((entry) => loadMeta(entry).catch((): void => {})));
  // Rows of conversations that left the ledger are not needed any more.
  const known = new Set(entries.map((entry) => entry.conversationId));
  for (const id of metaCache.keys()) if (!known.has(id)) metaCache.delete(id);
  return {
    tasks: buildDeskTasks(entries, (id) => metaCache.get(id), dismissed, now, open),
    reminders: inbox.reminders,
    unreadCount: inbox.unreadCount,
    unread: inbox.unread,
    ...(inbox.backfill ? { backfill: inbox.backfill } : {}),
    ...(open ? { openConversationId: open } : {}),
  };
}

/** What the desk assistant shows now. Calls made while one is under way share its result. */
function collect(): Promise<DeskAssistantState> {
  collecting ??= collectNow().finally(() => {
    collecting = null;
  });
  return collecting;
}

async function push(): Promise<void> {
  if (!deskWindow()) return;
  refitDeskWindow();
  const state = await collect();
  const text = JSON.stringify(state);
  if (text === lastPushed) return;
  lastPushed = text;
  sendToDeskWindow(STATE_EVENT, state);
}

/** Tells the window soon; `mail` also re-reads the reminders and the unread count. */
function schedule(mail = false): void {
  if (mail) inboxDirty = true;
  if (!deskWindow() || pushTimer) return;
  pushTimer = setTimeout(
    () => {
      pushTimer = null;
      void push().catch((error: unknown) => console.warn('[DeskAssistant] update failed:', error));
    },
    mail ? MAIL_PUSH_DELAY_MS : PUSH_DELAY_MS
  );
  pushTimer.unref?.();
}

function readDismissed(): DeskDismissed {
  if (!deps) return {};
  try {
    const value = JSON.parse(fs.readFileSync(deps.stateFile, 'utf8')) as { dismissed?: unknown };
    const rows = value.dismissed && typeof value.dismissed === 'object' ? (value.dismissed as DeskDismissed) : {};
    return Object.fromEntries(Object.entries(rows).filter(([, at]) => typeof at === 'number'));
  } catch {
    return {};
  }
}

function writeDismissed(): void {
  if (!deps) return;
  try {
    fs.mkdirSync(path.dirname(deps.stateFile), { recursive: true });
    const temporary = deps.stateFile + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ dismissed }, null, 2));
    fs.renameSync(temporary, deps.stateFile);
  } catch (error) {
    console.warn('[DeskAssistant] Failed to remember dismissed items:', error);
  }
}

/**
 * Takes a conversation's item off the list until its task changes again. `finishedOnly`: opening a conversation
 * counts as having seen a finished task, but one that still waits for the user stays until it is answered.
 */
function dismiss(conversationId: string, finishedOnly = false): void {
  const loop = taskLoop();
  const entry = loop?.status(conversationId);
  if (!entry) return;
  const state = deskTaskState(entry.state);
  if (state === 'running' || !state || (finishedOnly && state !== 'done')) return;
  // Already off the list since its last change: nothing to remember again.
  if ((dismissed[conversationId] ?? 0) >= entry.updatedAt) return;
  dismissed = pruneDismissed({ ...dismissed, [conversationId]: Date.now() }, loop?.list() ?? []);
  writeDismissed();
  schedule();
}

/** Whether the user is looking at the main window: shown, not minimized, and in front. */
function mainWindowInView(): boolean {
  const main = mainWindow;
  return Boolean(main && !main.isDestroyed() && main.isVisible() && !main.isMinimized() && main.isFocused());
}

/**
 * A finished conversation on screen in the main window while the user looks at it has been seen there: it leaves the
 * list, as when it is opened from the desk assistant. One that waits for the user stays until it is answered.
 */
function dismissSeen(): void {
  if (!onScreen.length || !mainWindowInView()) return;
  for (const conversationId of onScreen) dismiss(conversationId, true);
}

/** The main window's pages report which conversations they show (see `useDeskOnScreen`). */
function setOnScreen(value: unknown): void {
  onScreen = Array.isArray(value)
    ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(0, ON_SCREEN_MAX)
    : [];
  dismissSeen();
}

function openTarget(value: unknown): DeskOpenTarget {
  const target = (value ?? {}) as {
    kind?: unknown;
    conversationId?: unknown;
    key?: unknown;
    jobId?: unknown;
    appId?: unknown;
  };
  if (target.kind === 'conversation' && typeof target.conversationId === 'string' && target.conversationId)
    return { kind: 'conversation', conversationId: target.conversationId };
  if (target.kind === 'message' && typeof target.key === 'string' && target.key)
    return { kind: 'message', key: target.key };
  if (target.kind === 'inbox' || target.kind === 'home' || target.kind === 'newConversation')
    return { kind: target.kind };
  if (target.kind === 'cron' && typeof target.jobId === 'string' && target.jobId)
    return { kind: 'cron', jobId: target.jobId };
  if (target.kind === 'app' && typeof target.appId === 'string' && target.appId)
    return { kind: 'app', appId: target.appId };
  throw new Error('Invalid desk assistant target.');
}

/** Brings the main window up, maximized and in front, and sends it to the target (`home`: where it is). */
function open(target: DeskOpenTarget): void {
  const main = mainWindow;
  if (!main || main.isDestroyed()) throw new Error('The main window is not available.');
  if (main.isMinimized()) main.restore();
  main.show();
  if (!main.isMaximized()) main.maximize();
  main.moveTop();
  main.focus();
  if (target.kind !== 'home' && !main.webContents.isDestroyed())
    main.webContents.send(ADAPTER_BRIDGE_EVENT_KEY, JSON.stringify({ name: NAVIGATE_EVENT, data: target }));
  if (target.kind === 'conversation') dismiss(target.conversationId, true);
  // The conversation moves to the main window: its small window is not needed any more.
  if (target.kind === 'conversation' && target.conversationId === openConversationId()) closeConversation();
  if (deskWindow()) {
    collapseDeskWindow();
    sendToDeskWindow(DESK_COLLAPSED_EVENT, null);
  }
}

/** The interface entry the main window was loaded from (the dev server while developing). */
function interfaceEntry(): string | undefined {
  const current = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL().split('#')[0] : '';
  return /^(file|https?):/.test(current)
    ? current
    : (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) || undefined;
}

/** Tells the panel now which conversation is open (its row is marked, and the panel stays open meanwhile). */
function pushNow(): void {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = null;
  void push().catch((error: unknown) => console.warn('[DeskAssistant] update failed:', error));
}

/**
 * Shows a conversation in the conversation window, beside the open panel: a new window, or the open one switched to
 * this conversation. Opening a finished conversation there counts as having seen it; it stays listed while it is
 * open (see `isListed`).
 */
function openConversation(conversationId: string): void {
  if (!conversationId) throw new Error('No conversation to open.');
  showConversation(conversationId, {
    panel: deskPanel(),
    entry: interfaceEntry(),
    project: metaCache.get(conversationId)?.project,
    onClosed: pushNow,
  });
  dismiss(conversationId, true);
  pushNow();
}

/**
 * Closes the conversation; the panel goes back to closing by itself. Beside an open panel the window itself is kept,
 * hidden and empty, so the next click shows a conversation at once.
 */
function closeConversation(): void {
  // `onClosed` tells the panel.
  dismissConversation();
}

function showMenu(): void {
  const window = deskWindow();
  if (!window || !deps) return;
  const { t } = deps;
  Menu.buildFromTemplate([
    { label: t('desk.menu.open'), click: () => open({ kind: 'home' }) },
    { type: 'separator' },
    { label: t('desk.menu.hide'), click: () => void setDeskAssistantEnabled(false) },
  ]).popup({ window });
}

/**
 * Requests about the conversation window. They come from the panel (a click on a row) or from the conversation
 * window itself (its close button, a re-run that continues in another conversation). In a validation run
 * (WORKBARN_E2E_TEST=1) the ball is not shown, so the main window may ask too: that is how the window is opened there.
 */
function conversationRequest(op: string, payload: Record<string, unknown>, sender: WebContents): boolean {
  if (op !== 'openConversation' && op !== 'closeConversation' && op !== 'conversationReady') return false;
  const allowed =
    isDeskWindowSender(sender) || isConversationWindowSender(sender) || process.env.WORKBARN_E2E_TEST === '1';
  if (!allowed) throw new Error('Not a desk assistant window.');
  if (op === 'openConversation') openConversation(String(payload.conversationId ?? ''));
  else if (op === 'closeConversation') closeConversation();
  else if (isConversationWindowSender(sender))
    // The page says which conversation it has drawn ('' for none): the window is shown for the one asked for.
    conversationWindowReady(typeof payload.conversationId === 'string' ? payload.conversationId : '');
  return true;
}

function windowRequest(payload: Record<string, unknown>, sender: WebContents): unknown {
  if (conversationRequest(String(payload.op ?? ''), payload, sender)) return null;
  if (payload.op === 'onScreen') {
    // Only the main window says what is on its screen.
    if (!mainWindow || mainWindow.isDestroyed() || sender !== mainWindow.webContents)
      throw new Error('Not the main window.');
    setOnScreen(payload.conversationIds);
    return null;
  }
  // Only the desk assistant's own page moves or closes its window.
  if (!isDeskWindowSender(sender)) throw new Error('Not the desk assistant window.');
  switch (String(payload.op ?? '')) {
    case 'ready':
      showDeskWindow();
      return null;
    case 'expand':
      // `height`: how tall the panel's content would like it (the window keeps it within its limits).
      // `focus`: opened by a click, the panel takes the keyboard (and closes when it goes elsewhere).
      return {
        anchor: expandDeskWindow(
          typeof payload.height === 'number' ? payload.height : undefined,
          payload.focus === true
        ),
      };
    case 'resize':
      // The user drags the panel's edge or corner (`done` at the end of the drag); `reset` goes back to normal.
      resizeDeskPanel(
        payload.reset === true ? null : { width: Number(payload.width), height: Number(payload.height) },
        payload.done === true || payload.reset === true
      );
      return null;
    case 'collapse':
      collapseDeskWindow();
      return null;
    case 'dragStart':
      startDeskDrag();
      return null;
    case 'dragEnd':
      endDeskDrag();
      return null;
    case 'menu':
      showMenu();
      return null;
    case 'hide':
      return setDeskAssistantEnabled(false).then((): null => null);
    case 'dismiss':
      dismiss(String(payload.conversationId ?? ''));
      return null;
    default:
      throw new Error('Unknown desk assistant window request.');
  }
}

/** Serves the `deskAssistant*` requests of Workbarn's pages (see `DESK_ACTIONS`). */
export async function handleDeskRequest(
  action: PlatformAction,
  payload: Record<string, unknown>,
  sender: WebContents
): Promise<unknown> {
  if (action === 'deskAssistantState') {
    inboxDirty = true;
    const state = await collect();
    if (isDeskWindowSender(sender)) lastPushed = JSON.stringify(state);
    return state;
  }
  if (action === 'deskAssistantOpen') {
    open(openTarget(payload.target));
    return null;
  }
  if (action === 'deskAssistantWindow') return windowRequest(payload, sender);
  // Messages are sent by the desk assistant's page itself, through the same path as the chat's send box (so memory
  // and the mail confirmation apply unchanged); there is nothing to send from here.
  throw new Error('The desk assistant sends messages from its own window.');
}

function stopTimers(): void {
  if (pushTimer) clearTimeout(pushTimer);
  if (fallbackTimer) clearInterval(fallbackTimer);
  pushTimer = null;
  fallbackTimer = null;
}

function show(position?: { x: number; y: number }, panelSize?: { width: number; height: number }): void {
  if (deskWindow() || !mainWindow || mainWindow.isDestroyed()) return;
  lastPushed = '';
  const window = createDeskWindow({
    // The same interface entry as the main window.
    entry: interfaceEntry(),
    position,
    panelSize,
    onMoved: (place) =>
      void ProcessConfig.set('deskAssistant.position', place).catch((error: unknown) =>
        console.warn('[DeskAssistant] Failed to remember the position:', error)
      ),
    onPanelResized: (size) =>
      void ProcessConfig.set('deskAssistant.panelSize', size ?? undefined).catch((error: unknown) =>
        console.warn('[DeskAssistant] Failed to remember the panel size:', error)
      ),
  });
  window.once('closed', () => {
    stopTimers();
    // Without its panel the conversation window has no place.
    closeConversationWindow();
  });
  fallbackTimer = setInterval(() => schedule(true), FALLBACK_REFRESH_MS);
  fallbackTimer.unref?.();
}

/** Whether the desk assistant is switched on (it is unless the user switched it off). */
export async function getDeskAssistantEnabled(): Promise<boolean> {
  return (await ProcessConfig.get('deskAssistant.enabled')) !== false;
}

/** The setting 「显示桌面小助手」: remembers it, and shows or closes the window now. */
export async function setDeskAssistantEnabled(enabled: boolean): Promise<void> {
  await ProcessConfig.set('deskAssistant.enabled', enabled);
  if (!enabled) {
    closeConversationWindow();
    destroyDeskWindow();
    stopTimers();
    return;
  }
  started = true;
  show(await ProcessConfig.get('deskAssistant.position'), await ProcessConfig.get('deskAssistant.panelSize'));
}

/** Shows the desk assistant at startup when it is switched on. Not in validation runs. */
export async function startDeskAssistant(): Promise<void> {
  if (process.env.WORKBARN_E2E_TEST === '1') return;
  started = true;
  if (!(await getDeskAssistantEnabled())) return;
  show(await ProcessConfig.get('deskAssistant.position'), await ProcessConfig.get('deskAssistant.panelSize'));
}

/** Closes the desk assistant when Workbarn quits. */
export function destroyDeskAssistant(): void {
  started = false;
  closeConversationWindow();
  destroyDeskWindow();
  stopTimers();
}

/**
 * The main window the desk assistant opens. When that window is really closed the desk assistant goes too, so it
 * never keeps Workbarn alive on its own; a main window created again (macOS) brings it back.
 */
export function setDeskAssistantMainWindow(window: BrowserWindow): void {
  mainWindow = window;
  onScreen = [];
  // Coming back to Workbarn: a finished conversation on its screen is seen now.
  window.on('focus', () => {
    if (mainWindow === window) dismissSeen();
  });
  window.once('closed', () => {
    if (mainWindow !== window) return;
    mainWindow = null;
    closeConversationWindow();
    destroyDeskWindow();
    stopTimers();
  });
  if (started && !deskWindow()) void startDeskAssistant().catch((): void => {});
}

/** Reminders reached their next reminder time: one notification for all of them, and the ball asks for attention. */
export function notifyRemindersDue(due: InboxReminder[]): void {
  if (!deps || !due.length) return;
  const notice = reminderNotice(due, deps.t);
  if (notice)
    void showNotification({ ...notice, route: '/inbox' }).catch((error: unknown) =>
      console.warn('[DeskAssistant] reminder notification failed:', error)
    );
  sendToDeskWindow(ATTENTION_EVENT, { reason: 'reminder', count: due.length });
  schedule(true);
}

/** The Messages module changed (new mail, reminders): the window is told soon. */
export function notifyDeskInboxChanged(): void {
  schedule(true);
}

/** Connects the desk assistant to its sources. Called once, when the bridges are set up. */
export function initDeskAssistant(dependencies: DeskAssistantDeps): void {
  deps = dependencies;
  dismissed = readDismissed();
  onTaskLoopChange((turn) => {
    if (turn) {
      const entry = taskLoop()?.status(turn.conversationId);
      if (entry) replies.set(turn.conversationId, { at: entry.updatedAt, snippet: snippetOf(turn.reply) });
    }
    // A conversation that finishes while the user watches it in the main window is seen already.
    dismissSeen();
    schedule();
  });
  // Opening a finished conversation from its Windows notification counts as having seen it.
  onNotificationClick(({ conversation_id }) => {
    if (conversation_id) dismiss(conversation_id, true);
  });
  // The window is not one of the bridge's windows (it would get every chat stream): the theme is passed on by hand.
  onThemeChanged((theme) => sendToDeskWindow(THEME_EVENT, theme));
  // The conversation window stands beside the panel: it moves with it, hides with it and comes back with it.
  // A click outside the panel and the conversation beside it closes the panel, like a menu.
  setDeskCompanion(conversationWindow);
  onConversationBlur(deskFocusLeft);
  onDeskPanelChange((panel) => {
    followDeskPanel(panel);
    // A click on a row should show its conversation at once: the window is made ready while the panel is open.
    if (panel) prewarmConversationWindow(panel, interfaceEntry());
  });
}
