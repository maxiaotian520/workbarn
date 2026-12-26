import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A stand-in for Electron's windows and views: enough to follow which page sits in which window. */
const fake = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: Emitter } = require('node:events') as typeof import('node:events');
  type View = {
    id: string;
    bounds?: unknown;
    parent?: Content;
    webContents: { destroyed: boolean; isDestroyed(): boolean };
  };
  class Content {
    children: View[] = [];
    addChildView(view: View): void {
      view.parent?.removeChildView(view);
      view.parent = this;
      this.children.push(view);
    }
    removeChildView(view: View): void {
      this.children = this.children.filter((child) => child !== view);
      if (view.parent === this) view.parent = undefined;
    }
  }
  const all: Base[] = [];
  const appEvents = new Emitter();
  let ids = 0;
  class Base extends Emitter {
    id = ++ids;
    contentView = new Content();
    destroyed = false;
    visible: boolean;
    minimized = false;
    focusable: boolean;
    position: number[];
    title = '';
    ignoresMouse = false;
    constructor(readonly options: Record<string, unknown> = {}) {
      super();
      this.visible = options.show !== false;
      this.focusable = options.focusable !== false;
      this.position = [Number(options.x ?? 0), Number(options.y ?? 0)];
      all.push(this);
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    isVisible(): boolean {
      return this.visible;
    }
    isMinimized(): boolean {
      return this.minimized;
    }
    isFocusable(): boolean {
      return this.focusable;
    }
    getContentSize(): number[] {
      return [1000, 700];
    }
    setPosition(x: number, y: number): void {
      this.position = [x, y];
    }
    setIgnoreMouseEvents(value: boolean): void {
      this.ignoresMouse = value;
    }
    setTitle(title: string): void {
      this.title = title;
    }
    showInactive(): void {
      this.visible = true;
    }
    show(): void {
      this.visible = true;
      this.minimized = false;
      this.emit('show');
    }
    hide(): void {
      this.visible = false;
      this.emit('hide');
    }
    minimize(): void {
      this.minimized = true;
      this.emit('minimize');
    }
    restore(): void {
      this.minimized = false;
      this.emit('restore');
    }
    focus(): void {}
    removeMenu(): void {}
    close(): void {
      if (this.destroyed) return;
      this.emit('close', { preventDefault: () => undefined });
      this.destroy();
    }
    destroy(): void {
      if (this.destroyed) return;
      this.destroyed = true;
      const index = all.indexOf(this);
      if (index >= 0) all.splice(index, 1);
      this.emit('closed');
    }
  }
  class Browser extends Base {
    loaded = '';
    zoom = 1;
    webContents = Object.assign(new Emitter(), {
      isDestroyed: (): boolean => this.destroyed,
      getZoomFactor: (): number => this.zoom,
      getURL: (): string => 'file:///app/out/renderer/index.html#/conversation/c1',
    });
    constructor(options: Record<string, unknown> = {}) {
      super(options);
      appEvents.emit('browser-window-created', {}, this);
    }
    async loadURL(url: string): Promise<void> {
      this.loaded = url;
    }
    static getAllWindows(): Browser[] {
      return all.filter((window): window is Browser => window instanceof Browser);
    }
    static fromWebContents(contents: unknown): Browser | null {
      return Browser.getAllWindows().find((window) => window.webContents === contents) ?? null;
    }
  }
  const menus: Array<{ template: Array<{ label?: string; type?: string; click?: () => void }>; popped: number }> = [];
  return {
    all,
    appEvents,
    menus,
    clipboard: { text: '' },
    Base,
    Browser,
    view: (id: string): View => {
      const webContents = { destroyed: false, isDestroyed: (): boolean => webContents.destroyed };
      const view: View & { setBounds(bounds: unknown): void } = {
        id,
        webContents,
        setBounds(bounds) {
          view.bounds = bounds;
        },
      };
      return view;
    },
    reset: (): void => {
      all.length = 0;
      appEvents.removeAllListeners();
      menus.length = 0;
    },
  };
});

