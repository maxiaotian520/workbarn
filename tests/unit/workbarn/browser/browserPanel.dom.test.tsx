import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '@/renderer/services/i18n/locales/en-US/preview.json';

/** Keys are shown as they are (with their values), and only keys the English locale really has "exist". */
const sentence = (key: string): unknown =>
  key
    .replace(/^preview\./, '')
    .split('.')
    .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], en);
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => (params ? `${key} ${JSON.stringify(params)}` : key),
    i18n: { exists: (key: string) => typeof sentence(key) === 'string' },
  }),
}));

import BrowserPanel from '@/renderer/pages/conversation/Preview/browser/native/BrowserPanel';
import NativePreviewBrowser from '@/renderer/pages/conversation/Preview/browser/NativePreviewBrowser';
import {
  conversationOfPath,
  loadBrowserEngine,
  noteViewedConversation,
  requestBrowserOpen,
  resetBrowserEngine,
} from '@/renderer/pages/conversation/Preview/browser/native/browserApi';
import { isCovered } from '@/renderer/pages/conversation/Preview/browser/native/useNativeSurface';
import { NOTICE_MS } from '@/renderer/pages/conversation/Preview/browser/native/useBrowserGroup';
import type {
  BrowserActivity,
  BrowserEvent,
  BrowserTab,
} from '@/renderer/pages/conversation/Preview/browser/native/types';

const tab = (id: string, extra: Partial<BrowserTab> = {}): BrowserTab => ({
  id,
  groupId: 'c1',
  url: `https://${id}.example/`,
  title: `Page ${id}`,
  loading: false,
  canGoBack: false,
  canGoForward: false,
  muted: true,
  audible: false,
  createdAt: 1,
  lastUsedAt: 1,
  asleep: false,
  active: false,
  placement: { kind: 'parked' },
  ...extra,
});

const step = (id: string, extra: Partial<BrowserActivity> = {}): BrowserActivity => ({
  id,
  at: Number(id.replace(/\D/g, '')) || 1,
  tabId: 'a',
  groupId: 'c1',
  actor: 'agent',
  tool: 'browser_act',
  summary: `step ${id}`,
  status: 'ok',
  ms: 1200,
  ...extra,
});

/** The main process as the frame sees it. */
const main = {
  tabs: [] as BrowserTab[],
  poppedOut: false,
  otherGroups: {} as Record<string, number>,
  activity: [] as BrowserActivity[],
  panel: { shown: true, poppedOut: false },
  pick: null as string | null,
  engine: 'native',
  listener: null as null | ((event: unknown) => void),
  request: vi.fn(),
};
const answer = async (_action: string, payload: Record<string, unknown> = {}): Promise<unknown> => {
  switch (payload.op) {
    case 'config':
      return { engine: main.engine };
    case 'tabs.list':
      return {
        tabs: main.tabs.filter((item) => item.groupId === payload.groupId),
        poppedOut: main.poppedOut,
        otherGroups: main.otherGroups,
      };
    case 'activity.list':
      return { entries: main.activity };
    case 'panel.show':
      return main.panel;
    case 'group.menu':
      return { groupId: main.pick };
    default:
      return null;
  }
};
const sent = (op: string): Array<Record<string, unknown>> =>
  main.request.mock.calls.map((call) => call[1] as Record<string, unknown>).filter((payload) => payload?.op === op);
const emit = (event: BrowserEvent): void => act(() => main.listener?.(event));

const SURFACE = { x: 10, y: 120, width: 600, height: 400 };
const rect = (box: { x: number; y: number; width: number; height: number }): DOMRect =>
  ({
    ...box,
    left: box.x,
    top: box.y,
    right: box.x + box.width,
    bottom: box.y + box.height,
    toJSON: () => box,
  }) as DOMRect;

beforeEach(() => {
  Object.assign(main, {
    tabs: [tab('a', { active: true, canGoBack: true }), tab('b')],
    poppedOut: false,
    otherGroups: {},
    activity: [],
    panel: { shown: true, poppedOut: false },
    pick: null,
    engine: 'native',
    listener: null,
  });
  main.request.mockReset().mockImplementation(answer);
  window.workbarnAPI = {
    request: main.request,
    onBrowserEvent: (listener) => {
      main.listener = listener;
      return () => {
        main.listener = null;
      };
    },
  };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid === 'browser-surface') return rect(SURFACE);
    if (this.dataset.box) return rect(JSON.parse(this.dataset.box) as typeof SURFACE);
    return rect({ x: 0, y: 0, width: 0, height: 0 });
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete window.workbarnAPI;
  resetBrowserEngine();
  document.body.innerHTML = '';
});

