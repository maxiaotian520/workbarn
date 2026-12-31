/**
 * The one manager of the browser's tabs. A tab is a page owned by the main process; tabs belong to groups (one per
 * conversation, plus the user's own). Operations on one tab run one after the other, different tabs run at the same
 * time; every operation is shown as `busy` and recorded as activity. Tabs nobody used for a while are put to sleep
 * (the page is destroyed, the address kept) and load again on next use. Popups become child tabs of the same group.
 *
 * The core does not know where a page is shown: frames (panel, window, parking window) are the host's business,
 * which gets the native view through `view()` and reports back through `setPlacement()`.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { DownloadItem, WebContents, WebContentsView } from 'electron';
import { normalizeUrl } from '../engine/format';
import { sessionRequest, type PageEngine } from '../engine/PageEngine';
import type { RequestOptions, RequestResult } from '../engine/types';
import { say } from '../tools/phrases';
import type {
  ActivityEntry,
  Actor,
  AttentionKind,
  BrowserCoreApi,
  BrowserEvent,
  GroupId,
  NavigateAction,
  PageHook,
  Placement,
  RunMeta,
  TabId,
  TabInfo,
  WorkerId,
} from '../types';
import { MemberTabs } from './memberTabs';
import { ActivityLog } from './ActivityLog';
import {
  bareHost,
  CertTrustStore,
  judgeCertificate,
  shortFingerprint,
  type CertificateVerdict,
  type HostLookup,
  type TrustedCertificate,
} from './certTrust';
import { electronPlatform, type CorePlatform } from './platform';

export type BrowserCoreOptions = {
  dataDir: string;
  /** Stand-in for Electron in tests. */
  platform?: CorePlatform;
  /** A parked tab nobody used for this long goes to sleep. */
  sleepAfterMs?: number;
  /** More awake tabs than this: the least recently used parked ones go to sleep early. */
  maxAwakeTabs?: number;
  sweepEveryMs?: number;
  maxTabsPerGroup?: number;
  now?: () => number;
  /** Certificates of local network devices the user trusted; without it they are only remembered in memory. */
  certificates?: CertTrustStore;
  /** Stand-in for DNS in tests. */
  lookupHost?: HostLookup;
};

export type DownloadRequest = {
  /** Download this address; without it, `trigger` must start the download (e.g. click a link). */
  url?: string;
  trigger?: () => Promise<unknown>;
  dir?: string;
  filename?: string;
  timeoutMs?: number;
};
export type DownloadResult = { path: string; bytes: number; mimeType: string; url: string };

/** The core with the page engine's type and the extras the tools need. */
export type BrowserCore = BrowserCoreApi<PageEngine> & {
  /** Wakes a sleeping tab (loads its page again). `activateTab` and `run` do this on their own. */
  wake(tabId: TabId): Promise<void>;
  /** Records an operation that needs no page (a direct HTTP request) as activity of the group. */
  record<T>(groupId: GroupId, meta: RunMeta, operation: () => Promise<T>): Promise<T>;
  /** An HTTP request with the browser's sign-in state; needs no tab. */
  request(groupId: GroupId, meta: RunMeta, options: RequestOptions): Promise<RequestResult>;
  /** Saves a download of the tab to `dir` (default `<dataDir>/downloads`) and resolves when it is complete. */
  download(tabId: TabId, request: DownloadRequest): Promise<DownloadResult>;
  readonly downloadsDir: string;
  /** The certificates of local network devices the user chose to open anyway. */
  certificates(): TrustedCertificate[];
  /** The device is asked about again on its next visit. */
  forgetCertificate(host: string, fingerprint: string): boolean;
};

const DEFAULT_SLEEP_AFTER_MS = 30 * 60_000;
const DEFAULT_MAX_AWAKE_TABS = 12;
/** A tab used this recently is never put to sleep just because there are many tabs. */
const RECENT_USE_MS = 2 * 60_000;
const DEFAULT_SWEEP_MS = 60_000;
const DEFAULT_MAX_TABS_PER_GROUP = 40;
const DEFAULT_ASK_TIMEOUT_MS = 5 * 60_000;
const MAX_ASK_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;
const WAKE_LOAD_TIMEOUT_MS = 20_000;
const CERTIFICATE_ASK_TIMEOUT_MS = 10 * 60_000;

