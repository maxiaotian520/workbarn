/**
 * Contracts of Workbarn's in-app browser. The parts (core, engine, tools, host, vault) only meet here.
 *
 * Design in one paragraph: every tab is ONE page (a `WebContentsView` owned by the main process). The embedded
 * panel and a standalone browser window are only frames around it, so moving a tab between them never reloads it;
 * a tab on no frame is parked and keeps working. Tabs belong to groups (one per conversation, plus the user's own).
 * Control commands of the user and of agents enter through the core, which queues them per tab (different tabs run
 * at the same time) and records them as activity. Tab state has one source — the page — and reaches the UI, the
 * agent tools and the log as events. Agents get structured data by default; pixels only on request.
 */

import type { BrowserWindow, WebContents, WebContentsView } from 'electron';

export type Actor = 'agent' | 'user';
export type TabId = string;
/** One agent among several in a tab group: the conversation id of a group chat's member. */
export type WorkerId = string;
/**
 * A conversation id, `USER_GROUP`, or the id of an agent connection whose conversation is not known yet: `new:<key>`
 * (a conversation being created) or `anon:<id>` (a launcher that was told nothing).
 */
export type GroupId = string;
export const USER_GROUP = 'user';
export const ANON_GROUP_PREFIX = 'anon:';
/** The key a new conversation's launcher is given before the conversation has an id (see `sessionServer.ts`). */
export const NEW_GROUP_PREFIX = 'new:';

/** Which engine serves the `workbarn-browser` tools. `legacy` keeps the old webview + chrome-devtools-mcp path. */
export type BrowserEngineMode = 'native' | 'legacy';

export type Rect = { x: number; y: number; width: number; height: number };

/** Where a tab's page is shown right now. */
export type Placement = { kind: 'parked' } | { kind: 'panel'; windowId: number } | { kind: 'window'; windowId: number };

/** `certificate`: a device on the local network uses its own certificate; only the browser asks this, never an agent. */
export type AttentionKind = 'login' | 'captcha' | 'confirm' | 'other' | 'certificate';

export type TabInfo = {
  id: TabId;
  groupId: GroupId;
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Every page starts muted; the user can turn the sound on for one tab. */
  muted: boolean;
  /** The page is playing sound (whether or not it is muted). */
  audible: boolean;
  /** The member of a group chat that works in the tab (see `core/memberTabs.ts`); unset for every other tab. */
  worker?: WorkerId;
  /** The tab that opened this one (a popup, e.g. "Sign in with Google"). */
  openerId?: TabId;
  createdAt: number;
  lastUsedAt: number;
  /** Discarded to save memory; it loads again on next use. */
  asleep: boolean;
  /** The current tab of its group. */
  active: boolean;
  /** An operation is running on the tab. */
  busy?: { actor: Actor; label: string };
  /** An agent handed the page to the user (`browser_ask_user`) and waits. */
  attention?: { id: string; prompt: string; kind: AttentionKind };
  placement: Placement;
};

export type ActivityEntry = {
  id: string;
  at: number;
  tabId: TabId;
  groupId: GroupId;
  actor: Actor;
  /** Tool or command name, e.g. `browser_act`, `navigate`. */
  tool: string;
  /** One short line for the user, e.g. `click "Sign in"`. Never contains secrets. */
  summary: string;
  status: 'running' | 'ok' | 'failed';
  error?: string;
  ms?: number;
};

export type BrowserEvent =
  /** The full tab list of one group, sent after any change to it. */
  | { type: 'tabs'; groupId: GroupId; tabs: TabInfo[] }
  | { type: 'activity'; entry: ActivityEntry }
  /** A short message for the browser chrome; `code` is an i18n key suffix, `params` its values. */
  | {
      type: 'notice';
      groupId: GroupId;
      tabId?: TabId;
      level: 'info' | 'warn';
      code: string;
      params?: Record<string, string>;
    };

export type NavigateAction = { type: 'url'; url: string } | { type: 'back' | 'forward' | 'reload' | 'stop' };

/** Sends one Chrome DevTools Protocol command to a tab's page. */
export type CdpSend = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>;

/** Lets another part (the vault) install itself on every page without knowing the engine. */
export type PageHook = {
  name: string;
  /** Called once per tab when its page is ready for commands, and again after a sleeping tab wakes. */
  attach(context: PageHookContext): Promise<void> | void;
};
export type PageHookContext = {
  tabId: TabId;
  tab: () => TabInfo | undefined;
  send: CdpSend;
  /** Protocol events of this page; returns the unsubscribe function. */
  onEvent(listener: (method: string, params: unknown) => void): () => void;
  webContents: WebContents;
};

/** The page of one tab as the tools use it. Owned and extended by the engine (`engine/`). */
export type PageEngineBase = {
  tabId: TabId;
  send: CdpSend;
  webContents: WebContents;
};

export type RunMeta = { actor: Actor; tool: string; summary: string };

