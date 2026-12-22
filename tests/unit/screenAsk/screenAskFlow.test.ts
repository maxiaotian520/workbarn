import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import type { PlatformAction } from '@/common/platformTypes';
import { SCREEN_ASK_RESET_EVENT, SCREEN_ASK_SHOT_EVENT, type ScreenAskShot } from '@/common/types/screenAsk';

type Rect = { x: number; y: number; width: number; height: number };
type Display = { id: number; bounds: Rect; workArea: Rect; scaleFactor: number };

const hooks = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  class FakeWebContents {
    sent: Array<{ name: string; data: unknown }> = [];
    destroyed = false;
    zoom = 1;
    focused = 0;
    handlers = new Map<string, Handler[]>();
    send(_channel: string, payload: string): void {
      this.sent.push(JSON.parse(payload) as { name: string; data: unknown });
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    on(name: string, handler: Handler): this {
      this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]);
      return this;
    }
    once(name: string, handler: Handler): this {
      return this.on(name, handler);
    }
    emit(name: string): void {
      for (const handler of this.handlers.get(name) ?? []) handler();
    }
    setZoomFactor(value: number): void {
      this.zoom = value;
    }
    getZoomFactor(): number {
      return this.zoom;
    }
    focus(): void {
      this.focused++;
    }
    getURL(): string {
      return '';
    }
  }
  class FakeWindow {
    static instances: FakeWindow[] = [];
    webContents = new FakeWebContents();
    bounds: Rect;
    visible = false;
    /** How it was shown: 'show' takes the keyboard, 'inactive' does not. */
    shownAs = '';
    destroyed = false;
    topLevel = '';
    url = '';
    handlers = new Map<string, Handler[]>();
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
    once(name: string, handler: Handler): this {
      return this.on(name, handler);
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    isVisible(): boolean {
      return this.visible;
    }
    show(): void {
      this.visible = true;
      this.shownAs = 'show';
    }
    showInactive(): void {
      this.visible = true;
      this.shownAs = 'inactive';
    }
    hide(): void {
      this.visible = false;
    }
    focus(): void {}
    moveTop(): void {}
    setBounds(bounds: Rect): void {
      this.bounds = { ...bounds };
    }
    setAlwaysOnTop(_flag: boolean, level: string): void {
      this.topLevel = level;
    }
    removeMenu(): void {}
    getNativeWindowHandle(): Buffer {
      const handle = Buffer.alloc(8);
      handle.writeUInt32LE(1000 + FakeWindow.instances.indexOf(this), 0);
      return handle;
    }
    loadURL(url: string): Promise<void> {
      this.url = url;
      return Promise.resolve();
    }
    destroy(): void {
      this.destroyed = true;
      this.webContents.destroyed = true;
      for (const handler of this.handlers.get('closed') ?? []) handler();
    }
  }
  const image = (width: number, height: number) => ({
    width,
    height,
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: (size: { width: number; height: number }) => image(size.width, size.height),
    toDataURL: () => `data:image/png;base64,${width}x${height}`,
  });
  return {
    FakeWindow,
    image,
    displays: [] as Display[],
    cursor: { x: 0, y: 0 },
    captures: 0,
    downloads: '',
    clipboard: null as null | { png: string; width: number; height: number },
    clipboardBusy: false,
    opened: [] as string[],
    notices: [] as Array<{ title: string; body: string; whileFocused?: boolean; onClick?: () => void }>,
    /** The windows that existed (visible or not) at the moment of each capture. */
    visibleAtCapture: [] as boolean[],
    config: {} as Record<string, unknown>,
    watchers: [] as Array<{
      holdMs: number;
      onSignal: (signal: string) => void;
      running: boolean;
      focused: string[];
    }>,
  };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => hooks.downloads,
    getAppPath: () => 'D:/app',
    isPackaged: true,
    isReady: () => true,
    whenReady: async () => {},
  },
  BrowserWindow: hooks.FakeWindow,
  nativeImage: {
    createFromBuffer: (bytes: Buffer) => ({
      png: bytes.toString('base64'),
      isEmpty: () => false,
      getSize: () => ({ width: 1, height: 1 }),
    }),
  },
  clipboard: {
    writeImage: (image: { png: string }) => {
      if (!hooks.clipboardBusy) hooks.clipboard = { png: image.png, width: 1, height: 1 };
    },
    readImage: () => ({
      getSize: () => ({ width: hooks.clipboard?.width ?? 0, height: hooks.clipboard?.height ?? 0 }),
    }),
  },
  shell: { showItemInFolder: (file: string) => hooks.opened.push(file) },
  desktopCapturer: {
    getSources: async (options: { thumbnailSize: { width: number; height: number } }) => {
      hooks.captures++;
      hooks.visibleAtCapture.push(hooks.FakeWindow.instances.some((window) => window.visible && !window.destroyed));
      return hooks.displays.map((display) => ({
        display_id: String(display.id),
        thumbnail: hooks.image(options.thumbnailSize.width, options.thumbnailSize.height),
      }));
    },
  },
  screen: {
    getAllDisplays: () => hooks.displays,
    getCursorScreenPoint: () => ({ ...hooks.cursor }),
    getDisplayNearestPoint: (point: { x: number; y: number }) =>
      hooks.displays.find(
        (display) =>
          point.x >= display.bounds.x &&
          point.x < display.bounds.x + display.bounds.width &&
          point.y >= display.bounds.y &&
          point.y < display.bounds.y + display.bounds.height
      ) ?? hooks.displays[0],
    getDisplayMatching: () => hooks.displays[0],
    on: () => {},
  },
}));
vi.mock('@process/utils/zoom', () => ({ getZoomFactor: () => 1 }));
vi.mock('@process/services/workbarn/workspace/browser/host/frameWindows', () => ({ markSatelliteWindow: () => {} }));
vi.mock('@process/services/i18n', () => ({ default: { t: (key: string) => key } }));
vi.mock('@process/bridge/notificationBridge', () => ({
  showNotification: async (notice: (typeof hooks.notices)[number]) => {
    hooks.notices.push(notice);
  },
}));
vi.mock('@process/bridge/themeBridge', () => ({ onThemeChanged: () => () => {} }));
vi.mock('@process/utils/initStorage', () => ({
  ProcessConfig: {
    get: async (key: string) => hooks.config[key],
    set: async (key: string, value: unknown) => {
      hooks.config[key] = value;
    },
  },
}));
vi.mock('@process/screenAsk/altHold', async () => {
  const actual = await vi.importActual<typeof import('@process/screenAsk/altHold')>('@process/screenAsk/altHold');
  class AltHoldWatcher {
    holdMs: number;
    onSignal: (signal: string) => void;
    running = false;
    focused: string[] = [];
    constructor(options: { holdMs: number; onSignal: (signal: string) => void }) {
      this.holdMs = options.holdMs;
      this.onSignal = options.onSignal;
      hooks.watchers.push(this);
    }
    start(): void {
      this.running = true;
    }
    stop(): void {
      this.running = false;
    }
    setHoldMs(value: number): void {
      this.holdMs = value;
    }
    focus(hwnd: string): void {
      this.focused.push(hwnd);
    }
  }
  return { ...actual, AltHoldWatcher, findAltHoldExe: () => 'D:/app/resources/workbarn/screen-ask-alt-hold.exe' };
});

