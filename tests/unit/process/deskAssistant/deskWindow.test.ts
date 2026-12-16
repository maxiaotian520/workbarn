import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Bounds = { x: number; y: number; width: number; height: number };

const hooks = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  class FakeWindow {
    static instances: FakeWindow[] = [];
    /** The window that has the keyboard (null: another program). */
    static focused: FakeWindow | null = null;
    static getFocusedWindow(): FakeWindow | null {
      return FakeWindow.focused;
    }
    focus(): void {
      FakeWindow.focused = this;
    }
    /** Runs the handlers registered for one window event. */
    emit(name: string): void {
      for (const handler of this.handlers.get(name) ?? []) handler();
    }
    bounds: { x: number; y: number; width: number; height: number };
    focusable: boolean;
    visible = false;
    destroyed = false;
    url = '';
    topLevel = '';
    handlers = new Map<string, Handler[]>();
    webContents = {
      sent: [] as Array<[string, string]>,
      zoom: 0,
      send: (channel: string, payload: string) => {
        this.webContents.sent.push([channel, payload]);
      },
      isDestroyed: () => this.destroyed,
      once: () => {},
      on: () => {},
      setZoomFactor: (factor: number) => {
        this.webContents.zoom = factor;
      },
    };
    constructor(public options: Record<string, unknown>) {
      this.bounds = {
        x: Number(options.x),
        y: Number(options.y),
        width: Number(options.width),
        height: Number(options.height),
      };
      this.focusable = options.focusable !== false;
      FakeWindow.instances.push(this);
    }
    on(name: string, handler: Handler): this {
      this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]);
      return this;
    }
    once(name: string, handler: Handler): this {
      return this.on(name, handler);
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    isVisible(): boolean {
      return this.visible;
    }
    showInactive(): void {
      this.visible = true;
    }
    setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
      this.bounds = { ...bounds };
    }
    setFocusable(value: boolean): void {
      this.focusable = value;
    }
    setSkipTaskbar(): void {}
    setAlwaysOnTop(_flag: boolean, level: string): void {
      this.topLevel = level;
    }
    removeMenu(): void {}
    /** Windows message hooks, as `hookWindowMessage` keeps them (one per message). */
    messageHooks = new Map<number, (wParam: Buffer, lParam: Buffer) => void>();
    hookWindowMessage(message: number, handler: (wParam: Buffer, lParam: Buffer) => void): void {
      this.messageHooks.set(message, handler);
    }
    unhookWindowMessage(message: number): void {
      this.messageHooks.delete(message);
    }
    /** Delivers one Windows message to the window, with `wParam` as a pointer-sized number. */
    deliver(message: number, wParam = 0): void {
      const word = Buffer.alloc(8);
      word.writeUInt32LE(wParam, 0);
      this.messageHooks.get(message)?.(word, Buffer.alloc(8));
    }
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
    cursor: { x: 0, y: 0 },
    zoom: 1,
    screenHandlers: new Map<string, () => void>(),
    marked: [] as unknown[],
  };
});

vi.mock('electron', () => ({
  app: { getAppPath: () => 'D:/app', isPackaged: true },
  BrowserWindow: hooks.FakeWindow,
  screen: {
    getPrimaryDisplay: () => ({ workArea: hooks.workArea }),
    getDisplayMatching: () => ({ workArea: hooks.workArea }),
    getCursorScreenPoint: () => ({ ...hooks.cursor }),
    on: (name: string, handler: () => void) => {
      hooks.screenHandlers.set(name, handler);
    },
  },
}));
vi.mock('@process/utils/zoom', () => ({ getZoomFactor: () => hooks.zoom }));
vi.mock('@process/services/workbarn/workspace/browser/host/frameWindows', () => ({
  markSatelliteWindow: (window: unknown) => {
    hooks.marked.push(window);
  },
}));

type DeskWindow = typeof import('@process/deskAssistant/deskWindow');

const BALL = 64;
let desk: DeskWindow;
let moved: Array<{ x: number; y: number }>;

const created = (): InstanceType<typeof hooks.FakeWindow> => hooks.FakeWindow.instances.at(-1)!;
const create = (position?: { x: number; y: number }): void => {
  desk.createDeskWindow({ position, onMoved: (place) => moved.push(place) });
};
const ballBounds = (x: number, y: number): Bounds => ({ x, y, width: BALL, height: BALL });

