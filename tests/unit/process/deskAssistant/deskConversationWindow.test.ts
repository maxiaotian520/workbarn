import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  class FakeWindow {
    static instances: FakeWindow[] = [];
    bounds: { x: number; y: number; width: number; height: number };
    visible = false;
    focused = false;
    destroyed = false;
    url = '';
    /** What was done to the window, in order. */
    calls: string[] = [];
    handlers = new Map<string, Handler[]>();
    webContents = {
      sent: [] as Array<{ name: string; data: Record<string, unknown> }>,
      send: (_channel: string, payload: string) => {
        this.webContents.sent.push(JSON.parse(payload));
      },
      isDestroyed: () => this.destroyed,
      once: () => {},
      on: () => {},
      setZoomFactor: () => {},
    };
    constructor(public options: Record<string, unknown>) {
      this.bounds = {
        x: Number(options.x),
        y: Number(options.y),
        width: Number(options.width),
        height: Number(options.height),
      };
      FakeWindow.instances.push(this);
    }
    on(name: string, handler: Handler): this {
      this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]);
      return this;
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    isVisible(): boolean {
      return this.visible;
    }
    show(): void {
      this.visible = true;
      this.calls.push('show');
    }
    showInactive(): void {
      this.visible = true;
      this.calls.push('showInactive');
    }
    hide(): void {
      this.visible = false;
      this.calls.push('hide');
    }
    focus(): void {
      this.focused = true;
      this.calls.push('focus');
    }
    moveTop(): void {}
    setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
      this.bounds = { ...bounds };
    }
    setAlwaysOnTop(): void {}
    removeMenu(): void {}
    loadURL(url: string): Promise<void> {
      this.url = url;
      return Promise.resolve();
    }
    destroy(): void {
      this.destroyed = true;
      for (const handler of this.handlers.get('closed') ?? []) handler();
    }
  }
  return {
    FakeWindow,
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    zoom: 1,
    marked: [] as unknown[],
    bridged: [] as unknown[],
  };
});

vi.mock('electron', () => ({
  app: { getAppPath: () => 'D:/app', isPackaged: true },
  BrowserWindow: hooks.FakeWindow,
  screen: {
    getPrimaryDisplay: () => ({ workArea: hooks.workArea }),
    getDisplayMatching: () => ({ workArea: hooks.workArea }),
  },
}));
vi.mock('@process/utils/zoom', () => ({ getZoomFactor: () => hooks.zoom }));
vi.mock('@process/services/workbarn/workspace/browser/host/frameWindows', () => ({
  markSatelliteWindow: (window: unknown) => {
    hooks.marked.push(window);
  },
}));
vi.mock('@/common/adapter/main', () => ({
  initMainAdapterWithWindow: (window: unknown) => {
    hooks.bridged.push(window);
  },
}));

type Module = typeof import('@process/deskAssistant/deskConversationWindow');
type Geometry = typeof import('@process/deskAssistant/deskGeometry');

let conversation: Module;
let geometry: Geometry;
let closed: number;

const created = (): InstanceType<typeof hooks.FakeWindow> => hooks.FakeWindow.instances.at(-1)!;
/** The open panel for a ball at the default bottom-right place. */
const panelPlace = (x = 1836, y = 956) => {
  const { bounds, anchor } = geometry.expandedBounds({ x, y, width: 64, height: 64 }, hooks.workArea);
  return { bounds, anchor };
};
const show = (id: string, panel: ReturnType<typeof panelPlace> | null = panelPlace(), project = 'Shop'): void => {
  conversation.showConversation(id, { panel, project, onClosed: () => (closed += 1) });
};

beforeEach(async () => {
  hooks.FakeWindow.instances.length = 0;
  hooks.workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  hooks.zoom = 1;
  hooks.marked.length = 0;
  hooks.bridged.length = 0;
  closed = 0;
  vi.resetModules();
  conversation = await import('@process/deskAssistant/deskConversationWindow');
  geometry = await import('@process/deskAssistant/deskGeometry');
});