const open = async (props: Partial<React.ComponentProps<typeof BrowserPanel>> = {}) => {
  const view = render(<BrowserPanel groupId='c1' {...props} />);
  await waitFor(() => expect(sent('tabs.list')).toHaveLength(1));
  await screen.findByTestId(main.tabs.length ? `browser-tab-${main.tabs[0].id}` : 'browser-empty');
  return view;
};

describe('browser frame: tab strip', () => {
  it('lists the group’s tabs and marks the one on screen', async () => {
    await open();
    expect(screen.getByTestId('browser-tab-a')).toHaveTextContent('Page a');
    expect(screen.getByTestId('browser-tab-a')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('browser-tab-b')).toHaveAttribute('aria-selected', 'false');
    expect(sent('tabs.list')[0]).toMatchObject({ groupId: 'c1' });
  });

  it('shows what each tab is doing: waiting for the user, driven by the AI, loading, asleep', async () => {
    main.tabs = [
      tab('a', { active: true, busy: { actor: 'agent', label: 'click "Sign in"' } }),
      tab('b', { attention: { id: 'q1', prompt: 'Please sign in', kind: 'login' } }),
      tab('c', { loading: true }),
      tab('d', { asleep: true }),
      tab('e', { title: '', url: 'about:blank' }),
    ];
    await open();
    expect(screen.getByTestId('browser-tab-a')).toContainElement(screen.getByTestId('browser-tab-busy'));
    expect(screen.getByTestId('browser-tab-b')).toContainElement(screen.getByTestId('browser-tab-attention'));
    expect(screen.getByTestId('browser-tab-c')).toContainElement(screen.getByTestId('browser-tab-loading'));
    expect(screen.getByTestId('browser-tab-d')).toContainElement(screen.getByTestId('browser-tab-asleep'));
    expect(screen.getByTestId('browser-tab-e')).toHaveTextContent('preview.nativeBrowser.newTab');
  });

  it('switches, closes and opens tabs, and asks for the native menu on right click', async () => {
    await open();
    fireEvent.click(screen.getByTestId('browser-tab-b'));
    expect(sent('tabs.activate')).toEqual([{ op: 'tabs.activate', tabId: 'b' }]);

    fireEvent.click(screen.getByTestId('browser-tab-close-b'));
    expect(sent('tabs.close')).toEqual([{ op: 'tabs.close', tabId: 'b' }]);
    // Closing does not also switch to the tab.
    expect(sent('tabs.activate')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('browser-new-tab'));
    expect(sent('tabs.open')).toEqual([{ op: 'tabs.open', groupId: 'c1', url: undefined }]);

    fireEvent.contextMenu(screen.getByTestId('browser-tab-a'));
    expect(sent('tab.menu')).toEqual([{ op: 'tab.menu', tabId: 'a' }]);
  });

  it('follows the tab lists the main process sends, for its own group only', async () => {
    await open();
    emit({ type: 'tabs', groupId: 'c1', tabs: [tab('b', { active: true, title: 'Renamed' })] });
    expect(screen.queryByTestId('browser-tab-a')).toBeNull();
    expect(screen.getByTestId('browser-tab-b')).toHaveTextContent('Renamed');

    emit({ type: 'tabs', groupId: 'c2', tabs: [tab('z', { groupId: 'c2' })] });
    expect(screen.queryByTestId('browser-tab-z')).toBeNull();
    // Another group has tabs now: the frame offers to look at them.
    expect(screen.getByTestId('browser-groups')).toBeInTheDocument();
  });

  it('offers a start when the group has no tab', async () => {
    main.tabs = [];
    await open();
    fireEvent.click(screen.getByTestId('browser-empty-new'));
    expect(sent('tabs.open')).toHaveLength(1);
  });

  it('shows a close button only where the page gives it one', async () => {
    const onClose = vi.fn();
    const view = await open();
    expect(screen.queryByTestId('browser-close')).toBeNull();
    view.rerender(<BrowserPanel groupId='c1' onClose={onClose} />);
    fireEvent.click(screen.getByTestId('browser-close'));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('browser frame: address bar', () => {
  const type = (text: string): void => {
    const input = screen.getByTestId('browser-address');
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
  };

  it('shows the page address and goes to a URL, a bare host or a search', async () => {
    await open();
    await waitFor(() => expect(screen.getByTestId('browser-address')).toHaveValue('https://a.example/'));

    type('example.com/path');
    type('how to fold a map');
    expect(sent('nav')).toEqual([
      { op: 'nav', tabId: 'a', action: 'url', url: 'https://example.com/path' },
      { op: 'nav', tabId: 'a', action: 'url', url: 'https://www.bing.com/search?q=how%20to%20fold%20a%20map' },
    ]);
  });

  it('keeps what the user is typing when the page address changes, and takes it over afterwards', async () => {
    await open();
    const input = screen.getByTestId('browser-address');
    fireEvent.change(input, { target: { value: 'half an addr' } });
    emit({ type: 'tabs', groupId: 'c1', tabs: [tab('a', { active: true, url: 'https://a.example/next' })] });
    expect(input).toHaveValue('half an addr');
    fireEvent.blur(input);
    expect(input).toHaveValue('https://a.example/next');
  });

  it('goes back, forward, reloads and stops according to the page', async () => {
    await open();
    expect(screen.getByTestId('browser-back')).not.toBeDisabled();
    expect(screen.getByTestId('browser-forward')).toBeDisabled();
    fireEvent.click(screen.getByTestId('browser-back'));
    fireEvent.click(screen.getByTestId('browser-reload'));
    expect(sent('nav').map((payload) => payload.action)).toEqual(['back', 'reload']);

    emit({ type: 'tabs', groupId: 'c1', tabs: [tab('a', { active: true, loading: true })] });
    expect(screen.queryByTestId('browser-reload')).toBeNull();
    fireEvent.click(screen.getByTestId('browser-stop'));
    expect(sent('nav').at(-1)).toMatchObject({ action: 'stop' });
  });

  it('starts muted and turns the sound of the tab on and off from the address bar', async () => {
    await open();
    const sound = screen.getByTestId('browser-sound');
    expect(sound).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(sound);
    expect(sent('tabs.mute').at(-1)).toMatchObject({ tabId: 'a', muted: false });

    emit({ type: 'tabs', groupId: 'c1', tabs: [tab('a', { active: true, muted: false, audible: true })] });
    expect(screen.getByTestId('browser-sound')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByTestId('browser-sound'));
    expect(sent('tabs.mute').at(-1)).toMatchObject({ tabId: 'a', muted: true });
  });

  it('opens a tab for an address typed while the group is empty', async () => {
    main.tabs = [];
    await open();
    type('example.com');
    expect(sent('tabs.open')).toEqual([{ op: 'tabs.open', groupId: 'c1', url: 'https://example.com' }]);
  });
});

describe('browser frame: the page’s place', () => {
  it('tells the main process where the page goes, and that it is gone when the frame closes', async () => {
    const view = await open();
    await waitFor(() => expect(sent('panel.show')).toHaveLength(1));
    expect(sent('panel.show')[0]).toMatchObject({ tabId: 'a', ...SURFACE });
    const panelId = sent('panel.show')[0].panelId;
    expect(panelId).toBeTruthy();

    // Switching tabs is one request for the same panel: the host swaps the pages.
    emit({ type: 'tabs', groupId: 'c1', tabs: [tab('a'), tab('b', { active: true })] });
    await waitFor(() => expect(sent('panel.show')).toHaveLength(2));
    expect(sent('panel.show')[1]).toMatchObject({ tabId: 'b', panelId });
    expect(sent('panel.hide')).toHaveLength(0);

    view.unmount();
    expect(sent('panel.hide')).toEqual([{ op: 'panel.hide', panelId }]);
  });

  it('takes the page away while a dialog is open over the interface, and puts it back after', async () => {
    await open();
    await waitFor(() => expect(sent('panel.show')).toHaveLength(1));

    const dialog = document.createElement('div');
    dialog.className = 'arco-modal-wrapper';
    document.body.appendChild(dialog);
    await waitFor(() => expect(sent('panel.hide')).toHaveLength(1));

    dialog.style.display = 'none';
    await waitFor(() => expect(sent('panel.show')).toHaveLength(2));
  });

  it('counts menus that reach into the page as covering it, tooltips and far-away menus not', () => {
    const area = rect(SURFACE);
    const add = (className: string, box: typeof SURFACE): HTMLElement => {
      const element = document.createElement('div');
      element.className = className;
      element.dataset.box = JSON.stringify(box);
      document.body.appendChild(element);
      return element;
    };
    add('arco-trigger arco-tooltip', { x: 20, y: 130, width: 80, height: 30 });
    add('arco-trigger', { x: 700, y: 0, width: 100, height: 100 });
    expect(isCovered(area)).toBe(false);
    const menu = add('arco-trigger', { x: 500, y: 60, width: 200, height: 200 });
    expect(isCovered(area)).toBe(true);
    menu.style.visibility = 'hidden';
    expect(isCovered(area)).toBe(false);
  });

  it('shows where the pages are while the group is out in its own window, and puts them back on request', async () => {
    main.poppedOut = true;
    await open();
    expect(screen.getByTestId('browser-popped-out')).toBeInTheDocument();
    expect(screen.queryByTestId('browser-pop-out')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sent('panel.show')).toHaveLength(0);

    fireEvent.click(screen.getByTestId('browser-put-back'));
    expect(sent('pop.in')).toEqual([{ op: 'pop.in', groupId: 'c1' }]);

    emit({ type: 'notice', groupId: 'c1', level: 'info', code: 'frame.changed', params: { poppedOut: '0' } });
    expect(screen.queryByTestId('browser-popped-out')).toBeNull();
    expect(screen.queryByTestId('browser-notice')).toBeNull();
    await waitFor(() => expect(sent('panel.show')).toHaveLength(1));
  });

  it('moves the tab out into its own window from the address bar', async () => {
    await open();
    fireEvent.click(screen.getByTestId('browser-pop-out'));
    expect(sent('pop.out')).toEqual([{ op: 'pop.out', tabId: 'a' }]);

    emit({ type: 'notice', groupId: 'c1', level: 'info', code: 'frame.changed', params: { poppedOut: '1' } });
    expect(screen.getByTestId('browser-popped-out')).toBeInTheDocument();
    await waitFor(() => expect(sent('panel.hide').length).toBeGreaterThan(0));
  });

  it('fills a standalone window: it keeps the page although the group is "out", and offers to put it back', async () => {
    main.poppedOut = true;
    await open({ mode: 'window' });
    expect(screen.queryByTestId('browser-popped-out')).toBeNull();
    await waitFor(() => expect(sent('panel.show')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('browser-pop-in'));
    expect(sent('pop.in')).toEqual([{ op: 'pop.in', groupId: 'c1' }]);
  });

  it('believes the host when it says the group is out', async () => {
    main.panel = { shown: false, poppedOut: true };
    await open();
    expect(await screen.findByTestId('browser-popped-out')).toBeInTheDocument();
  });
});

describe('browser frame: AI activity', () => {
  it('shows what agents did while the frame was closed, newest first on one line', async () => {
    main.activity = [step('s1'), step('s2', { actor: 'user', summary: 'typed an address' }), step('s3')];
    await open();
    const bar = screen.getByTestId('browser-activity');
    await waitFor(() => expect(bar).toHaveTextContent('step s3'));
    expect(sent('activity.list')[0]).toMatchObject({ groupId: 'c1' });
    expect(screen.getAllByTestId('browser-activity-entry')).toHaveLength(1);
    expect(bar).toHaveTextContent('preview.nativeBrowser.activity.actorAgent');
    expect(bar).toHaveTextContent('preview.nativeBrowser.activity.seconds {"seconds":"1.2"}');

    fireEvent.click(screen.getByTestId('browser-activity-toggle'));
    const listed = screen.getByTestId('browser-activity-list');
    expect(listed).toHaveTextContent('typed an address');
    expect(listed).toHaveTextContent('preview.nativeBrowser.activity.actorUser');
    expect(listed.textContent?.indexOf('typed an address')).toBeLessThan(listed.textContent!.indexOf('step s1'));
  });

  it('shows a running step and replaces it when it ends, well or badly', async () => {
    await open();
    expect(screen.getByTestId('browser-activity')).toHaveTextContent('preview.nativeBrowser.activity.empty');

    emit({ type: 'activity', entry: step('s9', { status: 'running', summary: 'click "Sign in"', ms: undefined }) });
    expect(screen.getByTestId('browser-activity-entry')).toHaveAttribute('data-status', 'running');
    expect(screen.getByTestId('browser-activity')).toHaveTextContent('click "Sign in"');

    emit({
      type: 'activity',
      entry: step('s9', { status: 'failed', summary: 'click "Sign in"', error: 'No such button' }),
    });
    expect(screen.getAllByTestId('browser-activity-entry')).toHaveLength(1);
    expect(screen.getByTestId('browser-activity-entry')).toHaveAttribute('data-status', 'failed');
    expect(screen.getByTestId('browser-activity')).toHaveTextContent('preview.nativeBrowser.activity.failed');

    // Steps of other groups are not this frame's business.
    emit({ type: 'activity', entry: step('s10', { groupId: 'c2', summary: 'elsewhere' }) });
    expect(screen.getByTestId('browser-activity')).not.toHaveTextContent('elsewhere');
  });
});

describe('browser frame: the agent asks for help', () => {
  it('shows the request and passes on "done" or "cancel"', async () => {
    main.tabs = [
      tab('a', { active: true, attention: { id: 'q1', prompt: 'Please sign in to the bank', kind: 'login' } }),
    ];
    await open();
    const bar = screen.getByTestId('browser-attention');
    expect(bar).toHaveTextContent('Please sign in to the bank');
    expect(bar).toHaveTextContent('preview.nativeBrowser.attention.login');

    fireEvent.click(screen.getByTestId('browser-attention-done'));
    fireEvent.click(screen.getByTestId('browser-attention-cancel'));
    expect(sent('ask.resolve')).toEqual([
      { op: 'ask.resolve', tabId: 'a', attentionId: 'q1', outcome: 'done' },
      { op: 'ask.resolve', tabId: 'a', attentionId: 'q1', outcome: 'cancelled' },
    ]);
  });

  it('shows a request of a background tab too and brings that tab up on click', async () => {
    main.tabs = [
      tab('a', { active: true }),
      tab('b', { attention: { id: 'q2', prompt: 'Solve the check', kind: 'captcha' } }),
    ];
    await open();
    fireEvent.click(screen.getByText('Solve the check'));
    expect(sent('tabs.activate')).toEqual([{ op: 'tabs.activate', tabId: 'b' }]);
  });

  it('goes away when the tab no longer waits', async () => {
    main.tabs = [tab('a', { active: true, attention: { id: 'q1', prompt: 'Confirm', kind: 'confirm' } })];
    await open();
    emit({ type: 'tabs', groupId: 'c1', tabs: [tab('a', { active: true })] });
    expect(screen.queryByTestId('browser-attention')).toBeNull();
  });
});

describe('browser frame: notices', () => {
  it('says a known notice in one sentence and takes it away after a few seconds', async () => {
    await open();
    vi.useFakeTimers();
    emit({
      type: 'notice',
      groupId: 'c1',
      level: 'info',
      code: 'vault.saved',
      params: { site: 'bank.example', account: 'me' },
    });
    expect(screen.getByTestId('browser-notice')).toHaveTextContent('preview.nativeBrowser.notice.vault.saved');
    expect(screen.getByTestId('browser-notice')).toHaveTextContent('bank.example');
    act(() => void vi.advanceTimersByTime(NOTICE_MS + 10));
    expect(screen.queryByTestId('browser-notice')).toBeNull();
  });

  it('has a sentence for every notice the browser sends', () => {
    for (const code of [
      'vault.saved',
      'vault.updated',
      'vault.unavailable',
      'vault.filled',
      'download.done',
      'download.failed',
      'popup.opened',
      'tab.woke',
    ])
      expect(typeof sentence(`preview.nativeBrowser.notice.${code}`), code).toBe('string');
  });

  it('shows nothing for a notice it has no sentence for, or one of another group', async () => {
    await open();
    emit({ type: 'notice', groupId: 'c1', level: 'info', code: 'something.new' });
    emit({ type: 'notice', groupId: 'c2', level: 'warn', code: 'download.failed', params: { file: 'a.pdf' } });
    expect(screen.queryByTestId('browser-notice')).toBeNull();
  });

  it('can be closed by hand, and says when a request failed', async () => {
    await open();
    emit({ type: 'notice', groupId: 'c1', level: 'warn', code: 'download.failed', params: { file: 'a.pdf' } });
    fireEvent.click(screen.getByTestId('browser-notice-close'));
    expect(screen.queryByTestId('browser-notice')).toBeNull();

    main.request.mockImplementation(async (action: string, payload: Record<string, unknown>) => {
      if (payload.op === 'tabs.close') throw new Error('core is busy');
      return answer(action, payload);
    });
    fireEvent.click(screen.getByTestId('browser-tab-close-b'));
    expect(await screen.findByTestId('browser-notice')).toHaveTextContent('core is busy');
  });
});

describe('browser frame: other groups and open requests', () => {
  it('lets the user look at another group’s tabs and come back', async () => {
    main.otherGroups = { c2: 1 };
    main.tabs.push(tab('z', { groupId: 'c2', active: true, title: 'Other agent' }));
    main.pick = 'c2';
    await open();
    fireEvent.click(await screen.findByTestId('browser-groups'));
    expect(await screen.findByTestId('browser-tab-z')).toHaveTextContent('Other agent');
    expect(sent('group.menu')).toEqual([{ op: 'group.menu', groupId: 'c1' }]);
    expect(screen.getByTestId('browser-other-group')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('browser-back-to-current'));
    expect(await screen.findByTestId('browser-tab-a')).toBeInTheDocument();
    expect(screen.queryByTestId('browser-other-group')).toBeNull();
  });

  it('opens addresses the interface asks for in its own group, and a blank tab only when it has none', async () => {
    requestBrowserOpen('https://docs.example/');
    await open({ takesOpenRequests: true });
    await waitFor(() => expect(sent('tabs.open')).toHaveLength(1));
    expect(sent('tabs.open')[0]).toMatchObject({ groupId: 'c1', url: 'https://docs.example/' });

    act(() => requestBrowserOpen());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent('tabs.open')).toHaveLength(1);
  });

  it('opens a blank tab for "open the browser" when the group is empty', async () => {
    main.tabs = [];
    requestBrowserOpen();
    await open({ takesOpenRequests: true });
    await waitFor(() => expect(sent('tabs.open')).toEqual([{ op: 'tabs.open', groupId: 'c1', url: undefined }]));
  });
});

describe('which browser, which group', () => {
  it('asks the main process once which engine is in use', async () => {
    resetBrowserEngine();
    await expect(loadBrowserEngine()).resolves.toBe('native');
    await loadBrowserEngine();
    expect(sent('config')).toHaveLength(1);

    main.engine = 'legacy';
    resetBrowserEngine();
    await expect(loadBrowserEngine()).resolves.toBe('legacy');
  });

  it('is the old browser without the desktop bridge, or when the question fails', async () => {
    resetBrowserEngine();
    delete window.workbarnAPI;
    await expect(loadBrowserEngine()).resolves.toBe('legacy');

    window.workbarnAPI = { request: vi.fn().mockRejectedValue(new Error('no')), onBrowserEvent: () => () => {} };
    resetBrowserEngine();
    await expect(loadBrowserEngine()).resolves.toBe('legacy');
  });

  it('reads the conversation out of the address', () => {
    expect(conversationOfPath('/conversation/abc-1')).toBe('abc-1');
    expect(conversationOfPath('/conversation/a%20b/extra')).toBe('a b');
    expect(conversationOfPath('/inbox')).toBeNull();
  });

  const at = (path: string) =>
    render(
      <MemoryRouter initialEntries={[path]}>
        <NativePreviewBrowser shown />
      </MemoryRouter>
    );

  it('shows the tab group of the conversation in the address', async () => {
    at('/conversation/c1');
    expect(await screen.findByTestId('browser-tab-a')).toBeInTheDocument();
    expect(screen.getByTestId('browser-panel')).toHaveAttribute('data-group', 'c1');
  });

  it('falls back to the conversation on screen, then to the user’s own group', async () => {
    const forget = noteViewedConversation('mail-chat');
    const view = at('/inbox');
    expect(screen.getByTestId('browser-panel')).toHaveAttribute('data-group', 'mail-chat');
    act(() => forget());
    expect(screen.getByTestId('browser-panel')).toHaveAttribute('data-group', 'user');
    view.unmount();
  });

  it('keeps the frame mounted but without a place while another preview tab is shown', async () => {
    render(
      <MemoryRouter initialEntries={['/conversation/c1']}>
        <NativePreviewBrowser shown={false} />
      </MemoryRouter>
    );
    expect(screen.getByTestId('native-preview-browser')).toHaveStyle({ display: 'none' });
  });
});