type Attention = {
  id: string;
  prompt: string;
  kind: AttentionKind;
  settle: (outcome: 'done' | 'cancelled' | 'timeout') => void;
};
type DownloadWaiter = {
  dir: string;
  filename?: string;
  resolve: (result: DownloadResult) => void;
  reject: (error: Error) => void;
};
type Tab = {
  id: TabId;
  groupId: GroupId;
  worker?: WorkerId;
  openerId?: TabId;
  createdAt: number;
  lastUsedAt: number;
  url: string;
  title: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Pages start muted; only the user turns the sound on, per tab. Kept across sleep. */
  muted: boolean;
  /** The page is playing sound (heard or not). */
  audible: boolean;
  asleep: boolean;
  closed: boolean;
  placement: Placement;
  busy?: { actor: Actor; label: string };
  attention?: Attention;
  view?: WebContentsView;
  engine?: PageEngine;
  /** Resolves when the engine is connected and the page hooks are installed. */
  ready?: Promise<void>;
  waking?: Promise<void>;
  queue: Promise<unknown>;
  pending: number;
  downloads: DownloadWaiter[];
  /** What the browser made of the last certificate error of the page itself (see
avigate). */
  certCheck?: Promise<CertificateVerdict>;
  /** host|fingerprint the user is being asked about on this tab. */
  certAsk?: string;
};
type Group = { tabs: TabId[]; active?: TabId };

const noop = (): undefined => undefined;
const SAFE_NAME = /[<>:"/\\|?*]/g;
const controlFree = (name: string): string => [...name].filter((char) => char.charCodeAt(0) >= 32).join('');

const hostOf = (url: string): string => {
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url;
  }
};

/** A file name that is free in `dir`: `report.pdf`, `report (1).pdf`, … */
export function freeFilePath(dir: string, name: string, exists: (file: string) => boolean = fs.existsSync): string {
  const clean = controlFree(name).replace(SAFE_NAME, '_').replace(/^\.+/, '').trim().slice(0, 180) || 'download';
  const extension = path.extname(clean);
  const stem = clean.slice(0, clean.length - extension.length);
  let candidate = path.join(dir, clean);
  for (let index = 1; exists(candidate); index += 1) candidate = path.join(dir, `${stem} (${index})${extension}`);
  return candidate;
}

