/**
 * The host: decides which frame every tab's page is in.
 *
 *   panel of a Workbarn window ─┐
 *   standalone browser window ────┼── one page (`WebContentsView`) is in exactly one of them; moving never reloads
 *   parking window ───────────────┘
 *
 * The interface only draws frames and says "this panel shows tab T at these bounds". The host keeps what every frame
 * asked for (a slot per window) and puts each page where it belongs: in the slot that asks for it and can show it,
 * otherwise in the parking window, where it keeps running for agents.
 *
 * A standalone window carries one tab group. While a group is out in its window, panels inside Workbarn do not get
 * its pages; closing the window (or "put back") returns them.
 */

import { app, BrowserWindow } from 'electron';
import type { WebContentsView } from 'electron';
import i18n from '@process/services/i18n';
import type { BrowserCoreApi, BrowserEvent, BrowserHostApi, GroupId, Placement, Rect, TabId } from '../types';
import { browserFrameGroup, isBrowserFrameWindow, isSecondaryWindow } from './frameWindows';
import { samePlacement, viewBounds } from './layout';
import { createParking } from './parking';
import { openStandaloneWindow, provisionalBounds } from './standalone';

export { hostIpc } from './hostIpc';

/** Notice code that tells browser chromes a group moved out to / back from its own window (never shown as text). */
export const FRAME_NOTICE = 'frame.changed';

export type PanelRequest = {
  /** The panel instance asking; a later `release` of another instance is ignored. */
  owner: string;
  tabId: TabId | null;
  /** CSS pixels of the window's interface. */
  bounds?: Rect;
};
export type PanelStatus = {
  /** The page is in this panel now. */
  shown: boolean;
  /** The tab's group is out in its own browser window. */
  poppedOut: boolean;
};

export type BrowserHost = BrowserHostApi & {
  /** `showInPanel` for the interface: says whether the page arrived, and who asked. */
  claim(window: BrowserWindow, request: PanelRequest): PanelStatus;
  /** The panel of `window` shows nothing (its page parks). With `owner`, only if that panel still holds it. */
  release(window: BrowserWindow, owner?: string): void;
  isPoppedOut(groupId: GroupId): boolean;
  /** Remembers which interface entry standalone windows should load (taken from a Workbarn window). */
  useInterfaceEntry(entry: string | undefined): void;
};

type Slot = {
  window: BrowserWindow;
  kind: 'panel' | 'window';
  owner: string;
  tabId: TabId | null;
  bounds: Rect | null;
  unwatch(): void;
};

/** Where a page is right now: in a slot's window, or (`null`) in the parking window. */
type Placed = { view: WebContentsView; slot: Slot | null };

