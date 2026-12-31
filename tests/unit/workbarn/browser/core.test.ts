import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ session: { fromPartition: () => ({}) }, WebContentsView: class {} }));

import { createBrowserCore, type BrowserCore } from '@process/services/workbarn/workspace/browser/core/BrowserCore';
import type { CorePlatform } from '@process/services/workbarn/workspace/browser/core/platform';
import type { PageEngine } from '@process/services/workbarn/workspace/browser/engine/PageEngine';
import { SCREEN_HOLD_MS } from '@process/services/workbarn/workspace/browser/core/memberTabs';
import { coreTools } from '@process/services/workbarn/workspace/browser/tools/registry';
import { setSay } from '@process/services/workbarn/workspace/browser/tools/phrases';
import type { BrowserEvent, TabInfo } from '@process/services/workbarn/workspace/browser/types';

/** A page as the core sees it: an address, a title, events, and a way for a popup to appear or the page to go away. */
class FakeContents extends EventEmitter {
  url = '';
  title = '';
  destroyed = false;
  audioMuted = false;
  audible = false;
  openHandler?: (details: { url: string }) => {
    action: string;
    createWindow?: (options: { webContents: FakeContents }) => unknown;
  };
  navigationHistory = { canGoBack: (): boolean => false, canGoForward: (): boolean => false };
  getURL(): string {
    return this.url;
  }
  getTitle(): string {
    return this.title;
  }
  isLoading(): boolean {
    return false;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  setAudioMuted(muted: boolean): void {
    this.audioMuted = muted;
  }
  isCurrentlyAudible(): boolean {
    return this.audible;
  }
  /** What Chromium reports when the page starts or stops making sound. */
  play(audible: boolean): void {
    this.audible = audible;
    this.emit('audio-state-changed', { audible });
  }
  setWindowOpenHandler(handler: FakeContents['openHandler']): void {
    this.openHandler = handler;
  }
  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('destroyed');
  }
  downloadURL(): void {}
}

type Fakes = {
  platform: CorePlatform;
  pages: FakeContents[];
  engines: Array<{ contents: FakeContents; fresh: Array<boolean | undefined>; navigated: string[] }>;
};

function fakes(): Fakes {
  const pages: FakeContents[] = [];
  const engines: Fakes['engines'] = [];
  const platform = {
    createView: (adopt?: unknown) => {
      const contents = (adopt as FakeContents | undefined) ?? new FakeContents();
      pages.push(contents);
      return { webContents: contents };
    },
    createEngine: (tabId: string, webContents: unknown) => {
      const contents = webContents as FakeContents;
      const record = {
        contents,
        fresh: [] as Array<boolean | undefined>,
        navigated: [] as string[],
        parked: [] as boolean[],
      };
      engines.push(record);
      return {
        tabId,
        webContents: contents,
        send: async () => ({}),
        cdp: { attached: true, on: () => () => undefined },
        dialogMode: 'auto',
        setParked: (parked: boolean) => record.parked.push(parked),
        dialogAnswer: 'accept',
        attach: async (options?: { fresh?: boolean }) => {
          record.fresh.push(options?.fresh);
          // What the real engine does for a view of our own: a blank first page.
          if (options?.fresh && !contents.url) {
            contents.url = 'about:blank';
            contents.emit('did-navigate');
          }
        },
        detach: () => undefined,
        navigate: async (action: { type: string; url?: string }) => {
          if (action.type === 'url' && action.url?.includes('/self-signed')) {
            // What Chromium does for a certificate it cannot verify: ask the app, then fail the load.
            contents.emit(
              'certificate-error',
              { preventDefault: () => undefined },
              action.url,
              'net::ERR_CERT_AUTHORITY_INVALID',
              { fingerprint: 'sha256/abc', issuerName: 'FortiGate' },
              () => undefined,
              true
            );
            return { url: contents.url, title: contents.title, error: 'ERR_CERT_AUTHORITY_INVALID (-202)' };
          }
          if (action.type === 'url' && action.url) {
            record.navigated.push(action.url);
            contents.url = action.url;
            contents.title = `Title of ${action.url}`;
            contents.emit('did-navigate');
          }
          return { url: contents.url, title: contents.title };
        },
      } as unknown as PageEngine;
    },
    onDownload: () => () => undefined,
    fetch: async () => new Response('{}'),
  } as unknown as CorePlatform;
  return { platform, pages, engines };
}