beforeEach(async () => {
  hooks.FakeWindow.instances.length = 0;
  hooks.FakeWindow.focused = null;
  hooks.workArea = { x: 0, y: 0, width: 1920, height: 1040 };
  hooks.cursor = { x: 0, y: 0 };
  hooks.zoom = 1;
  hooks.marked.length = 0;
  moved = [];
  vi.resetModules();
  desk = await import('@process/deskAssistant/deskWindow');
});

afterEach(() => {
  desk.destroyDeskWindow();
  vi.useRealTimers();
});

describe('creating the desk assistant window', () => {
  it('is a small transparent window that stays on top, out of the taskbar, and does not take the keyboard', () => {
    create();
    expect(created().options).toMatchObject({
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      show: false,
      resizable: false,
    });
  });

  it('starts in the bottom-right corner above the taskbar when no place was saved', () => {
    create();
    expect(created().bounds).toEqual(ballBounds(1920 - BALL - 20, 1040 - BALL - 20));
  });

  it('starts where the user left it, pulled back onto the screen when that place is gone', () => {
    create({ x: 300, y: 400 });
    expect(created().bounds).toEqual(ballBounds(300, 400));
    desk.destroyDeskWindow();
    create({ x: 5000, y: 3000 });
    expect(created().bounds).toEqual(ballBounds(1920 - BALL, 1040 - BALL));
  });

  it('loads Workbarn’s own interface on the desk assistant route, with the main window’s preload', () => {
    create();
    expect(created().url).toMatch(/out\/renderer\/index\.html#\/desk-assistant$/);
    expect(String((created().options.webPreferences as { preload: string }).preload)).toMatch(/preload[\\/]index\.js$/);
  });

  it('is marked as not being a main window, so dialogs and window controls never pick it', () => {
    create();
    expect(hooks.marked).toEqual([created()]);
  });

  it('stays hidden until its page says it is drawn, so no white or empty window flashes', () => {
    create();
    expect(created().visible).toBe(false);
    desk.showDeskWindow();
    expect(created().visible).toBe(true);
  });

  it('is created only once', () => {
    create();
    create();
    expect(hooks.FakeWindow.instances).toHaveLength(1);
  });

  it('is larger at a larger zoom, so the ball keeps its size in the interface', () => {
    hooks.zoom = 1.5;
    create({ x: 100, y: 100 });
    expect([created().bounds.width, created().bounds.height]).toEqual([96, 96]);
  });
});

describe('opening and closing the panel', () => {
  it('grows around the ball, takes the keyboard for the input boxes, and reports the corner the ball keeps', () => {
    create();
    const ball = { ...created().bounds };
    const anchor = desk.expandDeskWindow();
    const bounds = created().bounds;
    expect(anchor).toEqual({ horizontal: 'right', vertical: 'bottom' });
    expect([bounds.x + bounds.width, bounds.y + bounds.height]).toEqual([ball.x + BALL, ball.y + BALL]);
    expect([bounds.width > 300, created().focusable]).toEqual([true, true]);
  });

  it('is 400 wide and 480 high plus room for its shadow, the gap and the ball', () => {
    create({ x: 1700, y: 900 });
    desk.expandDeskWindow();
    expect([created().bounds.width, created().bounds.height]).toEqual([400 + 2 * 16, 16 + 480 + 8 + BALL]);
  });

  it('gets taller when its content asks for more room, upwards, and the ball keeps its corner', () => {
    create({ x: 1700, y: 900 });
    desk.expandDeskWindow();
    const before = { ...created().bounds };
    const anchor = desk.expandDeskWindow(560);
    const after = created().bounds;
    expect(anchor).toEqual({ horizontal: 'right', vertical: 'bottom' });
    expect([after.height - before.height, after.y + after.height, after.x + after.width]).toEqual([
      80,
      before.y + before.height,
      before.x + before.width,
    ]);
  });

  it('never gets taller than 600 whatever the content asks for', () => {
    create({ x: 1700, y: 900 });
    desk.expandDeskWindow(5000);
    expect(created().bounds.height).toBe(16 + 600 + 8 + BALL);
  });

  it('goes back to exactly the ball, and gives the keyboard back', () => {
    create({ x: 300, y: 400 });
    desk.expandDeskWindow();
    desk.collapseDeskWindow();
    expect([created().bounds, created().focusable]).toEqual([ballBounds(300, 400), false]);
  });

  it('cannot open a panel when there is no window', () => {
    expect(() => desk.expandDeskWindow()).toThrow('The desk assistant is not shown.');
  });
});

describe('closing the panel by a click elsewhere', () => {
  const collapsedEvents = (): number =>
    created().webContents.sent.filter(([, payload]) => payload.includes('desk-assistant:collapsed')).length;

  beforeEach(() => vi.useFakeTimers());

  it('takes the keyboard when it was opened by a click, but not when the pointer only rests on the ball', () => {
    create();
    desk.expandDeskWindow();
    expect(hooks.FakeWindow.focused).toBeNull();
    desk.collapseDeskWindow();
    desk.expandDeskWindow(undefined, true);
    expect(hooks.FakeWindow.focused).toBe(created());
  });

  it('closes and tells the page when the keyboard went to another program or window', () => {
    create({ x: 300, y: 400 });
    desk.showDeskWindow();
    desk.expandDeskWindow(undefined, true);
    hooks.FakeWindow.focused = null;
    created().emit('blur');
    expect(created().bounds.width).toBeGreaterThan(BALL);
    vi.advanceTimersByTime(desk.FOCUS_LEFT_MS);
    expect([created().bounds, collapsedEvents()]).toEqual([ballBounds(300, 400), 1]);
  });

  it('stays open when the keyboard went to the conversation beside it, or came back to the panel', () => {
    create({ x: 300, y: 400 });
    desk.showDeskWindow();
    desk.expandDeskWindow(undefined, true);
    const beside = new hooks.FakeWindow({ x: 0, y: 0, width: 10, height: 10 });
    desk.setDeskCompanion(() => beside as never);
    hooks.FakeWindow.focused = beside;
    hooks.FakeWindow.instances.at(0)!.emit('blur');
    vi.advanceTimersByTime(desk.FOCUS_LEFT_MS);
    hooks.FakeWindow.focused = hooks.FakeWindow.instances.at(0)!;
    desk.deskFocusLeft();
    vi.advanceTimersByTime(desk.FOCUS_LEFT_MS);
    expect(hooks.FakeWindow.instances.at(0)!.bounds.width).toBeGreaterThan(BALL);
  });

  it('does nothing for the ball alone', () => {
    create({ x: 300, y: 400 });
    desk.showDeskWindow();
    created().emit('blur');
    vi.advanceTimersByTime(desk.FOCUS_LEFT_MS);
    expect(collapsedEvents()).toBe(0);
  });
});

describe('resizing the panel', () => {
  it('takes the size the user dragged it to, keeps the ball in its corner, and remembers it at the end', () => {
    const saved: unknown[] = [];
    desk.createDeskWindow({
      position: { x: 1700, y: 900 },
      onMoved: () => {},
      onPanelResized: (size) => saved.push(size),
    });
    desk.expandDeskWindow();
    const before = { ...created().bounds };
    desk.resizeDeskPanel({ width: 600, height: 700 });
    const after = created().bounds;
    expect([after.width, after.height]).toEqual([600 + 2 * 16, 16 + 700 + 8 + BALL]);
    expect([after.x + after.width, after.y + after.height]).toEqual([
      before.x + before.width,
      before.y + before.height,
    ]);
    expect(saved).toEqual([]);
    desk.resizeDeskPanel({ width: 600, height: 700 }, true);
    expect(saved).toEqual([{ width: 600, height: 700 }]);
  });

  it('keeps the chosen size the next time it opens, whatever the content asks for', () => {
    desk.createDeskWindow({ position: { x: 1700, y: 900 }, onMoved: () => {}, panelSize: { width: 500, height: 420 } });
    desk.expandDeskWindow(580);
    expect([created().bounds.width, created().bounds.height]).toEqual([500 + 32, 16 + 420 + 8 + BALL]);
  });

  it('never gets smaller than 320 × 300, and goes back to the normal size on request', () => {
    const saved: unknown[] = [];
    desk.createDeskWindow({
      position: { x: 1700, y: 900 },
      onMoved: () => {},
      onPanelResized: (size) => saved.push(size),
    });
    desk.expandDeskWindow();
    desk.resizeDeskPanel({ width: 50, height: 50 });
    expect([created().bounds.width, created().bounds.height]).toEqual([320 + 32, 16 + 300 + 8 + BALL]);
    desk.resizeDeskPanel(null, true);
    expect([created().bounds.width, created().bounds.height, saved]).toEqual([400 + 32, 16 + 480 + 8 + BALL, [null]]);
  });
});

describe('telling where the open panel is (the conversation window stands beside it)', () => {
  let places: Array<{ bounds: Bounds; anchor: object } | null>;

  beforeEach(() => {
    places = [];
    desk.onDeskPanelChange((panel) =>
      places.push(panel ? { bounds: { ...panel.bounds }, anchor: panel.anchor } : null)
    );
  });

  it('reports the panel when it opens: the expanded window and the corner the ball keeps', () => {
    create({ x: 1700, y: 900 });
    expect(desk.deskPanel()).toBeNull();
    const anchor = desk.expandDeskWindow();
    expect(places).toEqual([{ bounds: created().bounds, anchor }]);
    expect(desk.deskPanel()).toEqual({ bounds: created().bounds, anchor });
  });

  it('reports the new size when the panel gets taller', () => {
    create({ x: 1700, y: 900 });
    desk.expandDeskWindow();
    desk.expandDeskWindow(560);
    expect(places).toHaveLength(2);
    expect(places[1]!.bounds.height - places[0]!.bounds.height).toBe(80);
  });

  it('reports that the panel closed, once', () => {
    create({ x: 1700, y: 900 });
    desk.expandDeskWindow();
    desk.collapseDeskWindow();
    desk.collapseDeskWindow();
    expect([places.length, places.at(-1), desk.deskPanel()]).toEqual([2, null, null]);
  });

  it('reports the panel closed when a drag starts, and the new place when it opens again after the drop', () => {
    vi.useFakeTimers();
    create({ x: 1700, y: 900 });
    desk.expandDeskWindow();
    hooks.cursor = { x: 1720, y: 920 };
    desk.startDeskDrag();
    expect(places.at(-1)).toBeNull();
    hooks.cursor = { x: 120, y: 920 };
    vi.advanceTimersByTime(100);
    desk.endDeskDrag();
    desk.expandDeskWindow();
    expect(places.at(-1)?.anchor).toEqual({ horizontal: 'left', vertical: 'bottom' });
    expect(places.at(-1)?.bounds.x).toBeLessThan(200);
  });

  it('reports the panel closed when the window is destroyed while it was open', () => {
    create({ x: 1700, y: 900 });
    desk.expandDeskWindow();
    desk.destroyDeskWindow();
    expect([places.at(-1), desk.deskPanel()]).toEqual([null, null]);
  });

  it('says nothing for a ball that was never opened', () => {
    create();
    desk.collapseDeskWindow();
    desk.destroyDeskWindow();
    expect(places).toEqual([]);
  });
});

describe('dragging the ball', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('follows the pointer, and remembers the place where it is dropped', () => {
    create({ x: 300, y: 400 });
    hooks.cursor = { x: 320, y: 420 };
    desk.startDeskDrag();
    hooks.cursor = { x: 520, y: 320 };
    vi.advanceTimersByTime(40);
    expect(created().bounds).toEqual(ballBounds(500, 300));
    desk.endDeskDrag();
    expect(moved).toEqual([{ x: 500, y: 300 }]);
  });

  // A quick fling: by the time the drag begins the pointer is already beyond the ball. The ball must sit under the
  // pointer, or every release and click lands on whatever is below it and the ball stays glued to the pointer.
  it('puts the ball under a pointer that is already off the ball when the drag begins, and keeps it there', () => {
    create({ x: 300, y: 400 });
    hooks.cursor = { x: 460, y: 410 };
    desk.startDeskDrag();
    expect(created().bounds).toEqual(ballBounds(460 - (BALL - 8), 400));
    hooks.cursor = { x: 700, y: 600 };
    vi.advanceTimersByTime(40);
    const { x, y } = created().bounds;
    expect(hooks.cursor.x - x).toBeGreaterThanOrEqual(8);
    expect(hooks.cursor.x - x).toBeLessThanOrEqual(BALL - 8);
    expect(hooks.cursor.y - y).toBeGreaterThanOrEqual(8);
    expect(hooks.cursor.y - y).toBeLessThanOrEqual(BALL - 8);
  });

  it('pulls a ball dropped past the screen edge back into view', () => {
    create({ x: 300, y: 400 });
    hooks.cursor = { x: 320, y: 420 };
    desk.startDeskDrag();
    hooks.cursor = { x: 2500, y: -200 };
    vi.advanceTimersByTime(40);
    desk.endDeskDrag();
    expect(created().bounds).toEqual(ballBounds(1920 - BALL, 0));
    expect(moved).toEqual([{ x: 1920 - BALL, y: 0 }]);
  });

  it('closes an open panel when a drag starts: only the ball is dragged', () => {
    create({ x: 300, y: 400 });
    desk.expandDeskWindow();
    desk.startDeskDrag();
    expect([created().bounds.width, created().focusable]).toEqual([BALL, false]);
  });

  it('stops following once the ball is dropped', () => {
    create({ x: 300, y: 400 });
    hooks.cursor = { x: 320, y: 420 };
    desk.startDeskDrag();
    desk.endDeskDrag();
    hooks.cursor = { x: 900, y: 900 };
    vi.advanceTimersByTime(100);
    expect(created().bounds).toEqual(ballBounds(300, 400));
  });

  // The page's drop can get lost (released just outside the moving window): the ball must not stay glued to the pointer.
  it('drops the ball by itself where the pointer rests, remembers the place and tells the page', () => {
    create({ x: 300, y: 400 });
    desk.showDeskWindow();
    hooks.cursor = { x: 320, y: 420 };
    desk.startDeskDrag();
    hooks.cursor = { x: 520, y: 320 };
    vi.advanceTimersByTime(40);
    vi.advanceTimersByTime(desk.DRAG_REST_MS + 100);
    expect(moved).toEqual([{ x: 500, y: 300 }]);
    const events = created().webContents.sent.map(([, payload]) => (JSON.parse(payload) as { name: string }).name);
    expect(events).toContain('desk-assistant:drag-ended');
    // It no longer follows.
    hooks.cursor = { x: 900, y: 900 };
    vi.advanceTimersByTime(100);
    expect(created().bounds).toEqual(ballBounds(500, 300));
  });

  describe('on Windows, by the window’s own mouse messages', () => {
    const platform = process.platform;
    const MK_LBUTTON = 0x0001;
    const sentEvents = (): string[] =>
      created().webContents.sent.map(([, payload]) => (JSON.parse(payload) as { name: string }).name);
    /** Starts a drag at (320, 420) and moves the ball to (500, 300). */
    const dragged = (): void => {
      create({ x: 300, y: 400 });
      desk.showDeskWindow();
      hooks.cursor = { x: 320, y: 420 };
      desk.startDeskDrag();
      hooks.cursor = { x: 520, y: 320 };
      vi.advanceTimersByTime(40);
    };
    /** The drop runs once the window procedure has returned. */
    const settle = (): void => {
      vi.advanceTimersByTime(1);
    };

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'setImmediate', 'Date'] });
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: platform });
    });

    it('drops the ball the moment the left button goes up, even when the page never hears of it', () => {
      dragged();
      created().deliver(desk.DRAG_DROP_MESSAGES.leftUp);
      settle();
      expect(moved).toEqual([{ x: 500, y: 300 }]);
      expect(sentEvents()).toContain('desk-assistant:drag-ended');
      hooks.cursor = { x: 900, y: 900 };
      vi.advanceTimersByTime(100);
      expect(created().bounds).toEqual(ballBounds(500, 300));
    });

    it('keeps following while moves report the left button down, and drops at the first move without it', () => {
      dragged();
      created().deliver(desk.DRAG_DROP_MESSAGES.mouseMove, MK_LBUTTON);
      settle();
      hooks.cursor = { x: 620, y: 320 };
      vi.advanceTimersByTime(40);
      expect(created().bounds).toEqual(ballBounds(600, 300));
      expect(moved).toEqual([]);
      // The release went elsewhere: the next move over the ball says the button is up.
      created().deliver(desk.DRAG_DROP_MESSAGES.mouseMove, 0);
      settle();
      expect(moved).toEqual([{ x: 600, y: 300 }]);
      expect(sentEvents()).toContain('desk-assistant:drag-ended');
    });

    it('drops the ball at any new press of a button', () => {
      for (const message of [
        desk.DRAG_DROP_MESSAGES.leftDown,
        desk.DRAG_DROP_MESSAGES.rightDown,
        desk.DRAG_DROP_MESSAGES.middleDown,
      ]) {
        desk.destroyDeskWindow();
        moved = [];
        dragged();
        created().deliver(message);
        settle();
        expect(moved).toEqual([{ x: 500, y: 300 }]);
      }
    });

    it('listens to the messages only while the ball is dragged', () => {
      create({ x: 300, y: 400 });
      hooks.cursor = { x: 320, y: 420 };
      expect(created().messageHooks.size).toBe(0);
      desk.startDeskDrag();
      expect(created().messageHooks.size).toBe(5);
      desk.endDeskDrag();
      expect(created().messageHooks.size).toBe(0);
      // A release after the drop changes nothing.
      created().deliver(desk.DRAG_DROP_MESSAGES.leftUp);
      settle();
      expect(moved).toEqual([{ x: 300, y: 400 }]);
    });
  });

  it('keeps following for as long as the pointer keeps moving', () => {
    create({ x: 300, y: 400 });
    desk.showDeskWindow();
    hooks.cursor = { x: 320, y: 420 };
    desk.startDeskDrag();
    for (let step = 1; step <= 6; step++) {
      hooks.cursor = { x: 320 + step * 10, y: 420 };
      vi.advanceTimersByTime(1000);
    }
    expect(created().bounds).toEqual(ballBounds(360, 400));
    expect(moved).toEqual([]);
    desk.endDeskDrag();
    expect(moved).toEqual([{ x: 360, y: 400 }]);
  });
});