type ScreenAsk = typeof import('@process/screenAsk');

const PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const MAIN_SENDER = { id: 'main' } as unknown as WebContents;

let screenAsk: ScreenAsk;
let imageFolder: string;
const platform = process.platform;

const windows = (): Array<InstanceType<typeof hooks.FakeWindow>> =>
  hooks.FakeWindow.instances.filter((window) => !window.destroyed);
const overlays = (): Array<InstanceType<typeof hooks.FakeWindow>> =>
  windows().filter((window) => window.url.includes('/screen-ask/select'));
const bubbles = (): Array<InstanceType<typeof hooks.FakeWindow>> =>
  windows().filter((window) => window.url.includes('/screen-ask/answer'));
const overlayOn = (displayId: number): InstanceType<typeof hooks.FakeWindow> =>
  overlays().find((window) => window.url.endsWith(`display=${displayId}`))!;
const senderOf = (window: InstanceType<typeof hooks.FakeWindow>): WebContents =>
  window.webContents as unknown as WebContents;

const request = (action: PlatformAction, payload: Record<string, unknown> = {}, sender = MAIN_SENDER) =>
  screenAsk.handleScreenAskRequest(action, payload, sender);

/** Every overlay page says it loaded (an empty session). */
async function pagesLoaded(): Promise<void> {
  for (const window of overlays()) {
    const displayId = window.url.split('display=')[1];
    await request('screenAskReady', { displayId, session: '' }, senderOf(window));
  }
}

