/**
 * What the interface sees of Workbarn's in-app browser. The pages themselves are native views of the main process;
 * these are the shapes it sends (kept in step with `process/services/workbarn/workspace/browser/types.ts` — the
 * interface may not import from the main process).
 */

export type BrowserEngine = 'native' | 'legacy';

/** The user's own tab group; every other group id is a conversation id (or `anon:<id>`). */
export const BROWSER_USER_GROUP = 'user';

/** Notice code the host sends when a group moves out to / back from its own window; never shown as text. */
export const FRAME_NOTICE = 'frame.changed';

export type BrowserActor = 'agent' | 'user';

export type BrowserPlacement =
  | { kind: 'parked' }
  | { kind: 'panel'; windowId: number }
  | { kind: 'window'; windowId: number };

export type BrowserAttentionKind = 'login' | 'captcha' | 'confirm' | 'other' | 'certificate';

export type BrowserTab = {
  id: string;
  groupId: string;
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Pages start muted; the user turns the sound on per tab. */
  muted: boolean;
  /** The page is playing sound (heard or not). */
  audible: boolean;
  openerId?: string;
  createdAt: number;
  lastUsedAt: number;
  asleep: boolean;
  active: boolean;
  busy?: { actor: BrowserActor; label: string };
  attention?: { id: string; prompt: string; kind: BrowserAttentionKind };
  placement: BrowserPlacement;
};

export type BrowserActivity = {
  id: string;
  at: number;
  tabId: string;
  groupId: string;
  actor: BrowserActor;
  tool: string;
  summary: string;
  status: 'running' | 'ok' | 'failed';
  error?: string;
  ms?: number;
};

export type BrowserNoticeEvent = {
  type: 'notice';
  groupId: string;
  tabId?: string;
  level: 'info' | 'warn';
  code: string;
  params?: Record<string, string>;
};

export type BrowserEvent =
  | { type: 'tabs'; groupId: string; tabs: BrowserTab[] }
  | { type: 'activity'; entry: BrowserActivity }
  | BrowserNoticeEvent;

export type BrowserNavigation = 'back' | 'forward' | 'reload' | 'stop' | 'url';

/** Answer of `tabs.list`. */
export type BrowserGroupState = {
  tabs: BrowserTab[];
  /** The group is out in its own browser window. */
  poppedOut: boolean;
  /** The other groups that have tabs, with how many. */
  otherGroups: Record<string, number>;
};

/** Answer of `panel.show`. */
export type BrowserPanelStatus = { shown: boolean; poppedOut: boolean };