/** The one manager of tabs. Everything that changes a tab goes through it. */
export type BrowserCoreApi<Page extends PageEngineBase = PageEngineBase> = {
  groups(): GroupId[];
  tabs(groupId?: GroupId): TabInfo[];
  tab(tabId: TabId): TabInfo | undefined;
  /** The tab on screen. */
  activeTab(groupId: GroupId): TabInfo | undefined;
  /** The tab a call without a tab id works on: the tab on screen, or `worker`'s own in a group chat. */
  currentTab(groupId: GroupId, worker?: WorkerId): TabInfo | undefined;
  /**
   * `currentTab` for a call that starts now, opened if there is none. In a group chat it stays `worker`'s tab from
   * then on, and `navigate` (another address is about to be opened) never takes over a page someone else works in.
   */
  workTab(groupId: GroupId, worker?: WorkerId, navigate?: boolean): Promise<TabInfo>;
  openTab(
    groupId: GroupId,
    options?: { url?: string; activate?: boolean; openerId?: TabId; actor?: Actor; worker?: WorkerId }
  ): Promise<TabInfo>;
  closeTab(tabId: TabId, actor?: Actor): Promise<void>;
  closeGroup(groupId: GroupId): Promise<void>;
  /** Shows the tab. For `worker` it becomes its own tab, and is shown unless the user is needed on another page. */
  activateTab(tabId: TabId, worker?: WorkerId): void;
  /** Turns the sound of a tab off or on (the user's choice; pages start muted). */
  setMuted(tabId: TabId, muted: boolean): TabInfo;
  /**
   * Moves every tab of `from` into `to` (an anonymous agent connection turned out to be conversation `to`, or `from`
   * is a member of its group chat: then the tabs stay the tabs of `worker`).
   */
  adoptGroup(from: GroupId, to: GroupId, worker?: WorkerId): void;
  navigate(tabId: TabId, action: NavigateAction, actor?: Actor): Promise<TabInfo>;
  /**
   * Runs one operation on a tab: queued behind the tab's other operations (other tabs are not blocked), shown as
   * `busy`, and recorded as one activity entry. A sleeping tab wakes first.
   */
  run<T>(tabId: TabId, meta: RunMeta, operation: (page: Page) => Promise<T>): Promise<T>;
  /** Hands the page to the user and waits until they say they are done (or cancel, or `timeoutMs` passes). */
  ask(
    tabId: TabId,
    request: { prompt: string; kind: AttentionKind; timeoutMs?: number }
  ): Promise<'done' | 'cancelled' | 'timeout'>;
  resolveAsk(tabId: TabId, attentionId: string, outcome: 'done' | 'cancelled'): void;
  activity(groupId?: GroupId, limit?: number): ActivityEntry[];
  notice(event: Omit<Extract<BrowserEvent, { type: 'notice' }>, 'type'>): void;
  on(listener: (event: BrowserEvent) => void): () => void;
  addPageHook(hook: PageHook): void;
  /** For the host only: the native view of a tab, and where the host put it. */
  view(tabId: TabId): WebContentsView | undefined;
  setPlacement(tabId: TabId, placement: Placement): void;
  dispose(): Promise<void>;
};

/** Puts pages into frames: the embedded panel of a window, a standalone browser window, or the parking window. */
export type BrowserHostApi = {
  /** The panel of `window` shows this tab at these bounds (CSS pixels of the window); `null` hides the panel. */
  showInPanel(window: BrowserWindow, tabId: TabId | null, bounds?: Rect): void;
  /** Moves the tab into its own browser window / back into the panel it came from. Never reloads the page. */
  popOut(tabId: TabId): void;
  popIn(tabId: TabId): void;
  dispose(): void;
};

/** One request of the renderer (`workbarnAPI.request('browser', { op, … })`). */
export type IpcHandler = (payload: Record<string, unknown>, sender: WebContents) => unknown;
export type IpcHandlers = Record<string, IpcHandler>;

/** `worker`: which member of a group chat calls; unset for a conversation with one agent. */
export type ToolContext = { groupId: GroupId; worker?: WorkerId };
export type ToolResult = {
  text: string;
  images?: Array<{ data: string; mimeType: string }>;
  isError?: boolean;
};
export type ToolDef = {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  inputSchema: Record<string, unknown>;
  handler(args: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
};

/** Removes secrets (saved and just-typed passwords) from anything that is about to be returned to an agent. */
export type SecretScrubber = { scrub(text: string): string };

/** At-rest protection of the vault file; production uses Electron safeStorage (DPAPI on Windows). */
export type VaultSealer = { seal(plain: Buffer): Buffer; unseal(sealed: Buffer): Buffer };

export type VaultApi = SecretScrubber & {
  hook: PageHook;
  tools(): ToolDef[];
  ipc(): IpcHandlers;
  /**
   * Asked before every agent tool call (the vault's own tools included). A string refuses the call with that
   * reason — a sign-in is in progress on the tab, so nothing of the agent may run in that page until it is over.
   * The vault also learns from these calls which pages an agent has run its own script in.
   */
  guard?(call: ToolCall): string | undefined;
};
export type ToolCall = { tool: string; args: Record<string, unknown>; groupId: GroupId; worker?: WorkerId };

export type BrowserMcpEndpoint = { url: string; token: string; close(): Promise<void> };