export function createBrowserCore(options: BrowserCoreOptions): BrowserCore {
  const platform = options.platform ?? electronPlatform();
  const now = options.now ?? Date.now;
  const sleepAfterMs = options.sleepAfterMs ?? DEFAULT_SLEEP_AFTER_MS;
  const maxAwakeTabs = options.maxAwakeTabs ?? DEFAULT_MAX_AWAKE_TABS;
  const maxTabsPerGroup = options.maxTabsPerGroup ?? DEFAULT_MAX_TABS_PER_GROUP;
  const downloadsDir = path.join(options.dataDir, 'downloads');

  const tabs = new Map<TabId, Tab>();
  const groups = new Map<GroupId, Group>();
  const onScreen = (groupId: GroupId): Tab | undefined => tabs.get(groups.get(groupId)?.active ?? '');
  const members = new MemberTabs<Tab>({ tab: (id) => tabs.get(id), onScreen, now });
  const listeners = new Set<(event: BrowserEvent) => void>();
  const hooks: PageHook[] = [];
  const activity = new ActivityLog(undefined, now);
  let tabSequence = 0;
  let attentionSequence = 0;
  let disposed = false;
  let stopDownloads: (() => void) | undefined;
  const certificates = options.certificates ?? new CertTrustStore();
  const shareTrust = (): void =>
    platform.trustCertificates?.((host, fingerprint) => certificates.has(host, fingerprint));
  shareTrust();

  const emit = (event: BrowserEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch (error) {
        console.warn('[Browser] event listener failed:', (error as Error)?.message);
      }
    }
  };

  const info = (tab: Tab): TabInfo => ({
    id: tab.id,
    groupId: tab.groupId,
    url: tab.url,
    title: tab.title,
    ...(tab.favicon ? { favicon: tab.favicon } : {}),
    loading: tab.loading,
    canGoBack: tab.canGoBack,
    canGoForward: tab.canGoForward,
    muted: tab.muted,
    audible: tab.audible,
    ...(tab.worker ? { worker: tab.worker } : {}),
    ...(tab.openerId ? { openerId: tab.openerId } : {}),
    createdAt: tab.createdAt,
    lastUsedAt: tab.lastUsedAt,
    asleep: tab.asleep,
    active: groups.get(tab.groupId)?.active === tab.id,
    ...(tab.busy ? { busy: { ...tab.busy } } : {}),
    ...(tab.attention
      ? { attention: { id: tab.attention.id, prompt: tab.attention.prompt, kind: tab.attention.kind } }
      : {}),
    placement: tab.placement,
  });

  const groupTabs = (groupId: GroupId): TabInfo[] =>
    (groups.get(groupId)?.tabs ?? []).flatMap((id) => {
      const tab = tabs.get(id);
      return tab ? [info(tab)] : [];
    });

  const emitTabs = (groupId: GroupId): void => emit({ type: 'tabs', groupId, tabs: groupTabs(groupId) });
  const emitActivity = (entry: ActivityEntry): void => emit({ type: 'activity', entry: { ...entry } });

  const must = (tabId: TabId): Tab => {
    const tab = tabs.get(tabId);
    if (!tab || tab.closed) throw new Error(`There is no tab ${tabId}. Call browser_tabs to list the open tabs.`);
    return tab;
  };

  const groupOf = (groupId: GroupId): Group => {
    let group = groups.get(groupId);
    if (!group) {
      group = { tabs: [] };
      groups.set(groupId, group);
    }
    return group;
  };

  /** Script dialogs are answered automatically while an agent works or nobody can see the page. */
  const syncDialogMode = (tab: Tab): void => {
    if (!tab.engine) return;
    const parked = tab.placement.kind === 'parked';
    tab.engine.dialogMode = tab.busy?.actor === 'agent' || parked ? 'auto' : 'user';
    tab.engine.setParked(parked);
  };

  const syncState = (tab: Tab): boolean => {
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed()) return false;
    // While a sleeping tab wakes, its new page is still the blank one: the tab keeps its own address until it has loaded.
    const blank = !contents.getURL() || contents.getURL() === 'about:blank';
    const url = (tab.waking && blank ? tab.url : contents.getURL()) || tab.url;
    const title = (tab.waking && blank ? tab.title : contents.getTitle()) || tab.title;
    const loading = contents.isLoading();
    const canGoBack = contents.navigationHistory.canGoBack();
    const canGoForward = contents.navigationHistory.canGoForward();
    const changed =
      url !== tab.url ||
      title !== tab.title ||
      loading !== tab.loading ||
      canGoBack !== tab.canGoBack ||
      canGoForward !== tab.canGoForward;
    Object.assign(tab, { url, title, loading, canGoBack, canGoForward });
    return changed;
  };

  const attachHook = async (tab: Tab, hook: PageHook): Promise<void> => {
    const engine = tab.engine;
    if (!engine) return;
    try {
      await hook.attach({
        tabId: tab.id,
        tab: () => (tab.closed ? undefined : info(tab)),
        send: engine.send,
        onEvent: (listener) =>
          engine.cdp.on((method, params, sessionId) => (sessionId ? undefined : listener(method, params))),
        webContents: engine.webContents,
      });
    } catch (error) {
      console.warn(`[Browser] page hook "${hook.name}" failed on ${tab.id}:`, (error as Error)?.message);
    }
  };

  /** Gives the tab a page: creates (or adopts) the view, follows its state, connects the engine and the hooks. */
  const mount = (tab: Tab, adopt?: WebContents): void => {
    stopDownloads ??= platform.onDownload(onDownload);
    const view = platform.createView(adopt);
    const contents = view.webContents;
    tab.view = view;
    tab.asleep = false;
    // Before the page can make a sound: an agent may open a video while nobody is watching.
    contents.setAudioMuted(tab.muted);
    tab.audible = false;
    const refresh = (): void => {
      if (tab.view !== view || tab.closed) return;
      if (syncState(tab)) emitTabs(tab.groupId);
    };
    for (const name of [
      'did-start-loading',
      'did-stop-loading',
      'did-navigate',
      'did-navigate-in-page',
      'page-title-updated',
    ] as const)
      contents.on(name as 'did-stop-loading', refresh);
    contents.on('audio-state-changed', () => {
      if (tab.view !== view || tab.closed) return;
      const audible = contents.isCurrentlyAudible();
      if (audible === tab.audible) return;
      tab.audible = audible;
      emitTabs(tab.groupId);
    });
    contents.on('page-favicon-updated', (_event, favicons) => {
      if (tab.view !== view || tab.closed || !favicons[0] || tab.favicon === favicons[0]) return;
      tab.favicon = favicons[0];
      emitTabs(tab.groupId);
    });
    contents.on('render-process-gone', () => {
      // A crashed page is treated like a sleeping one: it loads again on next use.
      if (tab.view === view && !tab.closed) discard(tab);
    });
    contents.on('certificate-error', (event, url, _error, certificate, callback, isMainFrame) => {
      // Without this Chromium refuses at once; with it the answer may come a moment later (DNS of the host).
      event.preventDefault();
      const fingerprint = certificate?.fingerprint ?? '';
      const issuer = certificate?.issuerName || undefined;
      const check = judgeCertificate(certificates, { url, fingerprint, issuer, isMainFrame }, options.lookupHost);
      if (isMainFrame) tab.certCheck = check;
      // Electron 45 brings the whole app down (access violation in the main process) when this callback runs before
      // the event has returned to it, and a verdict that is known at once arrives in a microtask, which is before.
      // Measured on 45.8.2 with an ad frame whose certificate had expired: at once or in a microtask crashes, on a
      // later turn of the event loop does not. So the answer always waits for the next turn.
      const answer = (trusted: boolean): void => {
        setImmediate(() => {
          try {
            callback(trusted);
          } catch {
            // The request is gone (its page closed in between): nothing is left to answer.
          }
        });
      };
      void check.then(
        (verdict) => {
          answer(verdict === 'trusted');
          if (verdict === 'ask' && tab.view === view && !tab.closed) askToTrust(tab, url, fingerprint, issuer);
        },
        () => answer(false)
      );
    });
    contents.once('destroyed', () => {
      // The page closed itself (window.close() of a popup) or was destroyed from outside.
      if (tab.view === view && !tab.closed) void closeTab(tab.id).catch(noop);
    });
    contents.setWindowOpenHandler(({ url }) => {
      if (tab.closed || (url && url !== 'about:blank' && !normalizeUrl(url, 'agent'))) return { action: 'deny' };
      if ((groups.get(tab.groupId)?.tabs.length ?? 0) >= maxTabsPerGroup) return { action: 'deny' };
      return {
        action: 'allow',
        createWindow: (popup) => {
          const child = createTab(tab.groupId, tab.id);
          mount(child, (popup as { webContents: WebContents }).webContents);
          child.worker = tab.worker;
          const group = groupOf(tab.groupId);
          if (!child.worker || group.active === tab.id || members.mayShow(tab.groupId, child.id, child.worker))
            group.active = child.id;
          members.follow(tab.id, child.id);
          emitTabs(tab.groupId);
          return child.view?.webContents ?? (popup as { webContents: WebContents }).webContents;
        },
      };
    });
    const engine = platform.createEngine(tab.id, contents);
    tab.engine = engine;
    syncDialogMode(tab);
    tab.ready = (async () => {
      await engine.attach({ fresh: !adopt });
      for (const hook of hooks) await attachHook(tab, hook);
    })();
    tab.ready.catch((error: unknown) =>
      console.warn(`[Browser] ${tab.id} did not connect:`, (error as Error)?.message)
    );
    syncState(tab);
  };

  /** Destroys the tab's page but keeps the tab (address, title, place in the list). */
  const discard = (tab: Tab): void => {
    const view = tab.view;
    const engine = tab.engine;
    if (!view) return;
    syncState(tab);
    tab.asleep = true;
    tab.loading = false;
    // Announced first, while the view still exists, so the host can take it out of its frame.
    emitTabs(tab.groupId);
    tab.view = undefined;
    tab.engine = undefined;
    tab.ready = undefined;
    engine?.detach();
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
  };

  const wakeTab = (tab: Tab): Promise<void> => {
    if (!tab.asleep) return tab.ready ?? Promise.resolve();
    tab.waking ??= (async () => {
      try {
        const address = tab.url;
        mount(tab);
        tab.placement = { kind: 'parked' };
        emitTabs(tab.groupId);
        await tab.ready;
        if (address && address !== 'about:blank')
          await tab.engine?.navigate({ type: 'url', url: address }, WAKE_LOAD_TIMEOUT_MS);
      } finally {
        tab.waking = undefined;
      }
    })();
    return tab.waking;
  };

  const awake = async (tab: Tab): Promise<PageEngine> => {
    await wakeTab(tab);
    await tab.ready;
    if (tab.closed || !tab.engine) throw new Error(`Tab ${tab.id} was closed.`);
    if (!tab.engine.cdp.attached) await tab.engine.attach();
    return tab.engine;
  };

  const createTab = (groupId: GroupId, openerId?: TabId): Tab => {
    const time = now();
    const tab: Tab = {
      id: `t${++tabSequence}`,
      groupId,
      openerId,
      createdAt: time,
      lastUsedAt: time,
      url: '',
      title: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      muted: true,
      audible: false,
      asleep: false,
      closed: false,
      placement: { kind: 'parked' },
      queue: Promise.resolve(),
      pending: 0,
      downloads: [],
    };
    tabs.set(tab.id, tab);
    groupOf(groupId).tabs.push(tab.id);
    return tab;
  };

  const run = <T>(tabId: TabId, meta: RunMeta, operation: (page: PageEngine) => Promise<T>): Promise<T> => {
    const tab = must(tabId);
    tab.pending += 1;
    const task = tab.queue.then(async () => {
      if (tab.closed) {
        tab.pending -= 1;
        throw new Error(`Tab ${tab.id} was closed.`);
      }
      const entry = activity.start(tab.id, tab.groupId, meta);
      tab.busy = { actor: meta.actor, label: meta.summary };
      tab.lastUsedAt = now();
      syncDialogMode(tab);
      emitActivity(entry);
      emitTabs(tab.groupId);
      try {
        const engine = await awake(tab);
        syncDialogMode(tab);
        const result = await operation(engine);
        activity.finish(entry);
        return result;
      } catch (error) {
        activity.finish(entry, error);
        throw error;
      } finally {
        tab.pending -= 1;
        tab.busy = undefined;
        tab.lastUsedAt = now();
        entry.groupId = tab.groupId;
        syncDialogMode(tab);
        emitActivity(entry);
        if (!tab.closed) {
          syncState(tab);
          emitTabs(tab.groupId);
        }
      }
    });
    tab.queue = task.catch(noop);
    return task;
  };

  const record = async <T>(groupId: GroupId, meta: RunMeta, operation: () => Promise<T>, tabId?: TabId): Promise<T> => {
    const entry = activity.start(tabId ?? groups.get(groupId)?.active ?? '', groupId, meta);
    emitActivity(entry);
    try {
      const result = await operation();
      activity.finish(entry);
      return result;
    } catch (error) {
      activity.finish(entry, error);
      throw error;
    } finally {
      emitActivity(entry);
    }
  };

  const closeSummary = (title: string): string => (title ? say('close', { title }) : say('closeTab'));

  const navigateSummary = (action: NavigateAction): string =>
    action.type === 'url' ? say('open', { url: hostOf(action.url) }) : say(action.type);

  const navigate = async (tabId: TabId, action: NavigateAction, actor: Actor = 'user'): Promise<TabInfo> => {
    const tab = must(tabId);
    let target = action;
    if (action.type === 'url') {
      const url = normalizeUrl(action.url, actor);
      if (!url) throw new Error(`"${action.url}" is not an address that can be opened (only http and https pages).`);
      target = { type: 'url', url };
    }
    const operation = async (engine: PageEngine): Promise<TabInfo> => {
      tab.certCheck = undefined;
      const result = await engine.navigate(target);
      syncState(tab);
      if (result.error) throw new Error(await explainCertificateError(tab, result.error));
      return info(tab);
    };
    const meta: RunMeta = { actor, tool: 'navigate', summary: navigateSummary(target) };
    if (actor === 'agent') return run(tabId, meta, operation);
    // The person at the keyboard is never queued behind an agent's operation.
    tab.lastUsedAt = now();
    if (tab.asleep && target.type === 'url') tab.url = target.url;
    return record(tab.groupId, meta, async () => operation(await awake(tab)), tab.id);
  };

  const openTab: BrowserCore['openTab'] = async (groupId, open = {}) => {
    if (disposed) throw new Error('The browser is shutting down.');
    const actor = open.actor ?? 'user';
    const url = open.url ? normalizeUrl(open.url, actor) : undefined;
    if (open.url && !url)
      throw new Error(`"${open.url}" is not an address that can be opened (only http and https pages).`);
    const group = groupOf(groupId);
    if (group.tabs.length >= maxTabsPerGroup)
      throw new Error(
        `This conversation already has ${group.tabs.length} tabs open. Close some with browser_tabs first.`
      );
    const opener = open.openerId ? tabs.get(open.openerId) : undefined;
    const tab = createTab(groupId, opener?.groupId === groupId ? opener.id : undefined);
    const { worker } = open;
    if (worker) {
      tab.worker = worker;
      members.use(tab.id, worker);
    }
    mount(tab);
    const wanted = open.activate !== false && (!worker || members.mayShow(groupId, tab.id, worker));
    if (wanted || !group.active) group.active = tab.id;
    emitTabs(groupId);
    if (url) {
      tab.url = url;
      await run(tab.id, { actor, tool: 'open_tab', summary: say('open', { url: hostOf(url) }) }, (engine) =>
        engine.navigate({ type: 'url', url })
      ).catch(noop);
    } else await tab.ready?.catch(noop);
    sweep();
    return info(tab);
  };

  const closeTab = async (tabId: TabId, actor?: Actor): Promise<void> => {
    const tab = tabs.get(tabId);
    if (!tab || tab.closed) return;
    tab.closed = true;
    tab.attention?.settle('cancelled');
    for (const waiter of tab.downloads.splice(0)) waiter.reject(new Error('The tab was closed.'));
    const group = groups.get(tab.groupId);
    if (group) {
      const index = group.tabs.indexOf(tabId);
      if (index >= 0) group.tabs.splice(index, 1);
      if (group.active === tabId) {
        // A popup that closes hands back to the tab that opened it; otherwise the neighbour takes over.
        const opener = tab.openerId ? tabs.get(tab.openerId) : undefined;
        group.active =
          opener && !opener.closed && opener.groupId === tab.groupId
            ? opener.id
            : (group.tabs[index] ?? group.tabs[index - 1]);
      }
      for (const id of group.tabs) {
        const other = tabs.get(id);
        if (other?.openerId === tabId) other.openerId = undefined;
      }
      members.closed(
        tab,
        group.tabs.flatMap((id): Tab[] => (tabs.has(id) ? [tabs.get(id)!] : []))
      );
    }
    const view = tab.view;
    const engine = tab.engine;
    if (actor) {
      const entry = activity.start(tabId, tab.groupId, {
        actor,
        tool: 'close_tab',
        summary: closeSummary(tab.title || hostOf(tab.url)),
      });
      emitActivity(activity.finish(entry));
    }
    // The list without the tab goes out while the view still exists, so the host can let go of it.
    emitTabs(tab.groupId);
    tab.view = undefined;
    tab.engine = undefined;
    tabs.delete(tabId);
    if (group && !group.tabs.length) groups.delete(tab.groupId);
    engine?.detach();
    if (view && !view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
  };

  const closeGroup = async (groupId: GroupId): Promise<void> => {
    for (const id of Array.from(groups.get(groupId)?.tabs ?? [])) await closeTab(id);
  };

  const activateTab = (tabId: TabId, worker?: WorkerId): void => {
    const tab = must(tabId);
    const group = groupOf(tab.groupId);
    if (worker) members.use(tabId, worker);
    const shown = !worker || members.mayShow(tab.groupId, tabId, worker);
    tab.lastUsedAt = now();
    if ((group.active === tabId || !shown) && !tab.asleep) return;
    if (shown) group.active = tabId;
    emitTabs(tab.groupId);
    if (tab.asleep) void wakeTab(tab).catch(noop);
  };

  const currentTab = (groupId: GroupId, worker?: WorkerId): TabInfo | undefined => {
    const tab = worker ? members.of(groupId, worker) : onScreen(groupId);
    return tab && !tab.closed ? info(tab) : undefined;
  };

  const workTab: BrowserCore['workTab'] = async (groupId, worker, navigate) => {
    const open = (): Promise<TabInfo> => openTab(groupId, { activate: true, actor: 'agent', worker });
    if (!worker) return currentTab(groupId) ?? open();
    const tab = members.of(groupId, worker);
    if (!tab || tab.closed || (navigate && !members.mayNavigate(tab, worker))) return open();
    if (navigate) {
      tab.worker = worker;
      activateTab(tab.id, worker);
    } else members.use(tab.id, worker);
    return info(tab);
  };

  const setMuted = (tabId: TabId, muted: boolean): TabInfo => {
    const tab = must(tabId);
    if (tab.muted !== muted) {
      tab.muted = muted;
      const contents = tab.view?.webContents;
      if (contents && !contents.isDestroyed()) contents.setAudioMuted(muted);
      emitTabs(tab.groupId);
    }
    return info(tab);
  };

  const adoptGroup = (from: GroupId, to: GroupId, worker?: WorkerId): void => {
    const source = groups.get(from);
    if (!source || from === to) return;
    const target = groupOf(to);
    for (const id of source.tabs) {
      const tab = tabs.get(id);
      if (!tab) continue;
      tab.groupId = to;
      if (worker) tab.worker ??= worker;
      target.tabs.push(id);
    }
    if (worker && source.active) members.use(source.active, worker);
    // A page that waits for the user comes on screen, and any page replaces an empty tab.
    const shown = tabs.get(target.active ?? '');
    const waiting = source.tabs.find((id) => tabs.get(id)?.attention);
    if (!shown?.attention && (waiting || !shown || !shown.url || shown.url === 'about:blank'))
      target.active = waiting ?? source.active ?? target.active;
    groups.delete(from);
    activity.regroup(from, to);
    emit({ type: 'tabs', groupId: from, tabs: [] });
    emitTabs(to);
  };

  const ask: BrowserCore['ask'] = (tabId, request) => {
    const tab = must(tabId);
    tab.attention?.settle('cancelled');
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => attention.settle('timeout'),
        Math.min(Math.max(1000, request.timeoutMs ?? DEFAULT_ASK_TIMEOUT_MS), MAX_ASK_TIMEOUT_MS)
      );
      const attention: Attention = {
        id: `ask${++attentionSequence}`,
        prompt: request.prompt,
        kind: request.kind,
        settle: (outcome) => {
          if (tab.attention !== attention) return;
          clearTimeout(timer);
          tab.attention = undefined;
          if (!tab.closed) emitTabs(tab.groupId);
          resolve(outcome);
        },
      };
      tab.attention = attention;
      // The page the person has to look at becomes the current tab of its group.
      // (In a group chat, a page of another member that already waits for the user stays; the bar above it leads here.)
      if (!tab.worker || !onScreen(tab.groupId)?.attention) groupOf(tab.groupId).active = tab.id;
      emitTabs(tab.groupId);
      emit({
        type: 'notice',
        groupId: tab.groupId,
        tabId: tab.id,
        level: 'info',
        code: 'needs-you',
        params: { prompt: request.prompt, kind: request.kind },
      });
    });
  };

  const resolveAsk = (tabId: TabId, attentionId: string, outcome: 'done' | 'cancelled'): void => {
    const attention = tabs.get(tabId)?.attention;
    if (attention?.id === attentionId) attention.settle(outcome);
  };

  // ── certificates of local network devices ─────────────────────────────────────────────────────────────────────

  /**
   * Asks the person whether to open a local network device whose certificate the browser cannot verify. Only the
   * person can answer (the bar above the page); on yes the certificate is remembered and the page opened again.
   */
  function askToTrust(tab: Tab, url: string, fingerprint: string, issuer: string | undefined): void {
    let host: string;
    let shown: string;
    try {
      const parsed = new URL(url);
      host = bareHost(parsed.hostname);
      shown = parsed.host;
    } catch {
      return;
    }
    const key = `${host}|${fingerprint}`;
    if (tab.attention && tab.certAsk === key) return;
    tab.certAsk = key;
    void ask(tab.id, {
      prompt: `${shown} · ${shortFingerprint(fingerprint)}`,
      kind: 'certificate',
      timeoutMs: CERTIFICATE_ASK_TIMEOUT_MS,
    }).then((outcome) => {
      if (tab.certAsk === key) tab.certAsk = undefined;
      if (outcome !== 'done') return;
      certificates.add({ host, fingerprint, ...(issuer ? { issuer } : {}), addedAt: now() });
      shareTrust();
      if (!tab.closed) void navigate(tab.id, { type: 'url', url }, 'user').catch(noop);
    });
  }

  /** What an agent should know about a page that failed on its certificate. */
  async function explainCertificateError(tab: Tab, error: string): Promise<string> {
    if (!/ERR_CERT_/.test(error) || !tab.certCheck) return error;
    const verdict = await tab.certCheck.catch((): CertificateVerdict => 'refuse');
    if (verdict === 'ask')
      return (
        `${error}\nThis device on the local network uses its own (self-signed) certificate. The user is being asked ` +
        'in the browser whether to open it anyway; once they agree, the page loads by itself. Wait for that ' +
        '(look again with browser_tabs or browser_read in a little while) and do not try to get around it.'
      );
    if (verdict === 'refuse')
      return (
        `${error}\nThe certificate of this site is not valid. The built-in browser opens pages with an invalid ` +
        'certificate only for devices on the local network, and only after the user agreed.'
      );
    return error;
  }

  // ── downloads ─────────────────────────────────────────────────────────────────────────────────────────────────

  function onDownload(item: DownloadItem, contents: WebContents | undefined): void {
    let tab = [...tabs.values()].find((candidate) => !!contents && candidate.view?.webContents === contents);
    if (!tab) return;
    // A link that opened a new tab only to download: the download belongs to the tab that opened it.
    const opener = tab.openerId ? tabs.get(tab.openerId) : undefined;
    if (opener && !opener.closed && (!tab.url || tab.url === 'about:blank')) {
      const blank = tab;
      tab = opener;
      setImmediate(() => void closeTab(blank.id).catch(noop));
    }
    const owner = tab;
    const waiter = owner.downloads.shift();
    const dir = waiter?.dir ?? downloadsDir;
    const url = item.getURL();
    try {
      fs.mkdirSync(dir, { recursive: true });
      item.setSavePath(freeFilePath(dir, waiter?.filename || item.getFilename()));
    } catch (error) {
      item.cancel();
      waiter?.reject(error as Error);
      return;
    }
    const file = item.getSavePath();
    const notice = (level: 'info' | 'warn', code: string): void =>
      emit({
        type: 'notice',
        groupId: owner.groupId,
        tabId: owner.id,
        level,
        code,
        params: { file, name: path.basename(file) },
      });
    notice('info', 'download-started');
    item.once('done', (_event, state) => {
      if (state === 'completed') {
        notice('info', 'download-done');
        waiter?.resolve({ path: file, bytes: item.getReceivedBytes(), mimeType: item.getMimeType(), url });
      } else {
        notice('warn', 'download-failed');
        waiter?.reject(new Error(`The download of ${url} did not complete (${state}).`));
      }
    });
  }

  const download = (tabId: TabId, request: DownloadRequest): Promise<DownloadResult> => {
    const tab = must(tabId);
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed()) return Promise.reject(new Error(`Tab ${tabId} has no page loaded.`));
    if (request.url && !normalizeUrl(request.url, 'agent'))
      return Promise.reject(new Error('Only http and https addresses can be downloaded.'));
    return new Promise<DownloadResult>((resolve, reject) => {
      const done = (finish: () => void): void => {
        clearTimeout(timer);
        const index = tab.downloads.indexOf(waiter);
        if (index >= 0) tab.downloads.splice(index, 1);
        finish();
      };
      const waiter: DownloadWaiter = {
        dir: request.dir ? path.resolve(request.dir) : downloadsDir,
        filename: request.filename,
        resolve: (result) => done(() => resolve(result)),
        reject: (error) => done(() => reject(error)),
      };
      const timeoutMs = request.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
      const timer = setTimeout(
        () => waiter.reject(new Error(`No download completed within ${Math.round(timeoutMs / 1000)} s.`)),
        timeoutMs
      );
      tab.downloads.push(waiter);
      if (request.url) contents.downloadURL(request.url);
      else if (request.trigger) request.trigger().catch((error: unknown) => waiter.reject(error as Error));
      else waiter.reject(new Error('A download needs a url or an element to click.'));
    });
  };

  // ── sleep ─────────────────────────────────────────────────────────────────────────────────────────────────────

  const idle = (tab: Tab): boolean =>
    !tab.asleep &&
    !tab.closed &&
    !!tab.view &&
    tab.placement.kind === 'parked' &&
    !tab.busy &&
    !tab.attention &&
    tab.pending === 0;

  /** Puts unused parked tabs to sleep: by age, and the least recently used ones when too many are awake. */
  function sweep(): void {
    const time = now();
    const candidates = [...tabs.values()].filter(idle).toSorted((a, b) => a.lastUsedAt - b.lastUsedAt);
    let awakeCount = [...tabs.values()].filter((tab) => !tab.asleep && !tab.closed).length;
    for (const tab of candidates) {
      const age = time - tab.lastUsedAt;
      if (age >= sleepAfterMs || (awakeCount > maxAwakeTabs && age >= RECENT_USE_MS)) {
        discard(tab);
        awakeCount -= 1;
      }
    }
  }
  const sweeper = setInterval(sweep, options.sweepEveryMs ?? DEFAULT_SWEEP_MS);
  sweeper.unref?.();

  const core: BrowserCore = {
    downloadsDir,
    groups: () => [...groups.keys()],
    tabs: (groupId) => (groupId === undefined ? [...groups.keys()].flatMap(groupTabs) : groupTabs(groupId)),
    tab: (tabId) => {
      const tab = tabs.get(tabId);
      return tab && !tab.closed ? info(tab) : undefined;
    },
    activeTab: (groupId) => {
      const active = groups.get(groupId)?.active;
      const tab = active ? tabs.get(active) : undefined;
      return tab && !tab.closed ? info(tab) : undefined;
    },
    currentTab,
    workTab,
    openTab,
    closeTab,
    closeGroup,
    activateTab,
    setMuted,
    adoptGroup,
    navigate,
    run,
    record,
    request: (groupId, meta, request) => record(groupId, meta, () => sessionRequest(platform, request)),
    wake: (tabId) => wakeTab(must(tabId)),
    ask,
    resolveAsk,
    activity: (groupId, limit) => activity.list(groupId, limit),
    notice: (event) => emit({ type: 'notice', ...event }),
    on: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    addPageHook: (hook) => {
      hooks.push(hook);
      for (const tab of tabs.values())
        if (tab.engine && tab.ready) void tab.ready.then(() => attachHook(tab, hook), noop);
    },
    view: (tabId) => tabs.get(tabId)?.view,
    setPlacement: (tabId, placement) => {
      const tab = tabs.get(tabId);
      if (!tab || tab.closed) return;
      tab.placement = placement;
      if (placement.kind !== 'parked') tab.lastUsedAt = now();
      syncDialogMode(tab);
      emitTabs(tab.groupId);
    },
    download,
    certificates: () => certificates.list(),
    forgetCertificate: (host, fingerprint) => {
      const removed = certificates.remove(host, fingerprint);
      if (removed) shareTrust();
      return removed;
    },
    dispose: async () => {
      disposed = true;
      clearInterval(sweeper);
      stopDownloads?.();
      stopDownloads = undefined;
      for (const id of Array.from(tabs.keys())) await closeTab(id).catch(noop);
      listeners.clear();
    },
  };
  return core;
}
