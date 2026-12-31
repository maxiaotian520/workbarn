/**
 * The interface's line to Workbarn's in-app browser in the main process: requests, events, which engine is in
 * use, and two small stores every browser frame shares.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { BrowserEngine, BrowserEvent } from './types';

/** One request to the browser (`workbarnAPI.request('browser', { op, … })`). */
export async function browserRequest<T = unknown>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
  const api = window.workbarnAPI;
  if (!api) throw new Error('The in-app browser is not available here.');
  return (await api.request('browser', { ...payload, op })) as T;
}

/** Listens to browser events (tab lists, activity, notices); returns the unsubscribe function. */
export function onBrowserEvent(listener: (event: BrowserEvent) => void): () => void {
  const subscribe = window.workbarnAPI?.onBrowserEvent;
  if (!subscribe) return () => undefined;
  return subscribe((event) => {
    if (event && typeof event === 'object' && 'type' in event) listener(event as BrowserEvent);
  });
}

type Store<T> = { get: () => T; set: (value: T) => void; subscribe: (listener: () => void) => () => void };

function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of Array.from(listeners)) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const engineStore = createStore<BrowserEngine | undefined>(undefined);
let engineRequest: Promise<BrowserEngine> | undefined;

/**
 * Which browser this Workbarn runs: `native` (pages owned by the main process) or `legacy` (webview tags).
 * Without the desktop bridge (WebUI, tests) it is `legacy` at once.
 */
export function loadBrowserEngine(): Promise<BrowserEngine> {
  const known = engineStore.get();
  if (known) return Promise.resolve(known);
  const api = typeof window === 'undefined' ? undefined : window.workbarnAPI;
  if (!api?.request || !api.onBrowserEvent) {
    engineStore.set('legacy');
    return Promise.resolve('legacy');
  }
  engineRequest ??= api
    .request('browser', { op: 'config' })
    .then(
      (answer): BrowserEngine => ((answer as { engine?: unknown } | null)?.engine === 'native' ? 'native' : 'legacy'),
      (): BrowserEngine => 'legacy'
    )
    .then((engine) => {
      engineStore.set(engine);
      return engine;
    });
  return engineRequest;
}

/** The engine if it is known already (it is asked for as soon as this module loads). */
export function browserEngineNow(): BrowserEngine | undefined {
  if (!engineStore.get()) void loadBrowserEngine();
  return engineStore.get();
}

const subscribeEngine = (listener: () => void): (() => void) => {
  void loadBrowserEngine();
  return engineStore.subscribe(listener);
};

/** The engine in use; `undefined` for the moment it takes to ask the main process. */
export function useBrowserEngine(): BrowserEngine | undefined {
  return useSyncExternalStore(subscribeEngine, engineStore.get, engineStore.get);
}

/** For tests: forget the engine, so the next question asks again. */
export function resetBrowserEngine(): void {
  engineRequest = undefined;
  engineStore.set(undefined);
}

/**
 * "Open this address in the browser" from anywhere in the interface (a link in a reply, the + of the preview panel).
 * The request waits until the browser panel of the current conversation is on screen and takes it into its group.
 */
type OpenRequest = { url?: string };
const waitingOpens: OpenRequest[] = [];
let openTaker: ((request: OpenRequest) => void) | null = null;

export function requestBrowserOpen(url?: string): void {
  const request: OpenRequest = { url: url?.trim() || undefined };
  if (openTaker) openTaker(request);
  else waitingOpens.push(request);
}

export function takeBrowserOpens(taker: (request: OpenRequest) => void): () => void {
  openTaker = taker;
  for (const request of waitingOpens.splice(0)) taker(request);
  return () => {
    if (openTaker === taker) openTaker = null;
  };
}

/**
 * The conversation the user is looking at right now, on pages where the address does not say it (Messages, apps).
 * Its id is its browser tab group: the agent of that conversation works in the same group.
 */
const viewedStore = createStore<string | null>(null);

export function noteViewedConversation(id: string): () => void {
  viewedStore.set(id);
  return () => {
    if (viewedStore.get() === id) viewedStore.set(null);
  };
}

export function useViewedConversation(): string | null {
  return useSyncExternalStore(viewedStore.subscribe, viewedStore.get, viewedStore.get);
}

/**
 * The tab group the preview panel shows on the page at `pathname`: a conversation, or a group chat opened on its own
 * page. Null elsewhere (Messages and apps have browser panels of their own).
 */