afterEach(() => {
  conversation.closeConversationWindow();
  vi.useRealTimers();
});

describe('opening a conversation', () => {
  it('creates a frameless transparent window that stays on top, out of the taskbar, and can be typed into', () => {
    show('c1');
    expect(created().options).toMatchObject({
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: true,
      show: false,
      resizable: false,
    });
  });

  it('loads Workbarn’s own interface on the conversation route, with the conversation, its side and its project', () => {
    show('conv 1/2');
    expect(created().url).toMatch(
      /out\/renderer\/index\.html#\/desk-conversation\/conv%201%2F2\?side=left&project=Shop$/
    );
    expect(String((created().options.webPreferences as { preload: string }).preload)).toMatch(/preload[\\/]index\.js$/);
  });

  it('stands beside the open panel: left of a panel in the bottom-right corner, ending where the panel begins', () => {
    const place = panelPlace();
    show('c1', place);
    const panelLeft = place.bounds.x + 16;
    expect(created().bounds.x + created().bounds.width).toBe(panelLeft);
    expect(created().bounds.width).toBe(720 + 16 + 8);
  });

  it('is never "the main window", and is one of the bridge’s windows so the chat’s requests are answered', () => {
    show('c1');
    expect([hooks.marked, hooks.bridged]).toEqual([[created()], [created()]]);
  });

  it('stays hidden until its page says it has drawn that conversation, then shows and takes the keyboard', () => {
    show('c1');
    expect(created().visible).toBe(false);
    conversation.conversationWindowReady('c1');
    expect([created().visible, created().focused]).toEqual([true, true]);
  });

  it('lets its page work while it is hidden, so the conversation is drawn without delay', () => {
    show('c1');
    expect(created().options.webPreferences).toMatchObject({ backgroundThrottling: false });
  });

  it('stands in the corner of the screen when no panel is open (a validation run opens it that way)', () => {
    show('c1', null);
    expect([created().bounds.x + created().bounds.width, created().bounds.y + created().bounds.height]).toEqual([
      1900, 1020,
    ]);
  });

  it('knows which conversation is open, and its own page from other windows', () => {
    expect(conversation.openConversationId()).toBeNull();
    show('c1');
    expect(conversation.openConversationId()).toBe('c1');
    expect([
      conversation.isConversationWindowSender(created().webContents as never),
      conversation.isConversationWindowSender({} as never),
    ]).toEqual([true, false]);
  });
});

describe('opening another conversation', () => {
  it('switches the same window to it instead of opening a second one', () => {
    show('c1');
    conversation.conversationWindowReady('c1');
    show('c2', panelPlace(), 'Wiki');
    expect(hooks.FakeWindow.instances).toHaveLength(1);
    expect(conversation.openConversationId()).toBe('c2');
    expect(created().webContents.sent.at(-1)).toEqual({
      name: 'desk-conversation:show',
      data: { conversationId: 'c2', side: 'left', project: 'Wiki' },
    });
  });

  it('shows the conversation asked for last when another one was asked for while the page was still loading', () => {
    show('c1');
    show('c2');
    expect(created().webContents.sent).toEqual([]);
    // The page was loaded with the first one: it is told the one asked for now, and the window waits for that one.
    conversation.conversationWindowReady('c1');
    expect(created().webContents.sent.at(-1)?.data).toMatchObject({ conversationId: 'c2' });
    expect(created().visible).toBe(false);
    conversation.conversationWindowReady('c2');
    expect(created().visible).toBe(true);
  });

  it('never shows the conversation it showed before: it waits until the page has drawn the new one', () => {
    show('c1');
    conversation.conversationWindowReady('c1');
    created().hide();
    show('c2');
    expect(created().visible).toBe(false);
    conversation.conversationWindowReady('c2');
    expect(created().visible).toBe(true);
  });
});