vi.mock('electron', () => ({
  app: {
    on: (event: string, listener: (...args: unknown[]) => void) => fake.appEvents.on(event, listener),
    removeListener: (event: string, listener: (...args: unknown[]) => void) =>
      fake.appEvents.removeListener(event, listener),
    getAppPath: () => '/app',
  },
  BaseWindow: fake.Base,
  BrowserWindow: fake.Browser,
  screen: new EventEmitter().setMaxListeners(100),
  clipboard: {
    writeText: async (text: string) => {
      fake.clipboard.text = text;
    },
  },
  Menu: {
    buildFromTemplate: (template: Array<{ label?: string; type?: string; click?: () => void }>) => {
      const menu = { template, popped: 0 };
      fake.menus.push(menu);
      return {
        popup: (options?: { callback?: () => void }) => {
          menu.popped += 1;
          options?.callback?.();
        },
      };
    },
  },
}));
vi.mock('@process/services/i18n', () => ({
  default: {
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key),
  },
}));

import type { BrowserWindow, WebContents, WebContentsView } from 'electron';
import {
  createBrowserHost,
  FRAME_NOTICE,
  hostIpc,
} from '@process/services/workbarn/workspace/browser/host/BrowserHost';
import { isBrowserFrameWindow } from '@process/services/workbarn/workspace/browser/host/frameWindows';
import { PARKED_BOUNDS, rectOf, viewBounds } from '@process/services/workbarn/workspace/browser/host/layout';
import type {
  BrowserCoreApi,
  BrowserEvent,
  NavigateAction,
  Placement,
  TabInfo,
} from '@process/services/workbarn/workspace/browser/types';

type FakeView = ReturnType<typeof fake.view>;
type FakeWindow = InstanceType<typeof fake.Browser>;