describe('keeping the ball visible', () => {
  it('pulls it back and remembers the new place after the resolution got smaller', () => {
    create({ x: 1800, y: 950 });
    hooks.workArea = { x: 0, y: 0, width: 1280, height: 680 };
    hooks.screenHandlers.get('display-metrics-changed')?.();
    expect(created().bounds).toEqual(ballBounds(1280 - BALL, 680 - BALL));
    expect(moved).toEqual([{ x: 1280 - BALL, y: 680 - BALL }]);
  });

  it('closes an open panel when the screen changed, and tells the page', () => {
    create({ x: 1800, y: 950 });
    desk.showDeskWindow();
    desk.expandDeskWindow();
    hooks.workArea = { x: 0, y: 0, width: 1280, height: 680 };
    hooks.screenHandlers.get('display-removed')?.();
    expect(created().bounds.width).toBe(BALL);
    expect(created().webContents.sent.map(([, payload]) => JSON.parse(payload).name)).toEqual([
      'desk-assistant:collapsed',
    ]);
  });

  it('leaves a ball alone that is still fully visible', () => {
    create({ x: 300, y: 400 });
    hooks.screenHandlers.get('display-added')?.();
    expect([created().bounds, moved]).toEqual([ballBounds(300, 400), []]);
  });
});

describe('talking to the page', () => {
  it('sends an event to this window only once the page is ready', () => {
    create();
    desk.sendToDeskWindow('desk-assistant:state', { tasks: [] });
    expect(created().webContents.sent).toEqual([]);
    desk.showDeskWindow();
    desk.sendToDeskWindow('desk-assistant:state', { tasks: [] });
    expect(created().webContents.sent).toEqual([
      ['workbarn-bridge-adapter', JSON.stringify({ name: 'desk-assistant:state', data: { tasks: [] } })],
    ]);
  });

  it('knows its own page from other windows', () => {
    create();
    expect([desk.isDeskWindowSender(created().webContents as never), desk.isDeskWindowSender({} as never)]).toEqual([
      true,
      false,
    ]);
  });
});

describe('closing the desk assistant', () => {
  it('destroys the window, so nothing of it stays in memory, and it can be created again', () => {
    create();
    const first = created();
    desk.destroyDeskWindow();
    expect([first.destroyed, desk.deskWindow()]).toEqual([true, null]);
    create();
    expect(hooks.FakeWindow.instances).toHaveLength(2);
  });

  it('forgets a window that was closed from outside', () => {
    create();
    created().destroy();
    expect(desk.deskWindow()).toBeNull();
  });
});