export function createBrowserHost({ core }: { core: BrowserCoreApi }): BrowserHost {
  const slots = new Map<BrowserWindow, Slot>();
  const placed = new Map<TabId, Placed>();
  const popped = new Map<GroupId, BrowserWindow>();
  let disposed = false;
  /** The app is quitting or its last ordinary window is gone: no new windows, or the app could never exit. */
  let halted = false;
  let openingFrame = false;
  let interfaceEntry: string | undefined;

  const parking = createParking({ mayCreate: () => !disposed && !halted });

  const usable = (slot: Slot): boolean =>
    !slot.window.isDestroyed() && slot.bounds !== null && slot.window.isVisible() && !slot.window.isMinimized();

  /** The slot that asks for the tab and can show it; a standalone window wins over a panel. */
  const slotOf = (tabId: TabId): Slot | null => {
    let found: Slot | null = null;
    for (const slot of slots.values()) {
      if (slot.tabId !== tabId || !usable(slot)) continue;
      if (slot.kind === 'window') return slot;
      found ??= slot;
    }
    return found;
  };

  const detach = (entry: Placed): void => {
    try {
      if (!entry.slot) parking.remove(entry.view);
      else if (!entry.slot.window.isDestroyed()) entry.slot.window.contentView.removeChildView(entry.view);
    } catch {
      // The page is already gone with its tab.
    }
  };

  const announce = (tabId: TabId, placement: Placement): void => {
    const tab = core.tab(tabId);
    if (tab && !samePlacement(tab.placement, placement)) core.setPlacement(tabId, placement);
  };

  /** Puts the tab's page where it belongs now. Safe to call at any time, any number of times. */
  const place = (tabId: TabId): void => {
    const view = core.view(tabId);
    let entry = placed.get(tabId);
    if (entry && entry.view !== view) {
      // The tab is closed, or it slept and woke with a new page.
      detach(entry);
      placed.delete(tabId);
      entry = undefined;
    }
    if (disposed || !view || view.webContents.isDestroyed()) return;
    const slot = slotOf(tabId);
    if (!entry || entry.slot !== slot) {
      if (entry) detach(entry);
      placed.delete(tabId);
      if (slot) slot.window.contentView.addChildView(view);
      else if (!parking.add(view)) {
        announce(tabId, { kind: 'parked' });
        return;
      }
      placed.set(tabId, { view, slot });
    }
    if (slot?.bounds) {
      const bounds = viewBounds(slot.bounds, slot.window.webContents.getZoomFactor(), slot.window.getContentSize());
      if (bounds) view.setBounds(bounds);
    }
    announce(tabId, slot ? { kind: slot.kind, windowId: slot.window.id } : { kind: 'parked' });
  };

  const placeAll = (): void => {
    for (const tab of core.tabs()) place(tab.id);
  };

  const release = (window: BrowserWindow, owner?: string): void => {
    const slot = slots.get(window);
    if (!slot || (owner !== undefined && slot.owner !== owner)) return;
    const previous = slot.tabId;
    slot.tabId = null;
    if (previous) place(previous);
  };

  const slotFor = (window: BrowserWindow): Slot => {
    const existing = slots.get(window);
    if (existing) return existing;
    const contents = window.webContents;
    const refresh = (): void => {
      if (slot.tabId) place(slot.tabId);
    };
    // The interface reloads, navigates or crashes: its frame is gone until it asks again.
    const reset = (): void => release(window);
    const onNavigation = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean): void => {
      if (mainFrame && !inPlace) reset();
    };
    const onClosed = (): void => {
      slots.delete(window);
      const previous = slot.tabId;
      slot.tabId = null;
      afterWindowClosed();
      if (previous) place(previous);
    };
    const slot: Slot = {
      window,
      kind: isBrowserFrameWindow(window) ? 'window' : 'panel',
      owner: '',
      tabId: null,
      bounds: null,
      unwatch: () => {
        if (window.isDestroyed()) return;
        for (const event of ['minimize', 'restore', 'show', 'hide'] as const)
          window.removeListener(event as 'show', refresh);
        window.removeListener('closed', onClosed);
        if (contents.isDestroyed()) return;
        contents.removeListener('did-start-navigation', onNavigation);
        contents.removeListener('render-process-gone', reset);
      },
    };
    // A minimized or hidden window cannot show pages (screenshots of them would hang): they park meanwhile.
    for (const event of ['minimize', 'restore', 'show', 'hide'] as const) window.on(event as 'show', refresh);
    window.once('closed', onClosed);
    contents.on('did-start-navigation', onNavigation);
    contents.on('render-process-gone', reset);
    slots.set(window, slot);
    return slot;
  };

  const claim = (window: BrowserWindow, request: PanelRequest): PanelStatus => {
    if (disposed || window.isDestroyed()) return { shown: false, poppedOut: false };
    const tab = request.tabId ? core.tab(request.tabId) : undefined;
    if (!tab) {
      release(window, request.owner);
      return { shown: false, poppedOut: false };
    }
    const frame = popped.get(tab.groupId);
    const ownGroup = browserFrameGroup(window);
    if (ownGroup === undefined && frame) {
      // The group is out in its own window: this panel gives up whatever it showed.
      release(window, request.owner);
      return { shown: false, poppedOut: true };
    }
    // A standalone window only shows its own group, and only while it is that group's frame.
    if (ownGroup !== undefined && (ownGroup !== tab.groupId || frame !== window))
      return { shown: false, poppedOut: false };
    const slot = slotFor(window);
    const previous = slot.tabId;
    slot.owner = request.owner;
    slot.tabId = tab.id;
    slot.bounds = request.bounds ?? slot.bounds;
    // The new page goes in before the old one leaves, so the panel is never empty in between.
    place(tab.id);
    if (previous && previous !== tab.id) place(previous);
    return { shown: placed.get(tab.id)?.slot === slot, poppedOut: false };
  };

  const tellChromes = (groupId: GroupId): void =>
    core.notice({ groupId, level: 'info', code: FRAME_NOTICE, params: { poppedOut: popped.has(groupId) ? '1' : '0' } });

  /** The group's window stops being its frame: its pages park (a panel that is open takes them back by itself). */
  const retire = (groupId: GroupId, window: BrowserWindow): void => {
    if (popped.get(groupId) !== window) return;
    popped.delete(groupId);
    release(window);
    tellChromes(groupId);
  };

  const closeFrame = (groupId: GroupId): void => {
    const window = popped.get(groupId);
    if (!window) return;
    retire(groupId, window);
    if (!window.isDestroyed()) window.destroy();
  };

  const nameFrame = (groupId: GroupId): void => {
    const window = popped.get(groupId);
    if (!window || window.isDestroyed()) return;
    const title = core.activeTab(groupId)?.title;
    window.setTitle(title ? i18n.t('preview.nativeBrowser.windowTitle', { title }) : 'Workbarn');
  };

  const popOut = (tabId: TabId): void => {
    const tab = core.tab(tabId);
    if (!tab || disposed || halted) return;
    let window = popped.get(tab.groupId);
    if (!window || window.isDestroyed()) {
      openingFrame = true;
      try {
        window = openStandaloneWindow(tab.groupId, interfaceEntry);
      } finally {
        openingFrame = false;
      }
      const opened = window;
      popped.set(tab.groupId, opened);
      // Still alive here, so the pages leave before the window is destroyed.
      opened.on('close', () => retire(tab.groupId, opened));
      opened.once('closed', () => retire(tab.groupId, opened));
      // Panels inside Workbarn let go of this group's pages.
      for (const slot of slots.values())
        if (slot.kind === 'panel' && slot.tabId && core.tab(slot.tabId)?.groupId === tab.groupId) release(slot.window);
      tellChromes(tab.groupId);
    } else {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
    core.activateTab(tabId);
    // Shown at once; the window's interface corrects the bounds when it has loaded.
    const slot = slotFor(window);
    claim(window, { owner: slot.owner, tabId, bounds: slot.bounds ?? provisionalBounds(window) });
    nameFrame(tab.groupId);
  };

  const popIn = (tabId: TabId): void => {
    const tab = core.tab(tabId);
    if (tab) closeFrame(tab.groupId);
  };

  const ordinaryWindows = (): BrowserWindow[] =>
    BrowserWindow.getAllWindows().filter(
      (window) => !window.isDestroyed() && !isSecondaryWindow(window) && window.isFocusable()
    );

  /**
   * The browser's own windows must not keep the app alive: when the last ordinary window (the main window;
   * non-focusable helper windows do not count) is really closed, they close too, so `window-all-closed` can fire.
   */
  function afterWindowClosed(): void {
    if (disposed || halted || ordinaryWindows().length > 0) return;
    halted = true;
    for (const groupId of Array.from(popped.keys())) closeFrame(groupId);
    for (const entry of placed.values()) detach(entry);
    placed.clear();
    parking.destroy();
  }

  const watched = new WeakSet<BrowserWindow>();
  const watchOrdinary = (window: BrowserWindow): void => {
    if (watched.has(window) || isSecondaryWindow(window)) return;
    watched.add(window);
    window.once('closed', afterWindowClosed);
  };
  const onWindowCreated = (_event: unknown, window: BrowserWindow): void => {
    if (openingFrame) return;
    watchOrdinary(window);
    // A main window again (macOS re-opens one from the dock): the browser works again.
    setImmediate(() => {
      if (disposed || !halted || ordinaryWindows().length === 0) return;
      halted = false;
      placeAll();
    });
  };
  const onBeforeQuit = (): void => {
    halted = true;
  };

  const onCoreEvent = (event: BrowserEvent): void => {
    if (event.type !== 'tabs' || disposed) return;
    const listed = new Set(event.tabs.map((tab) => tab.id));
    for (const tab of event.tabs) place(tab.id);
    // Tabs that are gone: forget their pages and free the slots that asked for them.
    for (const tabId of Array.from(placed.keys())) if (!listed.has(tabId) && !core.tab(tabId)) place(tabId);
    for (const slot of slots.values()) if (slot.tabId && !core.tab(slot.tabId)) slot.tabId = null;
    if (popped.has(event.groupId)) {
      if (event.tabs.length === 0) closeFrame(event.groupId);
      else nameFrame(event.groupId);
    }
    if (core.tabs().length === 0) parking.destroy();
  };

  for (const window of BrowserWindow.getAllWindows()) watchOrdinary(window);
  app.on('browser-window-created', onWindowCreated);
  app.on('before-quit', onBeforeQuit);
  const offCore = core.on(onCoreEvent);
  placeAll();

  return {
    showInPanel(window, tabId, bounds) {
      if (tabId === null) release(window);
      else claim(window, { owner: slots.get(window)?.owner ?? '', tabId, bounds });
    },
    popOut,
    popIn,
    claim,
    release,
    isPoppedOut: (groupId) => popped.has(groupId),
    useInterfaceEntry(entry) {
      if (entry) interfaceEntry = entry;
    },
    dispose() {
      if (disposed) return;
      halted = true;
      offCore();
      app.removeListener('browser-window-created', onWindowCreated);
      app.removeListener('before-quit', onBeforeQuit);
      for (const groupId of Array.from(popped.keys())) closeFrame(groupId);
      for (const entry of placed.values()) detach(entry);
      disposed = true;
      placed.clear();
      for (const slot of slots.values()) slot.unwatch();
      slots.clear();
      parking.destroy();
    },
  };
}