const shotEvents = (window: InstanceType<typeof hooks.FakeWindow>) =>
  window.webContents.sent.filter((event) => event.name === SCREEN_ASK_SHOT_EVENT);

beforeEach(async () => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  delete process.env.WORKBARN_E2E_TEST;
  hooks.FakeWindow.instances.length = 0;
  hooks.displays = [
    {
      id: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1.5,
    },
    {
      id: 2,
      bounds: { x: 1920, y: 0, width: 1280, height: 1024 },
      workArea: { x: 1920, y: 0, width: 1280, height: 984 },
      scaleFactor: 1,
    },
  ];
  hooks.cursor = { x: 2000, y: 100 };
  hooks.captures = 0;
  hooks.visibleAtCapture = [];
  hooks.config = {};
  hooks.watchers.length = 0;
  imageFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-screen-ask-'));
  hooks.downloads = path.join(imageFolder, 'Downloads');
  hooks.opened = [];
  hooks.clipboard = null;
  hooks.clipboardBusy = false;
  hooks.notices = [];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.resetModules();
  screenAsk = await import('@process/screenAsk');
  screenAsk.initScreenAsk({ imageFolder });
});

afterEach(() => {
  screenAsk.destroyScreenAsk();
  Object.defineProperty(process, 'platform', { value: platform });
  fs.rmSync(imageFolder, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a screen ask session', () => {
  it('captures first, then the overlays get the shot, and a drawn overlay is shown', async () => {
    const started = (await request('screenAskStart')) as { session: string };
    expect(hooks.captures).toBe(1);
    expect(hooks.visibleAtCapture).toEqual([false]);
    expect(overlays()).toHaveLength(2);
    const first = overlayOn(1);
    expect(first.options).toMatchObject({
      frame: false,
      backgroundColor: '#000000',
      skipTaskbar: true,
      show: false,
      enableLargerThanScreen: true,
      ...hooks.displays[0].bounds,
    });
    expect(first.topLevel).toBe('screen-saver');
    // The pages were not loaded yet: they get the shot event once they say they are ready.
    expect(shotEvents(first)).toHaveLength(0);
    await pagesLoaded();
    expect(shotEvents(first)).toEqual([{ name: SCREEN_ASK_SHOT_EVENT, data: { session: started.session } }]);

    const shot = (await request(
      'screenAskShot',
      { displayId: '1', session: started.session },
      senderOf(first)
    )) as ScreenAskShot;
    // The thumbnail box is the largest display; display 1 is exactly its physical size.
    expect(shot).toMatchObject({
      session: started.session,
      displayId: '1',
      width: 2880,
      height: 1620,
      bounds: hooks.displays[0].bounds,
      scaleFactor: 1.5,
      mode: 'rect',
      lastAgent: '',
    });
    const second = (await request(
      'screenAskShot',
      { displayId: '2', session: started.session },
      senderOf(overlayOn(2))
    )) as ScreenAskShot;
    // Display 2 came out of the shared box larger than it is: brought down to its physical size.
    expect({ width: second.width, height: second.height }).toEqual({ width: 1280, height: 1024 });

    await request('screenAskReady', { displayId: '1', session: started.session }, senderOf(first));
    expect(first.visible).toBe(true);
    // The pointer is on display 2: display 1 is shown without taking the keyboard.
    expect(first.shownAs).toBe('inactive');
    await request('screenAskReady', { displayId: '2', session: started.session }, senderOf(overlayOn(2)));
    expect(overlayOn(2).shownAs).toBe('show');
    expect(overlayOn(2).bounds).toEqual(hooks.displays[1].bounds);
  });

  it('refuses requests from other pages and for other displays', async () => {
    const { session } = (await request('screenAskStart')) as { session: string };
    await expect(request('screenAskShot', { displayId: '1', session })).rejects.toThrow('Not a screen ask overlay');
    await expect(request('screenAskShot', { displayId: '2', session }, senderOf(overlayOn(1)))).rejects.toThrow();
    await expect(request('screenAskShot', { displayId: '1', session: 'old' }, senderOf(overlayOn(1)))).rejects.toThrow(
      'ended'
    );
    await expect(request('screenAskShot', { displayId: '1' }, senderOf(overlayOn(1)))).rejects.toThrow();
  });

  it('ends on cancel: every overlay resets and hides, and the next start captures again', async () => {
    const { session } = (await request('screenAskStart')) as { session: string };
    await pagesLoaded();
    await request('screenAskReady', { displayId: '2', session }, senderOf(overlayOn(2)));
    await request('screenAskCancel', { session }, senderOf(overlayOn(2)));
    for (const window of overlays()) {
      expect(window.visible).toBe(false);
      expect(window.webContents.sent.at(-1)).toEqual({ name: SCREEN_ASK_RESET_EVENT, data: null });
    }
    // The overlays stay warm: no new windows next time.
    const next = (await request('screenAskStart')) as { session: string };
    expect(next.session).not.toBe(session);
    expect(hooks.captures).toBe(2);
    expect(hooks.FakeWindow.instances.filter((window) => window.url.includes('select'))).toHaveLength(2);
    expect(shotEvents(overlayOn(1)).at(-1)).toEqual({ name: SCREEN_ASK_SHOT_EVENT, data: { session: next.session } });
  });

  it('ignores a new start while a session is under way', async () => {
    const first = (await request('screenAskStart')) as { session: string };
    expect(await request('screenAskStart')).toBeNull();
    expect(await screenAsk.startScreenAskCapture()).toBeNull();
    expect(hooks.captures).toBe(1);
    expect(first.session).toBeTruthy();
  });

  it('ends by itself after ten minutes without requests', async () => {
    vi.useFakeTimers();
    const { session } = (await request('screenAskStart')) as { session: string };
    await pagesLoaded();
    await request('screenAskReady', { displayId: '2', session }, senderOf(overlayOn(2)));
    vi.advanceTimersByTime(10 * 60_000);
    expect(overlayOn(2).visible).toBe(false);
    expect(await request('screenAskStart')).not.toBeNull();
  });

  it('gives the session up when no overlay draws the shot', async () => {
    vi.useFakeTimers();
    await request('screenAskStart');
    vi.advanceTimersByTime(8_000);
    expect(await request('screenAskStart')).not.toBeNull();
  });

  it('closes idle overlays a minute after the session', async () => {
    vi.useFakeTimers();
    const { session } = (await request('screenAskStart')) as { session: string };
    await request('screenAskCancel', { session }, senderOf(overlayOn(1)));
    vi.advanceTimersByTime(60_000);
    expect(overlays()).toHaveLength(0);
  });
});

describe('asking', () => {
  const submitPayload = (session: string) => ({
    session,
    displayId: '1',
    imagePng: PNG,
    rect: { x: 100, y: 200, width: 300, height: 100 },
    mode: 'freehand',
    question: 'What is this?',
    agent: '__workbarn_auto__',
  });

  it('saves the image, opens a bubble beside the selection, and ends the session', async () => {
    const { session } = (await request('screenAskStart')) as { session: string };
    await pagesLoaded();
    const { askId } = (await request('screenAskSubmit', submitPayload(session), senderOf(overlayOn(1)))) as {
      askId: string;
    };
    expect(
      fs
        .readFileSync(path.join(imageFolder, `${askId}.png`))
        .subarray(1, 4)
        .toString()
    ).toBe('PNG');
    expect(overlays().every((window) => !window.visible)).toBe(true);
    // The choice is remembered for the next time.
    await vi.waitFor(() => expect(hooks.config['screenAsk.mode']).toBe('freehand'));
    expect(hooks.config['screenAsk.lastAgent']).toBe('__workbarn_auto__');

    const [bubble] = bubbles();
    expect(bubble.url).toContain(`#/screen-ask/answer?ask=${askId}`);
    expect(bubble.options).toMatchObject({ transparent: true, backgroundColor: '#00000000', show: false });
    expect(bubble.topLevel).toBe('floating');
    expect(bubble.bounds).toEqual({ x: 412, y: 200, width: 360, height: 140 });

    // The bubble's page asks for its ticket, sizes and shows itself, then closes on a click.
    await expect(request('screenAskTicket', { askId })).rejects.toThrow();
    const ticket = await request('screenAskTicket', { askId }, senderOf(bubble));
    expect(ticket).toMatchObject({
      askId,
      question: 'What is this?',
      agent: '__workbarn_auto__',
      imagePath: path.join(imageFolder, `${askId}.png`),
      rect: { x: 100, y: 200, width: 300, height: 100 },
    });
    await request('screenAskAnswerWindow', { askId, op: 'resize', width: 600, height: 50 }, senderOf(bubble));
    expect(bubble.bounds).toEqual({ x: 412, y: 200, width: 520, height: 80 });
    expect(bubble.visible).toBe(false);
    await request('screenAskAnswerWindow', { askId, op: 'ready' }, senderOf(bubble));
    expect(bubble.shownAs).toBe('inactive');
    await request('screenAskAnswerWindow', { askId, op: 'close' }, senderOf(bubble));
    expect(bubbles()).toHaveLength(0);
    await expect(request('screenAskTicket', { askId }, senderOf(bubble))).rejects.toThrow();
    // The image stays: the conversation refers to it.
    expect(fs.existsSync(path.join(imageFolder, `${askId}.png`))).toBe(true);
  });

  it('starts the next session in the mode and with the agent used last', async () => {
    const { session } = (await request('screenAskStart')) as { session: string };
    await request('screenAskSubmit', submitPayload(session), senderOf(overlayOn(1)));
    await vi.waitFor(() => expect(hooks.config['screenAsk.lastAgent']).toBe('__workbarn_auto__'));
    const next = (await request('screenAskStart')) as { session: string };
    await pagesLoaded();
    const shot = (await request(
      'screenAskShot',
      { displayId: '1', session: next.session },
      senderOf(overlayOn(1))
    )) as ScreenAskShot;
    expect(shot).toMatchObject({ mode: 'freehand', lastAgent: '__workbarn_auto__' });
  });

  it('refuses a submit for a session that ended', async () => {
    const { session } = (await request('screenAskStart')) as { session: string };
    await request('screenAskCancel', { session }, senderOf(overlayOn(1)));
    await expect(request('screenAskSubmit', submitPayload(session), senderOf(overlayOn(1)))).rejects.toThrow('ended');
    expect(bubbles()).toHaveLength(0);
  });

  it('keeps several bubbles open at once', async () => {
    for (let index = 0; index < 2; index++) {
      const { session } = (await request('screenAskStart')) as { session: string };
      await request('screenAskSubmit', submitPayload(session), senderOf(overlayOn(1)));
    }
    expect(bubbles()).toHaveLength(2);
  });
});

describe('copying the marked part', () => {
  const copy = (session: string, sender = senderOf(overlayOn(1))) =>
    request('screenAskCopy', { session, imagePng: PNG, mode: 'freehand' }, sender);

  it('puts the picture on the clipboard, writes no file and keeps the session', async () => {
    const { session } = (await request('screenAskStart')) as { session: string };
    await pagesLoaded();
    await request('screenAskReady', { displayId: '1', session }, senderOf(overlayOn(1)));
    await copy(session);
    expect(hooks.clipboard?.png).toBe(PNG.split(',')[1]);
    expect(overlayOn(1).visible).toBe(true);
    expect(fs.readdirSync(imageFolder)).toEqual([]);
    expect(hooks.notices).toHaveLength(0);
    await vi.waitFor(() => expect(hooks.config['screenAsk.mode']).toBe('freehand'));
  });

  it('says so when the clipboard did not take it, and refuses other pages and ended sessions', async () => {
    const { session } = (await request('screenAskStart')) as { session: string };
    await expect(copy(session, MAIN_SENDER)).rejects.toThrow('Not a screen ask overlay');
    await expect(copy('old')).rejects.toThrow('ended');
    hooks.clipboardBusy = true;
    await expect(copy(session)).rejects.toThrow('clipboard');
  });
});

describe('saving the marked part', () => {
  const save = (session: string, sender = senderOf(overlayOn(1))) =>
    request('screenAskSave', { session, imagePng: PNG, mode: 'freehand' }, sender) as Promise<{ path: string }>;

  it('writes the picture to Downloads, tells the user, ends the session and asks nothing', async () => {
    const { session } = (await request('screenAskStart')) as { session: string };
    await pagesLoaded();
    await request('screenAskReady', { displayId: '1', session }, senderOf(overlayOn(1)));
    const { path: file } = await save(session);
    expect(path.dirname(file)).toBe(hooks.downloads);
    expect(path.basename(file)).toMatch(/^Screenshot \d{4}-\d{2}-\d{2} \d{6}\.png$/);
    expect(fs.readFileSync(file).toString('base64')).toBe(PNG.split(',')[1]);
    expect(overlays().every((window) => !window.visible)).toBe(true);
    expect(bubbles()).toHaveLength(0);
    // Only the picture in Downloads: no copy is kept for a conversation.
    expect(fs.readdirSync(imageFolder)).toEqual(['Downloads']);

    expect(hooks.notices).toMatchObject([
      { title: 'screenAsk.select.saved', body: path.basename(file), whileFocused: true },
    ]);
    hooks.notices[0].onClick?.();
    expect(hooks.opened).toEqual([file]);
    await vi.waitFor(() => expect(hooks.config['screenAsk.mode']).toBe('freehand'));
    expect(hooks.config['screenAsk.lastAgent']).toBeUndefined();
    expect(await request('screenAskStart')).not.toBeNull();
  });

  it('keeps the overlay when the file cannot be written', async () => {
    // A file where the folder should be.
    fs.writeFileSync(hooks.downloads, '');
    const { session } = (await request('screenAskStart')) as { session: string };
    await pagesLoaded();
    await request('screenAskReady', { displayId: '1', session }, senderOf(overlayOn(1)));
    await expect(save(session)).rejects.toThrow();
    expect(overlayOn(1).visible).toBe(true);
    expect(hooks.notices).toHaveLength(0);
  });

  it('refuses other pages, a session that ended and data that is not a PNG', async () => {
    const { session } = (await request('screenAskStart')) as { session: string };
    await expect(save(session, MAIN_SENDER)).rejects.toThrow('Not a screen ask overlay');
    await expect(save('old')).rejects.toThrow('ended');
    await expect(
      request(
        'screenAskSave',
        { session, imagePng: 'data:image/png;base64,AAAA', mode: 'rect' },
        senderOf(overlayOn(1))
      )
    ).rejects.toThrow('not a PNG');
    expect(fs.existsSync(hooks.downloads)).toBe(false);
  });
});

describe('the Alt key and the settings', () => {
  it('starts the watcher at startup; `arm` gets shots and overlays ready and `hold` starts a session once', async () => {
    await screenAsk.startScreenAsk();
    const [watcher] = hooks.watchers;
    expect(watcher).toMatchObject({ running: true, holdMs: 500 });
    watcher.onSignal('arm');
    expect(overlays()).toHaveLength(2);
    expect(hooks.captures).toBe(1);
    expect(hooks.visibleAtCapture).toEqual([false]);
    await pagesLoaded();
    expect(shotEvents(overlayOn(1))).toHaveLength(0);
    // The screenshots taken during the hold are used: nothing is captured again.
    watcher.onSignal('hold');
    await vi.waitFor(() => expect(shotEvents(overlayOn(1))).toHaveLength(1));
    expect(hooks.captures).toBe(1);
    // Holding Alt again during the session does nothing.
    watcher.onSignal('hold');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hooks.captures).toBe(1);
    expect(overlays()).toHaveLength(2);
  });

  it('takes new screenshots when the early ones are too old or the displays changed', async () => {
    vi.useFakeTimers();
    await screenAsk.startScreenAsk();
    const [watcher] = hooks.watchers;
    watcher.onSignal('arm');
    vi.advanceTimersByTime(1_500);
    watcher.onSignal('hold');
    await vi.waitFor(() => expect(hooks.captures).toBe(2));
    await pagesLoaded();
    const [{ data }] = shotEvents(overlayOn(1)) as Array<{ data: { session: string } }>;
    await request('screenAskCancel', { session: data.session }, senderOf(overlayOn(1)));

    watcher.onSignal('arm');
    expect(hooks.captures).toBe(3);
    hooks.displays = [{ ...hooks.displays[0], scaleFactor: 2 }, hooks.displays[1]];
    watcher.onSignal('hold');
    await vi.waitFor(() => expect(hooks.captures).toBe(4));
  });

  it('ends the session when Escape is pressed with Alt still held, also before the overlay is there', async () => {
    await screenAsk.startScreenAsk();
    const [watcher] = hooks.watchers;
    watcher.onSignal('arm');
    await pagesLoaded();
    watcher.onSignal('hold');
    // Still being started: nothing may appear afterwards.
    watcher.onSignal('cancel');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(shotEvents(overlayOn(1))).toHaveLength(0);

    watcher.onSignal('hold');
    await vi.waitFor(() => expect(shotEvents(overlayOn(1))).toHaveLength(1));
    const [{ data }] = shotEvents(overlayOn(1)) as Array<{ data: { session: string } }>;
    await request('screenAskReady', { displayId: '1', session: data.session }, senderOf(overlayOn(1)));
    expect(overlayOn(1).visible).toBe(true);
    watcher.onSignal('cancel');
    expect(overlayOn(1).visible).toBe(false);
    expect(await request('screenAskStart')).not.toBeNull();
  });

  it('never shows the early screenshots when started without the Alt key', async () => {
    await screenAsk.startScreenAsk();
    hooks.watchers[0].onSignal('arm');
    expect(await request('screenAskStart')).not.toBeNull();
    expect(hooks.captures).toBe(2);
  });

  it('brings the overlay that takes the keyboard to the front through the watcher', async () => {
    await screenAsk.startScreenAsk();
    const { session } = (await request('screenAskStart')) as { session: string };
    await pagesLoaded();
    await request('screenAskReady', { displayId: '2', session }, senderOf(overlayOn(2)));
    const handle = String(1000 + hooks.FakeWindow.instances.indexOf(overlayOn(2)));
    expect(hooks.watchers[0].focused).toEqual([handle]);
  });

  it('does not start the watcher when switched off, in validation runs, or off Windows', async () => {
    hooks.config['screenAsk.enabled'] = false;
    await screenAsk.startScreenAsk();
    expect(hooks.watchers).toHaveLength(0);
    hooks.config['screenAsk.enabled'] = true;
    process.env.WORKBARN_E2E_TEST = '1';
    await screenAsk.startScreenAsk();
    expect(hooks.watchers).toHaveLength(0);
    // `screenAskStart` still works there: validation runs use it.
    expect(await request('screenAskStart')).not.toBeNull();
    delete process.env.WORKBARN_E2E_TEST;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    await screenAsk.startScreenAsk();
    expect(hooks.watchers).toHaveLength(0);
  });

  it('reads and saves the settings, and applies them at once', async () => {
    expect(await request('screenAskSettings')).toEqual({ enabled: true, holdMs: 500 });
    hooks.config['screenAsk.holdMs'] = 99999;
    expect(await request('screenAskSettings')).toEqual({ enabled: true, holdMs: 3000 });
    await screenAsk.startScreenAsk();
    const [watcher] = hooks.watchers;
    expect(await request('screenAskSettingsSet', { holdMs: 1500 })).toEqual({ enabled: true, holdMs: 1500 });
    expect(watcher.holdMs).toBe(1500);
    expect(await request('screenAskSettingsSet', { enabled: false })).toEqual({ enabled: false, holdMs: 1500 });
    expect(watcher.running).toBe(false);
    expect(hooks.config['screenAsk.enabled']).toBe(false);
    await request('screenAskSettingsSet', { enabled: true });
    expect(hooks.watchers.at(-1)?.running).toBe(true);
    await expect(request('screenAskSettingsSet', { enabled: 'on' })).rejects.toThrow();
  });
});