/** DNS of a host on the internet. */
const PUBLIC = async (): Promise<string[]> => ['93.184.216.34'];
const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const agent = (summary: string) => ({ actor: 'agent' as const, tool: 'test', summary });

describe('browser core', () => {
  let core: BrowserCore | undefined;
  afterEach(async () => {
    await core?.dispose();
    core = undefined;
  });
  const start = (options: Partial<Parameters<typeof createBrowserCore>[0]> = {}): Fakes => {
    const made = fakes();
    core = createBrowserCore({ dataDir: 'unused', platform: made.platform, ...options });
    return made;
  };

  describe('certificates of local network devices', () => {
    const setup = () => {
      const made = fakes();
      const trust = vi.fn<(isTrusted: (host: string, fingerprint: string) => boolean) => void>();
      core = createBrowserCore({
        dataDir: 'unused',
        platform: { ...made.platform, trustCertificates: trust },
        lookupHost: PUBLIC,
      });
      return { ...made, trust };
    };
    const certificateError = (page: FakeContents, url: string, isMainFrame = true): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        const event = { preventDefault: vi.fn() };
        page.emit(
          'certificate-error',
          event,
          url,
          'net::ERR_CERT_AUTHORITY_INVALID',
          { fingerprint: 'sha256/abc', issuerName: 'FortiGate' },
          resolve,
          isMainFrame
        );
        expect(event.preventDefault).toHaveBeenCalled();
      });

    it('answers a certificate error on a later turn of the event loop, never while the event is still being raised', async () => {
      // Electron 45 crashes the whole app when the answer comes back at once or in a microtask.
      const made = setup();
      await core!.openTab('conv-a', { url: 'https://example.com/', actor: 'agent' });
      const answered = vi.fn();
      made.engines[0].contents.emit(
        'certificate-error',
        { preventDefault: vi.fn() },
        'https://ads.example/frame',
        'net::ERR_CERT_DATE_INVALID',
        { fingerprint: 'sha256/abc', issuerName: 'Expired CA' },
        answered,
        false
      );
      expect(answered).not.toHaveBeenCalled();
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      expect(answered).not.toHaveBeenCalled();
      await new Promise((resolve) => setImmediate(resolve));
      await vi.waitFor(() => expect(answered).toHaveBeenCalledWith(false));

      // A request that is gone by then (its page closed in between) makes the answer throw: that stays inside.
      const gone = vi.fn(() => {
        throw new Error('Object has been destroyed');
      });
      const failures: unknown[] = [];
      const onFailure = (error: unknown): void => void failures.push(error);
      process.on('uncaughtException', onFailure);
      try {
        made.engines[0].contents.emit(
          'certificate-error',
          { preventDefault: vi.fn() },
          'https://ads.example/frame',
          'net::ERR_CERT_DATE_INVALID',
          { fingerprint: 'sha256/abc', issuerName: 'Expired CA' },
          gone,
          false
        );
        await vi.waitFor(() => expect(gone).toHaveBeenCalledWith(false));
        await new Promise((resolve) => setImmediate(resolve));
        expect(failures).toEqual([]);
      } finally {
        process.off('uncaughtException', onFailure);
      }
    });

    it('asks the user about a local device, remembers the certificate and opens the page again', async () => {
      const made = setup();
      const tab = await core!.openTab('conv-a', { url: 'https://example.com/', actor: 'agent' });
      const page = made.engines[0].contents;
      expect(made.trust).toHaveBeenCalledTimes(1);

      expect(await certificateError(page, 'https://bank.example/')).toBe(false);
      expect(await certificateError(page, 'https://192.168.1.99:8443/', false)).toBe(false);
      expect(core!.tab(tab.id)?.attention).toBeUndefined();

      expect(await certificateError(page, 'https://192.168.1.99:8443/')).toBe(false);
      const attention = core!.tab(tab.id)?.attention;
      expect(attention).toMatchObject({ kind: 'certificate', prompt: '192.168.1.99:8443 · abc' });
      await certificateError(page, 'https://192.168.1.99:8443/');
      expect(core!.tab(tab.id)?.attention?.id).toBe(attention!.id);

      core!.resolveAsk(tab.id, attention!.id, 'done');
      await later(10);
      expect(core!.certificates()).toEqual([
        { host: '192.168.1.99', fingerprint: 'sha256/abc', issuer: 'FortiGate', addedAt: expect.any(Number) },
      ]);
      expect(made.engines[0].navigated.at(-1)).toBe('https://192.168.1.99:8443/');
      expect(await certificateError(page, 'https://192.168.1.99:8443/', false)).toBe(true);
      // Direct requests of the session learn it too.
      const isTrusted = made.trust.mock.calls.at(-1)![0];
      expect(isTrusted('192.168.1.99', 'sha256/abc')).toBe(true);
      expect(isTrusted('192.168.1.99', 'sha256/other')).toBe(false);

      expect(core!.forgetCertificate('192.168.1.99', 'sha256/abc')).toBe(true);
      expect(core!.forgetCertificate('192.168.1.99', 'sha256/abc')).toBe(false);
      expect(isTrusted('192.168.1.99', 'sha256/abc')).toBe(false);
      expect(await certificateError(page, 'https://192.168.1.99:8443/', false)).toBe(false);
    });

    it('remembers nothing when the user cancels', async () => {
      const made = setup();
      const tab = await core!.openTab('conv-a', { url: 'https://example.com/', actor: 'agent' });
      await certificateError(made.engines[0].contents, 'https://fortigate/');
      const attention = core!.tab(tab.id)!.attention!;
      core!.resolveAsk(tab.id, attention.id, 'cancelled');
      await later(10);
      expect(core!.certificates()).toEqual([]);
      expect(core!.tab(tab.id)?.attention).toBeUndefined();
    });

    it('tells an agent to wait for the user, or that the site is refused', async () => {
      setup();
      const tab = await core!.openTab('conv-a', { url: 'https://example.com/', actor: 'agent' });
      await expect(
        core!.navigate(tab.id, { type: 'url', url: 'https://10.0.0.1/self-signed' }, 'agent')
      ).rejects.toThrow(/being asked in the browser/);
      expect(core!.tab(tab.id)?.attention?.kind).toBe('certificate');
      await expect(
        core!.navigate(tab.id, { type: 'url', url: 'https://bad.example/self-signed' }, 'agent')
      ).rejects.toThrow(/not valid/);
    });
  });

  it('keeps tabs in the group that opened them and marks the current one', async () => {
    start();
    const first = await core!.openTab('conv-a', { url: 'https://example.com/a', actor: 'agent' });
    const second = await core!.openTab('conv-a', { url: 'https://example.com/b', actor: 'agent' });
    const other = await core!.openTab('conv-b', { url: 'https://example.com/c', actor: 'agent' });
    expect(core!.tabs('conv-a').map((tab) => tab.id)).toEqual([first.id, second.id]);
    expect(core!.tabs('conv-b').map((tab) => tab.id)).toEqual([other.id]);
    expect(core!.activeTab('conv-a')?.id).toBe(second.id);
    expect(core!.tab(first.id)).toMatchObject({ url: 'https://example.com/a', placement: { kind: 'parked' } });
    core!.activateTab(first.id);
    expect(core!.activeTab('conv-a')?.id).toBe(first.id);
  });

  it('refuses addresses that are not web pages and a group that is full', async () => {
    start({ maxTabsPerGroup: 2 });
    await expect(core!.openTab('conv-a', { url: 'file:///C:/secret.txt', actor: 'agent' })).rejects.toThrow(/http/);
    await core!.openTab('conv-a');
    await core!.openTab('conv-a');
    await expect(core!.openTab('conv-a')).rejects.toThrow(/tabs open/);
  });

  it('tells the page engine whether a window shows the page', async () => {
    const made = start();
    const tab = await core.openTab('c1', { url: 'https://example.com/' });
    const { parked } = made.engines[0];
    expect(parked.at(-1)).toBe(true);
    core.setPlacement(tab.id, { kind: 'panel', windowId: 1 });
    expect(parked.at(-1)).toBe(false);
    core.setPlacement(tab.id, { kind: 'parked' });
    expect(parked.at(-1)).toBe(true);
  });

  it('runs operations of one tab in order and of different tabs at the same time', async () => {
    start();
    const a = await core!.openTab('conv-a');
    const b = await core!.openTab('conv-b');
    const log: string[] = [];
    const slow = (name: string, ms: number) => async (): Promise<string> => {
      log.push(`start ${name}`);
      await later(ms);
      log.push(`end ${name}`);
      return name;
    };
    const results = await Promise.all([
      core!.run(a.id, agent('a1'), slow('a1', 40)),
      core!.run(a.id, agent('a2'), slow('a2', 5)),
      core!.run(b.id, agent('b1'), slow('b1', 10)),
    ]);
    expect(results).toEqual(['a1', 'a2', 'b1']);
    // Same tab: a2 waits for a1. Other tab: b1 starts before a1 has ended.
    expect(log.indexOf('start a2')).toBeGreaterThan(log.indexOf('end a1'));
    expect(log.indexOf('start b1')).toBeLessThan(log.indexOf('end a1'));
  });

  it('shows a running operation as busy and records how it ended', async () => {
    start();
    const events: BrowserEvent[] = [];
    const tab = await core!.openTab('conv-a');
    core!.on((event) => events.push(event));
    let busy: TabInfo['busy'];
    await core!.run(tab.id, agent('click "Sign in"'), async () => {
      busy = core!.tab(tab.id)?.busy;
    });
    await expect(
      core!.run(tab.id, agent('read page'), async () => {
        throw new Error('the page is gone');
      })
    ).rejects.toThrow('the page is gone');
    expect(busy).toEqual({ actor: 'agent', label: 'click "Sign in"' });
    expect(core!.tab(tab.id)?.busy).toBeUndefined();
    const entries = core!.activity('conv-a');
    expect(entries.map((entry) => [entry.summary, entry.status])).toEqual([
      ['click "Sign in"', 'ok'],
      ['read page', 'failed'],
    ]);
    expect(entries[1].error).toContain('the page is gone');
    expect(events.some((event) => event.type === 'activity' && event.entry.status === 'running')).toBe(true);
  });

  it('moves the tabs of one group into another (an anonymous caller turns out to be a conversation)', async () => {
    start();
    const tab = await core!.openTab('anon:1', { url: 'https://example.com/', actor: 'agent' });
    await core!.run(tab.id, agent('read page'), async () => undefined);
    const events: BrowserEvent[] = [];
    core!.on((event) => events.push(event));
    core!.adoptGroup('anon:1', 'conv-a');
    expect(core!.tabs('anon:1')).toEqual([]);
    expect(core!.tab(tab.id)?.groupId).toBe('conv-a');
    expect(core!.activeTab('conv-a')?.id).toBe(tab.id);
    expect(core!.activity('conv-a').map((entry) => entry.summary)).toContain('read page');
    expect(events.filter((event) => event.type === 'tabs').map((event) => event.groupId)).toEqual(['anon:1', 'conv-a']);
  });

  it('hands a page to the user and continues when they say they are done', async () => {
    start();
    const tab = await core!.openTab('conv-a');
    const answer = core!.ask(tab.id, { prompt: 'Please sign in', kind: 'login' });
    const attention = core!.tab(tab.id)?.attention;
    expect(attention).toMatchObject({ prompt: 'Please sign in', kind: 'login' });
    core!.resolveAsk(tab.id, attention!.id, 'done');
    await expect(answer).resolves.toBe('done');
    expect(core!.tab(tab.id)?.attention).toBeUndefined();
    await expect(core!.ask(tab.id, { prompt: 'Again', kind: 'other', timeoutMs: 20 })).resolves.toBe('timeout');
  });

  it('turns a popup into a child tab and goes back to its opener when the popup closes itself', async () => {
    const made = start();
    const opener = await core!.openTab('conv-a', { url: 'https://example.com/', actor: 'agent' });
    const popup = new FakeContents();
    popup.url = 'https://accounts.example.com/signin';
    const decision = made.pages[0].openHandler!({ url: popup.url });
    expect(decision.action).toBe('allow');
    decision.createWindow!({ webContents: popup });
    const child = core!.tabs('conv-a').find((tab) => tab.openerId === opener.id);
    expect(child).toMatchObject({ url: popup.url, active: true });
    // A popup keeps the page Chromium made for it: it is not replaced by a blank one.
    expect(made.engines[1].fresh).toEqual([false]);
    popup.close();
    await later(0);
    expect(core!.tab(child!.id)).toBeUndefined();
    expect(core!.activeTab('conv-a')?.id).toBe(opener.id);
    // Not a web address: no popup.
    expect(made.pages[0].openHandler!({ url: 'file:///C:/x' }).action).toBe('deny');
  });

  it('opens every page muted, popups too, and keeps the sound the user turned on across sleep', async () => {
    let clock = 1_000_000;
    const made = start({ sleepAfterMs: 1000, sweepEveryMs: 10, now: () => clock });
    const tab = await core!.openTab('conv-a', { url: 'https://video.example/watch', actor: 'agent' });
    expect(made.pages[0].audioMuted).toBe(true);
    expect(core!.tab(tab.id)).toMatchObject({ muted: true, audible: false });

    // A page playing while muted is shown as playing, still muted.
    const events: BrowserEvent[] = [];
    core!.on((event) => events.push(event));
    made.pages[0].play(true);
    expect(core!.tab(tab.id)).toMatchObject({ muted: true, audible: true });
    expect(events.some((event) => event.type === 'tabs')).toBe(true);

    const popup = new FakeContents();
    popup.url = 'https://video.example/popup';
    made.pages[0].openHandler!({ url: popup.url }).createWindow!({ webContents: popup });
    expect(popup.audioMuted).toBe(true);

    // The user turns the sound on; it stays on when the tab sleeps and wakes.
    expect(core!.setMuted(tab.id, false)).toMatchObject({ muted: false });
    expect(made.pages[0].audioMuted).toBe(false);
    clock += 5000;
    await later(60);
    expect(core!.tab(tab.id)).toMatchObject({ asleep: true, muted: false });
    await core!.run(tab.id, agent('read page'), async () => undefined);
    expect(made.pages.at(-1)!.audioMuted).toBe(false);

    core!.setMuted(tab.id, true);
    expect(made.pages.at(-1)!.audioMuted).toBe(true);
  });

  it('puts an unused tab to sleep and wakes it at its own address for the next operation', async () => {
    let clock = 1_000_000;
    const made = start({ sleepAfterMs: 1000, sweepEveryMs: 10, now: () => clock });
    const tab = await core!.openTab('conv-a', { url: 'https://example.com/report', actor: 'agent' });
    clock += 5000;
    await later(60);
    expect(core!.tab(tab.id)).toMatchObject({ asleep: true, url: 'https://example.com/report' });
    expect(core!.view(tab.id)).toBeUndefined();
    expect(made.pages[0].destroyed).toBe(true);

    const seen = await core!.run(
      tab.id,
      agent('read page'),
      async (page) => (page.webContents as unknown as FakeContents).url
    );
    expect(seen).toBe('https://example.com/report');
    expect(core!.tab(tab.id)).toMatchObject({ asleep: false, url: 'https://example.com/report' });
    // The new page starts blank, then loads the tab's address — the blank page never becomes the tab's address.
    expect(made.engines[1].fresh).toEqual([true]);
    expect(made.engines[1].navigated).toEqual(['https://example.com/report']);
  });

  it('words the lines of its own operations in English, or as the installed translator says', async () => {
    start();
    const lines = (): string[] => core!.activity('conv-a').map((entry) => entry.summary);
    try {
      const tab = await core!.openTab('conv-a', { url: 'https://example.com/a?token=abc', actor: 'agent' });
      await core!.navigate(tab.id, { type: 'url', url: 'https://shop.example.com/orders' }, 'user');
      await core!.navigate(tab.id, { type: 'reload' }, 'user');
      await core!.navigate(tab.id, { type: 'back' }, 'user');
      await core!.closeTab(tab.id, 'user');
      const blank = await core!.openTab('conv-a');
      await core!.closeTab(blank.id, 'user');
      expect(lines()).toEqual([
        'open example.com',
        'open shop.example.com',
        'reload the page',
        'go back',
        'close Title of https://shop.example.com/orders',
        'close about:blank',
      ]);

      setSay((key, params) =>
        key === 'open' ? `打开 ${params?.url}` : key === 'close' ? `关闭 ${params?.title}` : ''
      );
      const next = await core!.openTab('conv-a', { url: 'https://example.com/b', actor: 'agent' });
      await core!.navigate(next.id, { type: 'forward' }, 'user');
      await core!.closeTab(next.id, 'user');
      // A phrase the translator does not have stays English.
      expect(lines().slice(6)).toEqual(['打开 example.com', 'go forward', '关闭 Title of https://example.com/b']);
    } finally {
      setSay();
    }
  });

  it('closes tabs and whole groups, and tells the listeners', async () => {
    const made = start();
    const a = await core!.openTab('conv-a');
    const b = await core!.openTab('conv-a');
    const events: BrowserEvent[] = [];
    core!.on((event) => events.push(event));
    await core!.closeTab(b.id, 'user');
    expect(core!.tabs('conv-a').map((tab) => tab.id)).toEqual([a.id]);
    expect(core!.activeTab('conv-a')?.id).toBe(a.id);
    expect(made.pages[1].destroyed).toBe(true);
    await core!.closeGroup('conv-a');
    expect(core!.tabs('conv-a')).toEqual([]);
    expect(made.pages[0].destroyed).toBe(true);
    expect(() => core!.run(a.id, agent('read page'), async () => undefined)).toThrow(/no tab/);
    expect(events.some((event) => event.type === 'tabs' && event.groupId === 'conv-a' && event.tabs.length === 0)).toBe(
      true
    );
  });

  describe('the members of a group chat in one tab group', () => {
    const chat = (worker: string) => ({ groupId: 'chat', worker });
    const tools = (): ((name: string, args: Record<string, unknown>, worker: string) => Promise<string>) => {
      const all = new Map(coreTools({ core: core!, dataDir: 'unused' }).map((tool) => [tool.name, tool]));
      return async (name, args, worker) => (await all.get(name)!.handler(args, chat(worker))).text;
    };
    const at = (url: string): TabInfo => core!.tabs('chat').find((tab) => tab.url === url)!;

    it('puts what a member opened before the panel was linked on screen, instead of an empty tab', async () => {
      start();
      // The reported case: the panel had opened a blank page while the member handed its sign-in page to the user.
      await core!.openTab('chat', { actor: 'user' });
      const page = await core!.openTab('member-1', { url: 'https://pay.example/', actor: 'agent' });
      await core!.openTab('member-1', { url: 'https://shop.example/', actor: 'agent' });
      void core!.ask(page.id, { prompt: 'Please sign in', kind: 'login' });

      core!.adoptGroup('member-1', 'chat', 'member-1');

      expect(core!.activeTab('chat')).toMatchObject({
        id: page.id,
        worker: 'member-1',
        attention: { prompt: 'Please sign in' },
      });
    });

    it('lets members work at the same time, each on its own page', async () => {
      start();
      const call = tools();
      await Promise.all([
        call('browser_navigate', { url: 'https://one.example/' }, 'member-1'),
        call('browser_navigate', { url: 'https://two.example/' }, 'member-2'),
      ]);
      await call('browser_navigate', { url: 'https://one.example/next' }, 'member-1');

      expect(core!.tabs('chat').map((tab) => [tab.url, tab.worker])).toEqual([
        ['https://one.example/next', 'member-1'],
        ['https://two.example/', 'member-2'],
      ]);
      expect(core!.currentTab('chat', 'member-1')?.id).toBe(at('https://one.example/next').id);
      expect(core!.currentTab('chat', 'member-2')?.id).toBe(at('https://two.example/').id);
      const list = await call('browser_tabs', {}, 'member-2');
      expect(list).toContain("one.example/next (on screen, another member's tab)");
      expect(list).toContain('two.example/ (current)');
    });

    it('starts in the empty tab the user has open, and looks at the page the user shows', async () => {
      start();
      const call = tools();
      const blank = await core!.openTab('chat', { actor: 'user' });
      expect(core!.currentTab('chat', 'member-2')?.id).toBe(blank.id);
      await call('browser_navigate', { url: 'https://one.example/' }, 'member-1');
      expect(core!.tabs('chat')).toHaveLength(1);
      expect(core!.activeTab('chat')).toMatchObject({ id: blank.id, url: 'https://one.example/', worker: 'member-1' });
      expect(core!.currentTab('chat', 'member-2')?.id).toBe(blank.id);
    });

    it('keeps a page that waits for the user on screen, whatever the other members do', async () => {
      let time = 0;
      start({ now: () => time });
      const call = tools();
      await call('browser_navigate', { url: 'https://pay.example/' }, 'member-1');
      const pay = at('https://pay.example/');
      const answer = core!.ask(pay.id, { prompt: 'Please sign in', kind: 'login' });
      time += SCREEN_HOLD_MS * 4;

      await call('browser_navigate', { url: 'https://two.example/' }, 'member-2');
      await call('browser_tabs', { action: 'open', url: 'https://three.example/' }, 'member-2');
      const second = core!.ask(at('https://three.example/').id, { prompt: 'Captcha', kind: 'captcha' });
      expect(core!.activeTab('chat')?.id).toBe(pay.id);
      expect(await call('browser_tabs', { action: 'close', tab: pay.id }, 'member-2')).toContain('Another member');
      expect(core!.tab(pay.id)).toBeDefined();

      core!.resolveAsk(pay.id, core!.tab(pay.id)!.attention!.id, 'done');
      await expect(answer).resolves.toBe('done');
      // The user goes on to the other request, or anywhere else, by a click of their own.
      core!.activateTab(at('https://three.example/').id);
      expect(core!.activeTab('chat')?.attention?.prompt).toBe('Captcha');
      core!.resolveAsk(at('https://three.example/').id, core!.activeTab('chat')!.attention!.id, 'cancelled');
      await expect(second).resolves.toBe('cancelled');
    });

    it('shows another member’s new page once the one on screen has been quiet for a while', async () => {
      let time = 0;
      start({ now: () => time });
      const call = tools();
      await call('browser_navigate', { url: 'https://one.example/' }, 'member-1');
      await call('browser_navigate', { url: 'https://two.example/' }, 'member-2');
      expect(core!.activeTab('chat')?.url).toBe('https://one.example/');
      time += SCREEN_HOLD_MS;
      await call('browser_navigate', { url: 'https://two.example/next' }, 'member-2');
      expect(core!.activeTab('chat')?.url).toBe('https://two.example/next');
    });

    it('follows a member into the popup it opened and back, and never into another member’s', async () => {
      const made = start();
      const call = tools();
      await call('browser_navigate', { url: 'https://one.example/' }, 'member-1');
      await call('browser_navigate', { url: 'https://two.example/' }, 'member-2');
      const popup = new FakeContents();
      popup.url = 'https://accounts.example/';
      made.pages[1].openHandler!({ url: popup.url }).createWindow!({ webContents: popup });
      expect(core!.currentTab('chat', 'member-2')).toMatchObject({ url: popup.url, worker: 'member-2' });
      expect(core!.currentTab('chat', 'member-1')?.url).toBe('https://one.example/');
      expect(core!.activeTab('chat')?.url).toBe('https://one.example/');
      popup.close();
      await later(0);
      expect(core!.currentTab('chat', 'member-2')?.url).toBe('https://two.example/');
    });
  });
});