/** The smallest core: tabs in memory, each with a (fake) page. */
function fakeCore() {
  const tabs = new Map<string, { info: TabInfo; view?: FakeView }>();
  const listeners = new Set<(event: BrowserEvent) => void>();
  const notices: Array<Extract<BrowserEvent, { type: 'notice' }>> = [];
  const calls: Array<{ op: string; args: unknown[] }> = [];
  let next = 0;
  const copy = (info: TabInfo): TabInfo => ({ ...info });
  const inGroup = (groupId?: string): TabInfo[] =>
    [...tabs.values()].filter((tab) => !groupId || tab.info.groupId === groupId).map((tab) => copy(tab.info));
  const emit = (groupId: string): void => {
    for (const listener of Array.from(listeners)) listener({ type: 'tabs', groupId, tabs: inGroup(groupId) });
  };
  const core = {
    groups: () => [...new Set([...tabs.values()].map((tab) => tab.info.groupId))],
    tabs: inGroup,
    tab: (tabId: string) => (tabs.has(tabId) ? copy(tabs.get(tabId)!.info) : undefined),
    activeTab: (groupId: string) => inGroup(groupId).find((tab) => tab.active),
    openTab: async (groupId: string, options: { url?: string; actor?: string } = {}) => {
      calls.push({ op: 'openTab', args: [groupId, options] });
      const id = `t${++next}`;
      for (const tab of tabs.values()) if (tab.info.groupId === groupId) tab.info.active = false;
      const info: TabInfo = {
        id,
        groupId,
        url: options.url ?? 'about:blank',
        title: `Page ${id}`,
        loading: false,
        canGoBack: false,
        canGoForward: false,
        muted: true,
        audible: false,
        createdAt: next,
        lastUsedAt: next,
        asleep: false,
        active: true,
        placement: { kind: 'parked' },
      };
      tabs.set(id, { info, view: fake.view(id) });
      emit(groupId);
      return copy(info);
    },
    closeTab: async (tabId: string, actor?: string) => {
      calls.push({ op: 'closeTab', args: [tabId, actor] });
      const tab = tabs.get(tabId);
      if (!tab) return;
      tabs.delete(tabId);
      if (tab.view) tab.view.webContents.destroyed = true;
      emit(tab.info.groupId);
    },
    activateTab: (tabId: string) => {
      const target = tabs.get(tabId);
      if (!target) return;
      for (const tab of tabs.values()) if (tab.info.groupId === target.info.groupId) tab.info.active = tab === target;
      emit(target.info.groupId);
    },
    navigate: async (tabId: string, action: NavigateAction, actor?: string) => {
      calls.push({ op: 'navigate', args: [tabId, action, actor] });
      return copy(tabs.get(tabId)!.info);
    },
    view: (tabId: string) => tabs.get(tabId)?.view as unknown as WebContentsView | undefined,
    setPlacement: (tabId: string, placement: Placement) => {
      const tab = tabs.get(tabId);
      if (!tab) return;
      tab.info.placement = placement;
      emit(tab.info.groupId);
    },
    notice: (event: Omit<Extract<BrowserEvent, { type: 'notice' }>, 'type'>) => {
      notices.push({ type: 'notice', ...event });
    },
    resolveAsk: (...args: unknown[]) => {
      calls.push({ op: 'resolveAsk', args });
    },
    activity: (groupId?: string, limit?: number) => {
      calls.push({ op: 'activity', args: [groupId, limit] });
      return [];
    },
    on: (listener: (event: BrowserEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return {
    core: core as unknown as BrowserCoreApi,
    notices,
    calls,
    listeners,
    placement: (tabId: string): Placement | undefined => core.tab(tabId)?.placement,
    page: (tabId: string): FakeView => tabs.get(tabId)!.view!,
    /** The tab slept and woke: same tab, new page. */
    wake: (tabId: string): FakeView => {
      const tab = tabs.get(tabId)!;
      if (tab.view) tab.view.webContents.destroyed = true;
      tab.view = fake.view(`${tabId}'`);
      emit(tab.info.groupId);
      return tab.view;
    },
  };
}

const parkingWindows = () => fake.all.filter((window) => !(window instanceof fake.Browser));
const windowOf = (view: FakeView) => fake.all.find((window) => window.contentView.children.includes(view));
const asWindow = (window: FakeWindow): BrowserWindow => window as unknown as BrowserWindow;
const BOUNDS = { x: 400, y: 100, width: 500, height: 400 };

const hosts: Array<{ dispose(): void }> = [];

function setup() {
  const main = new fake.Browser();
  const world = fakeCore();
  const host = createBrowserHost({ core: world.core });
  hosts.push(host);
  return { main, host, ...world };
}

beforeEach(() => fake.reset());
afterEach(async () => {
  for (const host of hosts.splice(0)) host.dispose();
  // Let "a window was created" follow-ups of this test run before the next one starts.
  await new Promise((resolve) => setImmediate(resolve));
});

describe('browser host: parking', () => {
  it('opens no window until there is a tab, then parks each page in a hidden-from-the-user window of its own', async () => {
    const { core, placement, page } = setup();
    expect(parkingWindows()).toHaveLength(0);

    const first = await core.openTab('c1');
    const second = await core.openTab('c1');

    expect(parkingWindows()).toHaveLength(2);
    for (const tab of [first, second]) {
      const window = windowOf(page(tab.id))!;
      expect(window).not.toBeInstanceOf(fake.Browser);
      expect(window.options).toMatchObject({ x: -32000, y: -32000, skipTaskbar: true, focusable: false, opacity: 0 });
      expect(window.isVisible()).toBe(true);
      expect(window.ignoresMouse).toBe(true);
      expect(page(tab.id).bounds).toEqual(PARKED_BOUNDS);
      expect(placement(tab.id)).toEqual({ kind: 'parked' });
    }
    // The main window stays the only one code that lists "all windows" can find.
    expect(fake.Browser.getAllWindows()).toHaveLength(1);
  });

  it('parks the tabs that exist when it starts', async () => {
    new fake.Browser();
    const world = fakeCore();
    const tab = await world.core.openTab('c1');
    hosts.push(createBrowserHost({ core: world.core }));
    expect(windowOf(world.page(tab.id))).toBeDefined();
  });

  it('closes a page’s parking window when its tab closes', async () => {
    const { core } = setup();
    const tab = await core.openTab('c1');
    expect(parkingWindows()).toHaveLength(1);
    await core.closeTab(tab.id);
    expect(parkingWindows()).toHaveLength(0);
  });

  it('parks the new page of a tab that slept and woke', async () => {
    const { core, page, wake } = setup();
    const tab = await core.openTab('c1');
    const old = page(tab.id);
    const fresh = wake(tab.id);
    expect(windowOf(old)).toBeUndefined();
    expect(windowOf(fresh)).toBeDefined();
    expect(parkingWindows()).toHaveLength(1);
  });
});

describe('browser host: panel of a Workbarn window', () => {
  it('moves the page into the window at the reported place, scaled by the window zoom', async () => {
    const { main, host, core, placement, page } = setup();
    const tab = await core.openTab('c1');
    main.zoom = 1.5;

    const status = host.claim(asWindow(main), { owner: 'p1', tabId: tab.id, bounds: BOUNDS });

    expect(status).toEqual({ shown: true, poppedOut: false });
    expect(windowOf(page(tab.id))).toBe(main);
    expect(page(tab.id).bounds).toEqual({ x: 600, y: 150, width: 400, height: 550 });
    expect(placement(tab.id)).toEqual({ kind: 'panel', windowId: main.id });
    expect(parkingWindows()).toHaveLength(0);
  });

  it('shows one tab per window: the new one comes in, the old one parks', async () => {
    const { main, host, core, placement, page } = setup();
    const first = await core.openTab('c1');
    const second = await core.openTab('c1');
    host.claim(asWindow(main), { owner: 'p1', tabId: first.id, bounds: BOUNDS });
    host.claim(asWindow(main), { owner: 'p1', tabId: second.id, bounds: BOUNDS });

    expect(main.contentView.children).toEqual([page(second.id)]);
    expect(placement(first.id)).toEqual({ kind: 'parked' });
    expect(windowOf(page(first.id))).not.toBe(main);
  });

  it('parks the page when the panel hides, but not for a stale hide of another panel', async () => {
    const { main, host, core, placement, page } = setup();
    const tab = await core.openTab('c1');
    host.claim(asWindow(main), { owner: 'p1', tabId: tab.id, bounds: BOUNDS });

    host.release(asWindow(main), 'p0');
    expect(placement(tab.id)).toEqual({ kind: 'panel', windowId: main.id });

    host.showInPanel(asWindow(main), null);
    expect(placement(tab.id)).toEqual({ kind: 'parked' });
    expect(page(tab.id).webContents.isDestroyed()).toBe(false);
    expect(page(tab.id).bounds).toEqual(PARKED_BOUNDS);
  });

  it('follows the contract call `showInPanel` as well', async () => {
    const { main, host, core, placement } = setup();
    const tab = await core.openTab('c1');
    host.showInPanel(asWindow(main), tab.id, BOUNDS);
    expect(placement(tab.id)).toEqual({ kind: 'panel', windowId: main.id });
  });

  it('parks the page while the window is minimized or hidden and brings it back afterwards', async () => {
    const { main, host, core, placement } = setup();
    const tab = await core.openTab('c1');
    host.claim(asWindow(main), { owner: 'p1', tabId: tab.id, bounds: BOUNDS });

    main.minimize();
    expect(placement(tab.id)).toEqual({ kind: 'parked' });
    main.restore();
    expect(placement(tab.id)).toEqual({ kind: 'panel', windowId: main.id });
    main.hide();
    expect(placement(tab.id)).toEqual({ kind: 'parked' });
    main.show();
    expect(placement(tab.id)).toEqual({ kind: 'panel', windowId: main.id });
  });

  it('parks the page when the interface reloads or crashes, not on in-page navigation', async () => {
    const { main, host, core, placement } = setup();
    const tab = await core.openTab('c1');
    host.claim(asWindow(main), { owner: 'p1', tabId: tab.id, bounds: BOUNDS });

    main.webContents.emit('did-start-navigation', {}, 'x', true, true);
    main.webContents.emit('did-start-navigation', {}, 'x', false, false);
    expect(placement(tab.id)?.kind).toBe('panel');

    main.webContents.emit('did-start-navigation', {}, 'x', false, true);
    expect(placement(tab.id)).toEqual({ kind: 'parked' });

    host.claim(asWindow(main), { owner: 'p1', tabId: tab.id, bounds: BOUNDS });
    main.webContents.emit('render-process-gone', {}, {});
    expect(placement(tab.id)).toEqual({ kind: 'parked' });
  });

  it('gives the panel nothing for a tab that does not exist', () => {
    const { main, host } = setup();
    expect(host.claim(asWindow(main), { owner: 'p1', tabId: 'gone', bounds: BOUNDS })).toEqual({
      shown: false,
      poppedOut: false,
    });
  });
});

describe('browser host: standalone window', () => {
  it('opens a browser window for the tab’s group and moves the page into it', async () => {
    const { main, host, core, placement, page, notices } = setup();
    const first = await core.openTab('c1');
    const second = await core.openTab('c1');
    host.claim(asWindow(main), { owner: 'p1', tabId: second.id, bounds: BOUNDS });
    host.useInterfaceEntry('file:///app/out/renderer/index.html');

    host.popOut(first.id);

    const frame = fake.Browser.getAllWindows().find((window) => window !== main)!;
    expect(frame.loaded).toBe('file:///app/out/renderer/index.html#/browser-window?group=c1');
    expect(isBrowserFrameWindow(asWindow(frame))).toBe(true);
    expect(isBrowserFrameWindow(asWindow(main))).toBe(false);
    expect(windowOf(page(first.id))).toBe(frame);
    expect(placement(first.id)).toEqual({ kind: 'window', windowId: frame.id });
    expect(core.activeTab('c1')?.id).toBe(first.id);
    // The panel inside Workbarn let go of the group, and cannot take it back by itself.
    expect(placement(second.id)).toEqual({ kind: 'parked' });
    expect(host.isPoppedOut('c1')).toBe(true);
    expect(host.claim(asWindow(main), { owner: 'p1', tabId: first.id, bounds: BOUNDS })).toEqual({
      shown: false,
      poppedOut: true,
    });
    expect(notices.at(-1)).toMatchObject({ groupId: 'c1', code: FRAME_NOTICE, params: { poppedOut: '1' } });
    expect(frame.title).toContain('Page t1');
  });

  it('lets the window switch between the tabs of its group only', async () => {
    const { host, core, placement } = setup();
    const first = await core.openTab('c1');
    const second = await core.openTab('c1');
    const other = await core.openTab('c2');
    host.popOut(first.id);
    const frame = fake.Browser.getAllWindows().at(-1)!;

    expect(host.claim(asWindow(frame), { owner: 'w', tabId: second.id, bounds: BOUNDS }).shown).toBe(true);
    expect(placement(second.id)).toEqual({ kind: 'window', windowId: frame.id });
    expect(placement(first.id)).toEqual({ kind: 'parked' });

    expect(host.claim(asWindow(frame), { owner: 'w', tabId: other.id, bounds: BOUNDS }).shown).toBe(false);
    expect(placement(other.id)).toEqual({ kind: 'parked' });
  });

  it('reuses the group’s window for a second tab', async () => {
    const { host, core } = setup();
    const first = await core.openTab('c1');
    const second = await core.openTab('c1');
    host.popOut(first.id);
    host.popOut(second.id);
    expect(fake.Browser.getAllWindows()).toHaveLength(2);
  });

  it('puts the group back: the window closes, the pages park, an open panel may show them again', async () => {
    const { main, host, core, placement, page, notices } = setup();
    const tab = await core.openTab('c1');
    host.popOut(tab.id);

    host.popIn(tab.id);

    expect(fake.Browser.getAllWindows()).toEqual([main]);
    expect(placement(tab.id)).toEqual({ kind: 'parked' });
    expect(page(tab.id).webContents.isDestroyed()).toBe(false);
    expect(notices.at(-1)).toMatchObject({ code: FRAME_NOTICE, params: { poppedOut: '0' } });
    expect(host.claim(asWindow(main), { owner: 'p1', tabId: tab.id, bounds: BOUNDS }).shown).toBe(true);
  });

  it('parks the pages when the user closes the window', async () => {
    const { host, core, placement, page } = setup();
    const tab = await core.openTab('c1');
    host.popOut(tab.id);
    fake.Browser.getAllWindows().at(-1)!.close();

    expect(host.isPoppedOut('c1')).toBe(false);
    expect(placement(tab.id)).toEqual({ kind: 'parked' });
    expect(windowOf(page(tab.id))).toBeDefined();
  });

  it('closes the window when its group has no tabs left', async () => {
    const { main, host, core } = setup();
    const tab = await core.openTab('c1');
    host.popOut(tab.id);
    await core.closeTab(tab.id);
    expect(fake.Browser.getAllWindows()).toEqual([main]);
    expect(host.isPoppedOut('c1')).toBe(false);
  });
});

describe('browser host: never keeps the app alive', () => {
  it('closes its windows when the last ordinary window is really closed', async () => {
    const { main, host, core } = setup();
    // A non-focusable window (such as the desk assistant) does not count as an ordinary window.
    new fake.Browser({ focusable: false });
    const shown = await core.openTab('c1');
    const parked = await core.openTab('c1');
    const out = await core.openTab('c2');
    host.claim(asWindow(main), { owner: 'p1', tabId: shown.id, bounds: BOUNDS });
    host.popOut(out.id);
    expect(parked.id).toBeTruthy();

    main.destroy();

    expect(fake.all.filter((window) => window.focusable)).toHaveLength(0);
    expect(parkingWindows()).toHaveLength(0);
    // Nothing is opened again afterwards.
    await core.openTab('c3');
    expect(parkingWindows()).toHaveLength(0);
  });

  it('opens no window once the app is quitting, and works again when a main window is back', async () => {
    const { core, placement } = setup();
    fake.appEvents.emit('before-quit');
    const tab = await core.openTab('c1');
    expect(parkingWindows()).toHaveLength(0);
    expect(placement(tab.id)).toEqual({ kind: 'parked' });

    new fake.Browser();
    await new Promise((resolve) => setImmediate(resolve));
    expect(parkingWindows()).toHaveLength(1);
  });

  it('lets everything go on dispose', async () => {
    const { main, host, core, listeners } = setup();
    const shown = await core.openTab('c1');
    await core.openTab('c1');
    const out = await core.openTab('c2');
    host.claim(asWindow(main), { owner: 'p1', tabId: shown.id, bounds: BOUNDS });
    host.popOut(out.id);

    host.dispose();
    host.dispose();

    expect(fake.all).toEqual([main]);
    expect(main.contentView.children).toHaveLength(0);
    expect(listeners.size).toBe(0);
    expect(fake.appEvents.listenerCount('browser-window-created')).toBe(0);
    expect(main.listenerCount('minimize')).toBe(0);
  });
});

describe('browser host: requests of the interface', () => {
  const sender = (window: FakeWindow): WebContents => window.webContents as unknown as WebContents;

  it('lists, opens, activates, navigates and closes tabs as the user', async () => {
    const { main, host, core, calls } = setup();
    const ipc = hostIpc({ core, host });
    await core.openTab('c2');

    const opened = (await ipc['tabs.open']({ groupId: 'c1', url: 'https://example.com' }, sender(main))) as TabInfo;
    expect(calls.at(-1)).toEqual({
      op: 'openTab',
      args: ['c1', { url: 'https://example.com', activate: true, actor: 'user' }],
    });
    expect(ipc['tabs.list']({ groupId: 'c1' }, sender(main))).toMatchObject({
      tabs: [{ id: opened.id }],
      poppedOut: false,
      otherGroups: { c2: 1 },
    });

    await ipc.nav({ tabId: opened.id, action: 'url', url: 'https://a.test' }, sender(main));
    expect(calls.at(-1)).toEqual({ op: 'navigate', args: [opened.id, { type: 'url', url: 'https://a.test' }, 'user'] });
    await ipc.nav({ tabId: opened.id, action: 'back' }, sender(main));
    expect(calls.at(-1)?.args[1]).toEqual({ type: 'back' });
    expect(() => ipc.nav({ tabId: opened.id, action: 'explode' }, sender(main))).toThrow(/navigation/);
    expect(() => ipc.nav({ tabId: 'gone', action: 'back' }, sender(main))).toThrow(/no longer exists/);
    expect(() => ipc['tabs.list']({}, sender(main))).toThrow(/groupId/);

    await ipc['tabs.close']({ tabId: opened.id }, sender(main));
    expect(calls.at(-1)).toEqual({ op: 'closeTab', args: [opened.id, 'user'] });
  });

  it('shows and hides the panel of the window that asks', async () => {
    const { main, host, core, placement } = setup();
    const ipc = hostIpc({ core, host });
    const tab = await core.openTab('c1');

    expect(ipc['panel.show']({ panelId: 'p1', tabId: tab.id, ...BOUNDS }, sender(main))).toEqual({
      shown: true,
      poppedOut: false,
    });
    expect(placement(tab.id)).toEqual({ kind: 'panel', windowId: main.id });
    ipc['panel.hide']({ panelId: 'other' }, sender(main));
    expect(placement(tab.id)?.kind).toBe('panel');
    ipc['panel.hide']({ panelId: 'p1' }, sender(main));
    expect(placement(tab.id)).toEqual({ kind: 'parked' });
    expect(() => ipc['panel.show']({ panelId: 'p1', tabId: tab.id }, {} as WebContents)).toThrow(/window/);
  });

  it('moves a group out and back, by tab or by group', async () => {
    const { main, host, core } = setup();
    const ipc = hostIpc({ core, host });
    const tab = await core.openTab('c1');

    ipc['pop.out']({ tabId: tab.id }, sender(main));
    expect(host.isPoppedOut('c1')).toBe(true);
    // The window loads the same interface entry as the window that asked.
    expect(fake.Browser.getAllWindows().at(-1)!.loaded).toBe(
      'file:///app/out/renderer/index.html#/browser-window?group=c1'
    );
    ipc['pop.in']({ groupId: 'c1' }, sender(main));
    expect(host.isPoppedOut('c1')).toBe(false);
  });

  it('offers the tab menu natively: separate window or put back, copy address, reload, close', async () => {
    const { main, host, core, calls } = setup();
    const ipc = hostIpc({ core, host });
    const tab = await core.openTab('c1', { url: 'https://example.com/a' });

    ipc['tab.menu']({ tabId: tab.id }, sender(main));
    const menu = fake.menus.at(-1)!;
    expect(menu.popped).toBe(1);
    const labels = menu.template.map((item) => item.label ?? item.type);
    expect(labels).toEqual([
      'preview.nativeBrowser.menu.popOut',
      'separator',
      'preview.nativeBrowser.menu.copyUrl',
      'preview.nativeBrowser.menu.reload',
      'separator',
      'preview.nativeBrowser.menu.closeTab',
    ]);
    menu.template[2].click?.();
    expect(fake.clipboard.text).toBe('https://example.com/a');
    menu.template[3].click?.();
    expect(calls.at(-1)).toEqual({ op: 'navigate', args: [tab.id, { type: 'reload' }, 'user'] });
    menu.template[0].click?.();
    expect(host.isPoppedOut('c1')).toBe(true);

    ipc['tab.menu']({ tabId: tab.id }, sender(main));
    expect(fake.menus.at(-1)!.template[0].label).toBe('preview.nativeBrowser.menu.popIn');
    fake.menus.at(-1)!.template[0].click?.();
    expect(host.isPoppedOut('c1')).toBe(false);
    fake.menus.at(-1)!.template[5].click?.();
    expect(calls.at(-1)).toEqual({ op: 'closeTab', args: [tab.id, 'user'] });
  });

  it('lets the user pick another group from a native menu', async () => {
    const { main, host, core } = setup();
    const ipc = hostIpc({ core, host });
    await core.openTab('c1');
    await core.openTab('user');

    const picking = ipc['group.menu']({ groupId: 'c1' }, sender(main)) as Promise<{ groupId: string | null }>;
    const menu = fake.menus.at(-1)!;
    expect(menu.template.map((item) => item.label)).toEqual([
      'preview.nativeBrowser.groupLabel {"name":"Page t1","count":1}',
      'preview.nativeBrowser.groupLabel {"name":"preview.nativeBrowser.groupUser","count":1}',
    ]);
    menu.template[1].click?.();
    await expect(picking).resolves.toEqual({ groupId: 'user' });
  });

  it('passes on activity questions and answers to the agent', async () => {
    const { main, host, core, calls } = setup();
    const ipc = hostIpc({ core, host });
    const tab = await core.openTab('c1');

    expect(ipc['activity.list']({ groupId: 'c1', limit: 5 }, sender(main))).toEqual({ entries: [] });
    expect(calls.at(-1)).toEqual({ op: 'activity', args: ['c1', 5] });
    ipc['ask.resolve']({ tabId: tab.id, attentionId: 'a1', outcome: 'done' }, sender(main));
    expect(calls.at(-1)).toEqual({ op: 'resolveAsk', args: [tab.id, 'a1', 'done'] });
    expect(() => ipc['ask.resolve']({ tabId: tab.id, attentionId: 'a1', outcome: 'maybe' }, sender(main))).toThrow();
  });

  it('works with a host that only has the contract’s members', async () => {
    const { main, core } = setup();
    const plain = { showInPanel: vi.fn(), popOut: vi.fn(), popIn: vi.fn(), dispose: vi.fn() };
    const ipc = hostIpc({ core, host: plain });
    const tab = await core.openTab('c1');

    ipc['panel.show']({ panelId: 'p', tabId: tab.id, ...BOUNDS }, sender(main));
    expect(plain.showInPanel).toHaveBeenCalledWith(main, tab.id, BOUNDS);
    ipc['panel.hide']({ panelId: 'p' }, sender(main));
    expect(plain.showInPanel).toHaveBeenLastCalledWith(main, null);
  });
});

describe('browser host: geometry', () => {
  it('scales by zoom and keeps the page inside the window', () => {
    expect(viewBounds({ x: 10, y: 20, width: 100, height: 50 }, 2, [1000, 700])).toEqual({
      x: 20,
      y: 40,
      width: 200,
      height: 100,
    });
    expect(viewBounds({ x: 900, y: 600, width: 500, height: 500 }, 1, [1000, 700])).toEqual({
      x: 900,
      y: 600,
      width: 100,
      height: 100,
    });
    expect(viewBounds({ x: 2000, y: 0, width: 10, height: 10 }, 1, [1000, 700])).toBeNull();
    expect(viewBounds({ x: 0, y: 0, width: 10, height: 10 }, Number.NaN, [1000, 700])).toEqual({
      x: 0,
      y: 0,
      width: 10,
      height: 10,
    });
  });

  it('accepts only real rectangles from a request', () => {
    expect(rectOf({ x: 1, y: 2, width: 3, height: 4, other: 'x' })).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    expect(rectOf({ x: 1, y: 2, width: 0, height: 4 })).toBeNull();
    expect(rectOf({ x: 'a', y: 2, width: 3, height: 4 })).toBeNull();
    expect(rectOf({})).toBeNull();
  });
});