export function previewGroupOnScreen(pathname: string): string | null {
  return conversationOfPath(pathname) ?? (pathname.startsWith('/team/') ? viewedStore.get() : null);
}

/** The conversation id in an app address (`/conversation/<id>`), if it is one. */
export function conversationOfPath(pathname: string): string | null {
  const match = /^\/conversation\/([^/?#]+)/.exec(pathname);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * A conversation whose agent was switched (or a turn rerun in place) continues in parts with ids of their own, and
 * an agent's browser tools report the id of its part. The main process is told which ids belong together, so all
 * parts work in — and the panel shows — one tab group, the root's.
 */
export function linkConversationParts(root: string, parts: string[]): void {
  if (!root || !parts.length) return;
  void loadBrowserEngine()
    .then((engine) => (engine === 'native' ? browserRequest('group.alias', { root, parts }) : undefined))
    .catch((): undefined => undefined);
}

/**
 * A group chat shares one tab group, the one of its conversation (`root`): every member's agent reports a conversation
 * id of its own, so without this the panel would show an empty group while the members' pages are open out of sight.
 * Each member still works on tabs of its own. Returns the shared group once the main process has linked it.
 */
export function useGroupChatBrowser(root: string | undefined, memberIds: string[]): string | null {
  const [group, setGroup] = useState<string | null>(null);
  const key = memberIds.filter(Boolean).join(',');
  useEffect(() => {
    if (!root || !key) return undefined;
    let stale = false;
    void loadBrowserEngine()
      .then((engine) =>
        engine === 'native'
          ? browserRequest<{ group?: string }>('group.alias', { root, parts: key.split(','), members: true })
          : undefined
      )
      .then((answer) => {
        if (!stale) setGroup(answer?.group || root);
      })
      .catch((): undefined => undefined);
    return () => {
      stale = true;
    };
  }, [root, key]);
  return group;
}

const CLAIM_EVERY_MS = 3000;
const lastClaim = new Map<string, number>();

/**
 * A browser tool call was seen running in a conversation. Some CLIs start the browser launcher without the
 * conversation id; the main process uses this to recognise whose launcher the running call belongs to.
 */
export function claimBrowserCaller(conversationId: string): void {
  const now = Date.now();
  if (!conversationId || now - (lastClaim.get(conversationId) ?? 0) < CLAIM_EVERY_MS) return;
  lastClaim.set(conversationId, now);
  void loadBrowserEngine()
    .then((engine) => (engine === 'native' ? browserRequest('group.claim', { conversationId }) : undefined))
    .catch((): undefined => undefined);
}

/** What already brought a browser panel up in this app run (kept while pages mount and unmount). */
const shownFor = new Set<string>();

/** For tests: forget what was shown. */
export function resetBrowserReveal(): void {
  shownFor.clear();
}

/**
 * Calls `onReveal` when Workbarn's own browser should come up by itself on a page with its own browser panel
 * (Messages, the improvement workbench). Same rule as the preview panel of the chat window, for `groupId` only:
 * - an agent handed a page to the user (sign in, solve a check) and waits: once per request;
 * - an agent starts working in the browser: once per conversation and app run. After that the panel is the user's:
 *   closing it does not stop the agent, and the agent's later operations never bring it back.
 * Agents of other conversations never open the panel here.
 */
export function useBrowserReveal(engine: BrowserEngine | undefined, groupId: string, onReveal: () => void): void {
  const latest = useRef(onReveal);
  latest.current = onReveal;
  useEffect(() => {
    if (engine !== 'native') return undefined;
    return onBrowserEvent((event) => {
      let key: string | undefined;
      if (event.type === 'tabs' && event.groupId === groupId) {
        key = event.tabs
          .map((tab) => tab.attention && `ask:${tab.attention.id}`)
          .find((ask) => ask && !shownFor.has(ask));
      } else if (event.type === 'activity' && event.entry.groupId === groupId) {
        const { actor, status } = event.entry;
        if (actor === 'agent' && status === 'running') key = `work:${groupId}`;
      }
      if (!key || shownFor.has(key)) return;
      shownFor.add(key);
      latest.current();
    });
  }, [engine, groupId]);
}

// Asked once at start, so the first "open in browser" already knows where to go.
if (typeof window !== 'undefined') void loadBrowserEngine();
