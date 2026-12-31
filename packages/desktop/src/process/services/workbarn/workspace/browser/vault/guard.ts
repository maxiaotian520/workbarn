/**
 * Keeps agents away from a page while a real password is in it.
 *
 *  - tainted: an agent ran a script in the tab's current document (`browser_eval`). Such a document may hold a
 *    listener the agent left behind, so it is reloaded before a real password goes into it.
 *  - locked: a real password is in the page (the vault typed it, or the user is typing one). Every call of an agent
 *    that works on that tab is refused until the password is gone, the page is left, or the limit is reached.
 *  - holding: after the limit, a password the user typed may still sit in the page. Scripts stay refused there
 *    until the page says that no password field holds a value any more.
 *
 * All of it is per tab and per document: a navigation of the main frame starts from a clean state.
 */

import type { BrowserCoreApi, TabId, ToolCall } from '../types';

export const LOCK_LIMIT_MS = 90_000;
export const LOCKED_MESSAGE = 'A sign-in is in progress on this tab; try again in a few seconds.';
export const HOLDING_MESSAGE =
  'This page holds a password the user typed, so scripts cannot run in it. Finish or leave the sign-in first ' +
  '(browser_navigate to another address, or reload).';

/** Tools that run agent-written code inside the page. */
const SCRIPT_TOOLS = new Set(['browser_eval']);
/** Tools that neither run in a tab's page nor read from it. */
const FREE_TOOLS = new Set(['browser_tabs', 'browser_request', 'browser_saved_logins']);

export type LockReason = 'fill' | 'user';
type Lock = { reason: LockReason; site: string; timer: ReturnType<typeof setTimeout> };
type TabState = {
  tainted: boolean;
  /** The document shows a password field. */
  form: boolean;
  /** A real password (typed by the user or by the vault) is in the document. */
  secret: boolean;
  lock?: Lock;
  /** The lock of this document was already announced. */
  announced: boolean;
};

export type GuardDeps = {
  core: Pick<BrowserCoreApi, 'tab' | 'currentTab' | 'notice' | 'navigate'>;
  /** A lock ended; `timeout` means the password may still be in the page. */
  unlocked(tabId: TabId, reason: LockReason, why: 'cleared' | 'left' | 'timeout' | 'done'): void;
};

export class LoginGuard {
  private readonly tabs = new Map<TabId, TabState>();

  constructor(private readonly deps: GuardDeps) {}

  private state(tabId: TabId): TabState {
    let state = this.tabs.get(tabId);
    if (!state) {
      state = { tainted: false, form: false, secret: false, announced: false };
      this.tabs.set(tabId, state);
    }
    return state;
  }

  /** An agent script ran (or is about to run) in the tab's current document. */
  taint(tabId: TabId): void {
    this.state(tabId).tainted = true;
  }

  isTainted(tabId: TabId): boolean {
    return this.tabs.get(tabId)?.tainted ?? false;
  }

  isLocked(tabId: TabId): boolean {
    return !!this.tabs.get(tabId)?.lock;
  }

  /** A real password is (as far as the page told) still in the tab's document. */
  hasSecret(tabId: TabId): boolean {
    return this.tabs.get(tabId)?.secret ?? false;
  }

  /** The current document shows a password field. */
  hasForm(tabId: TabId): boolean {
    return this.tabs.get(tabId)?.form ?? false;
  }

  /** The main frame shows a new document: whatever an agent left in the old one is gone. */
  navigated(tabId: TabId): void {
    const state = this.tabs.get(tabId);
    if (!state) return;
    state.tainted = false;
    state.form = false;
    state.secret = false;
    state.announced = false;
    this.unlock(tabId, 'left');
  }

  /** What the page script says about password fields in the document. */
  pageState(tabId: TabId, form: boolean, held: boolean): void {
    const state = this.state(tabId);
    state.form = form;
    if (held) return;
    state.secret = false;
    // A sign-in the vault is doing ends its own lock; the page's word only ends the user's.
    if (state.lock?.reason === 'user') this.unlock(tabId, 'cleared');
  }

  /** A real password is in the document, whoever may act on the tab (a value the server put into the page). */
  secret(tabId: TabId): void {
    this.state(tabId).secret = true;
  }

  /** A real password is in the page from now on. `quiet`: this sign-in was announced already. */
  lock(tabId: TabId, reason: LockReason, site: string, quiet = false): void {
    const state = this.state(tabId);
    state.secret = true;
    if (state.lock) return;
    state.lock = { reason, site, timer: setTimeout(() => this.unlock(tabId, 'timeout'), LOCK_LIMIT_MS) };
    // The user's typing is announced once per document; a sign-in of the vault once per sign-in (its caller knows).
    if (quiet || (reason === 'user' && state.announced)) return;
    state.announced = true;
    const tab = this.deps.core.tab(tabId);
    if (tab)
      this.deps.core.notice({ groupId: tab.groupId, tabId, level: 'info', code: 'vault.locked', params: { site } });
  }

  unlock(tabId: TabId, why: 'cleared' | 'left' | 'timeout' | 'done'): void {
    const state = this.tabs.get(tabId);
    const lock = state?.lock;
    if (!state || !lock) return;
    clearTimeout(lock.timer);
    state.lock = undefined;
    this.deps.unlocked(tabId, lock.reason, why);
  }

  /** The tab a call works on: the one it names, else the current tab of the caller's group. */
  private target(call: ToolCall): TabId | undefined {
    const named = typeof call.args.tab === 'string' ? call.args.tab.trim() : '';
    return named ? this.deps.core.tab(named)?.id : this.deps.core.currentTab(call.groupId, call.worker)?.id;
  }

  /** Asked before every agent tool call. A string refuses the call. */
  check(call: ToolCall): string | undefined {
    if (FREE_TOOLS.has(call.tool)) return undefined;
    const tabId = this.target(call);
    if (!tabId) return undefined;
    const state = this.state(tabId);
    if (state.lock) return LOCKED_MESSAGE;
    if (SCRIPT_TOOLS.has(call.tool)) {
      if (state.secret) return HOLDING_MESSAGE;
      state.tainted = true;
      return undefined;
    }
    // The user is about to type a password into this page: a document an agent scripted is reloaded first. The
    // reload is queued on the tab ahead of the call, so the user is shown the fresh page.
    if (call.tool === 'browser_ask_user' && state.tainted && (call.args.kind === 'login' || state.form)) {
      state.tainted = false;
      void this.deps.core.navigate(tabId, { type: 'reload' }, 'agent').catch((): undefined => undefined);
    }
    return undefined;
  }

  forget(tabId: TabId): void {
    clearTimeout(this.tabs.get(tabId)?.lock?.timer);
    this.tabs.delete(tabId);
  }
}