describe('being ready before the click', () => {
  it('loads the page in a hidden window, without a conversation, when the panel opens', () => {
    conversation.prewarmConversationWindow(panelPlace());
    expect(hooks.FakeWindow.instances).toHaveLength(1);
    expect(created().url).toMatch(/out\/renderer\/index\.html#\/desk-conversation\?side=left&project=$/);
    conversation.conversationWindowReady('');
    expect([created().visible, conversation.openConversationId()]).toEqual([false, null]);
  });

  it('does not make a second window when there is one already', () => {
    conversation.prewarmConversationWindow(panelPlace());
    conversation.prewarmConversationWindow(panelPlace());
    show('c1');
    conversation.prewarmConversationWindow(panelPlace());
    expect(hooks.FakeWindow.instances).toHaveLength(1);
  });

  it('shows a clicked conversation in that window: the page is told at once, and it appears when that one is drawn', () => {
    conversation.prewarmConversationWindow(panelPlace());
    conversation.conversationWindowReady('');
    show('c1');
    expect(hooks.FakeWindow.instances).toHaveLength(1);
    expect(created().webContents.sent).toEqual([
      { name: 'desk-conversation:show', data: { conversationId: 'c1', side: 'left', project: 'Shop' } },
    ]);
    expect(created().visible).toBe(false);
    conversation.conversationWindowReady('c1');
    expect([created().visible, created().focused]).toEqual([true, true]);
  });

  it('tells the page the clicked conversation as soon as the page runs, when the click came before that', () => {
    conversation.prewarmConversationWindow(panelPlace());
    show('c1');
    expect(created().webContents.sent).toEqual([]);
    conversation.conversationWindowReady('');
    expect(created().webContents.sent.at(-1)?.data).toMatchObject({ conversationId: 'c1' });
    expect(created().visible).toBe(false);
  });

  it('is destroyed a minute after the panel closed, when no conversation was opened', () => {
    vi.useFakeTimers();
    conversation.followDeskPanel(panelPlace());
    conversation.prewarmConversationWindow(panelPlace());
    conversation.followDeskPanel(null);
    vi.advanceTimersByTime(conversation.WARM_IDLE_MS - 1);
    expect(created().destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    expect([created().destroyed, conversation.conversationWindow()]).toEqual([true, null]);
  });

  it('is kept when the panel opens again within that minute, or a conversation is opened', () => {
    vi.useFakeTimers();
    conversation.followDeskPanel(panelPlace());
    conversation.prewarmConversationWindow(panelPlace());
    conversation.followDeskPanel(null);
    conversation.followDeskPanel(panelPlace());
    vi.advanceTimersByTime(conversation.WARM_IDLE_MS * 2);
    expect(created().destroyed).toBe(false);
    conversation.followDeskPanel(null);
    show('c1', null);
    vi.advanceTimersByTime(conversation.WARM_IDLE_MS * 2);
    expect(created().destroyed).toBe(false);
  });
});

describe('the user closing the conversation', () => {
  it('beside an open panel only hides and empties the window, and tells whoever opened it once', () => {
    conversation.followDeskPanel(panelPlace());
    show('c1');
    conversation.conversationWindowReady('c1');
    conversation.dismissConversation();
    expect([created().visible, created().destroyed, conversation.openConversationId(), closed]).toEqual([
      false,
      false,
      null,
      1,
    ]);
    expect(created().webContents.sent.at(-1)?.data).toEqual({ conversationId: '', side: 'left', project: '' });
  });

  it('shows the next conversation in the same window, not the one closed', () => {
    conversation.followDeskPanel(panelPlace());
    show('c1');
    conversation.conversationWindowReady('c1');
    conversation.dismissConversation();
    conversation.conversationWindowReady('');
    show('c2');
    expect([hooks.FakeWindow.instances.length, created().visible]).toEqual([1, false]);
    conversation.conversationWindowReady('c2');
    expect([created().visible, conversation.openConversationId(), closed]).toEqual([true, 'c2', 1]);
  });

  it('is not shown again by the panel once it was closed', () => {
    conversation.followDeskPanel(panelPlace());
    show('c1');
    conversation.conversationWindowReady('c1');
    conversation.dismissConversation();
    conversation.followDeskPanel(null);
    conversation.followDeskPanel(panelPlace());
    expect(created().visible).toBe(false);
  });

  it('destroys the window when no panel is open (a validation run), and before its page runs', () => {
    show('c1', null);
    conversation.conversationWindowReady('c1');
    conversation.dismissConversation();
    expect([created().destroyed, closed]).toEqual([true, 1]);
    conversation.followDeskPanel(panelPlace());
    show('c2');
    conversation.dismissConversation();
    expect([hooks.FakeWindow.instances.length, created().destroyed, closed]).toEqual([2, true, 2]);
  });

  it('does nothing when there is no window', () => {
    conversation.dismissConversation();
    expect(closed).toBe(0);
  });
});

describe('following the panel', () => {
  it('hides with the panel and keeps its conversation', () => {
    show('c1');
    conversation.conversationWindowReady('c1');
    conversation.followDeskPanel(null);
    expect([created().visible, conversation.openConversationId(), hooks.FakeWindow.instances.length]).toEqual([
      false,
      'c1',
      1,
    ]);
  });

  it('comes back beside the panel when the panel opens again, without taking the keyboard', () => {
    show('c1');
    conversation.conversationWindowReady('c1');
    conversation.followDeskPanel(null);
    created().calls.length = 0;
    conversation.followDeskPanel(panelPlace());
    expect([created().visible, created().calls]).toEqual([true, ['showInactive']]);
  });

  it('moves to the other side when the ball was dragged across the screen, and tells the page', () => {
    show('c1');
    conversation.conversationWindowReady('c1');
    conversation.followDeskPanel(null);
    const place = panelPlace(20, 956);
    conversation.followDeskPanel(place);
    const panelRight = place.bounds.x + 16 + 400;
    expect(created().bounds.x).toBe(panelRight);
    expect(created().webContents.sent.at(-1)?.data).toMatchObject({ conversationId: 'c1', side: 'right' });
  });

  it('is not shown by an opening panel before its own page is drawn', () => {
    show('c1');
    conversation.followDeskPanel(panelPlace());
    expect(created().visible).toBe(false);
  });

  it('stays hidden when its page becomes ready while the panel is closed, and shows with the panel', () => {
    show('c1');
    conversation.followDeskPanel(null);
    conversation.conversationWindowReady('c1');
    expect(created().visible).toBe(false);
    conversation.followDeskPanel(panelPlace());
    expect(created().visible).toBe(true);
  });

  it('does nothing when no conversation is open', () => {
    conversation.followDeskPanel(panelPlace());
    conversation.followDeskPanel(null);
    expect(hooks.FakeWindow.instances).toHaveLength(0);
  });
});

describe('closing the conversation window', () => {
  it('destroys it, so nothing of it stays in memory, and tells whoever opened it once', () => {
    show('c1');
    const window = created();
    conversation.closeConversationWindow();
    expect([window.destroyed, conversation.conversationWindow(), conversation.openConversationId(), closed]).toEqual([
      true,
      null,
      null,
      1,
    ]);
  });

  it('forgets a window that was closed from outside, and tells whoever opened it', () => {
    show('c1');
    created().destroy();
    expect([conversation.openConversationId(), closed]).toEqual([null, 1]);
  });

  it('opens a fresh window for the next conversation', () => {
    show('c1');
    conversation.closeConversationWindow();
    show('c2');
    expect([hooks.FakeWindow.instances.length, conversation.openConversationId()]).toEqual([2, 'c2']);
  });

  it('does nothing when there is none', () => {
    conversation.closeConversationWindow();
    expect(closed).toBe(0);
  });
});
