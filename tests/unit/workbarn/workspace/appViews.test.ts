import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (...args: unknown[]) => void;
// The electron mock is hoisted, so the fake view must be created inside vi.hoisted.
const { FakeView, created } = vi.hoisted(() => {
  const created: FakeView[] = [];
  class FakeView {
    bounds: unknown;
    destroyed = false;
    readonly webContents = {
      close: vi.fn(() => {
        this.destroyed = true;
        for (const listener of this.destroyedListeners) listener();
      }),
      isDestroyed: () => this.destroyed,
      once: (event: string, listener: Listener) => {
        if (event === 'destroyed') this.destroyedListeners.push(listener);
      },
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      loadURL: vi.fn(async () => undefined),
      reload: vi.fn(),
      session: {
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        protocol: { isProtocolHandled: vi.fn(() => false), handle: vi.fn() },
        on: vi.fn(),
        removeListener: vi.fn(),
      },
    };
    private readonly destroyedListeners: Listener[] = [];
    constructor() {
      created.push(this);
    }
    setBounds(bounds: unknown): void {
      this.bounds = bounds;
    }
  }
  return { FakeView, created };
});
type FakeView = InstanceType<typeof FakeView>;
vi.mock('electron', () => ({ WebContentsView: FakeView }));
import { AppViews } from '@/process/services/workbarn/workspace/AppViews';

const attached: FakeView[] = [];
const windowListeners: Record<string, Listener> = {};
const fakeWindow = {
  isDestroyed: () => false,
  getContentSize: () => [1200, 800],
  once: (event: string, listener: Listener) => {
    windowListeners[event] = listener;
  },
  removeListener: vi.fn(),
  contentView: {
    addChildView: (view: FakeView) => attached.push(view),
    removeChildView: (view: FakeView) => attached.splice(attached.indexOf(view), 1),
  },
  webContents: {
    getZoomFactor: () => 1,
    on: vi.fn(),
    removeListener: vi.fn(),
    isDestroyed: () => false,
    send: vi.fn(),
  },
};
const microphone: Record<string, boolean> = {};
const apps = {
  directory: 'D:/tmp/apps',
  get: (id: string) => ({
    id,
    url: `http://127.0.0.1:${id === 'a' ? 5001 : 5002}/`,
    microphone: microphone[id] === true,
  }),
};
const rect = { x: 10, y: 20, width: 300, height: 200 };
const views = () => new AppViews(apps as never);
const show = (target: AppViews, id: string) => target.show(fakeWindow as never, id, rect);

beforeEach(() => {
  created.length = 0;
  attached.length = 0;
});

describe('app views follow their tabs', () => {
  it('parks a background app and puts the same running view back', async () => {
    const target = views();
    await show(target, 'a');
    const first = created[0];
    target.hide('a', true);
    expect(attached).toEqual([]);
    expect(first.webContents.close).not.toHaveBeenCalled();
    await show(target, 'a');
    expect(created).toHaveLength(1);
    expect(attached).toEqual([first]);
    expect(first.webContents.loadURL).toHaveBeenCalledTimes(1);
  });
  it('switching between two app tabs keeps both alive and shows only one', async () => {
    const target = views();
    await show(target, 'a');
    await show(target, 'b');
    const [a, b] = created;
    expect(attached).toEqual([b]);
    expect(a.webContents.close).not.toHaveBeenCalled();
    // The late "park" from tab a must not take app b off the screen.
    target.hide('a', true);
    expect(attached).toEqual([b]);
    await show(target, 'a');
    expect(attached).toEqual([a]);
    expect(created).toHaveLength(2);
  });
  it('closes the app for real when its page goes away, on screen or parked', async () => {
    const target = views();
    await show(target, 'a');
    target.hide('a');
    expect(created[0].webContents.close).toHaveBeenCalled();
    await show(target, 'b');
    target.hide('b', true);
    target.hide('b');
    expect(created[1].webContents.close).toHaveBeenCalled();
    await show(target, 'b');
    expect(created).toHaveLength(3);
  });
  it('drops running and parked apps when the window closes', async () => {
    const target = views();
    await show(target, 'a');
    target.hide('a', true);
    windowListeners.closed?.();
    expect(created[0].webContents.close).toHaveBeenCalled();
  });
  it('keeps the old behaviour for an untargeted hide', async () => {
    const target = views();
    await show(target, 'a');
    target.hide();
    expect(attached).toEqual([]);
    expect(created[0].webContents.close).toHaveBeenCalled();
  });
});

describe('voice input for apps', () => {
  const speech = {
    transcribe: vi.fn(async () => ({ text: '你好', model: 'qwen3-asr-0.6b' })),
    hold: vi.fn(),
    keep: vi.fn(),
    release: vi.fn(),
  };
  const ask = (handler: (request: Request) => Promise<Response>, origin: string) =>
    handler(
      new Request('workbarn-speech://app/transcribe', {
        method: 'POST',
        headers: { origin },
        body: new Uint8Array([1]),
      })
    );

  it('answers only the app’s own page, and only while the app may use the microphone', async () => {
    const target = new AppViews(apps as never, speech as never);
    await show(target, 'a');
    const { handle } = created[0].webContents.session.protocol;
    expect(handle).toHaveBeenCalledWith('workbarn-speech', expect.any(Function));
    const handler = handle.mock.calls[0][1] as (request: Request) => Promise<Response>;

    microphone.a = false;
    expect((await ask(handler, 'http://127.0.0.1:5001')).status).toBe(403);
    microphone.a = true;
    expect((await ask(handler, 'http://127.0.0.1:5002')).status).toBe(403);
    expect(await (await ask(handler, 'http://127.0.0.1:5001')).json()).toEqual({ text: '你好' });
    delete microphone.a;
  });

  it('adds nothing to an app session without a speech engine', async () => {
    await show(views(), 'b');
    expect(created[0].webContents.session.protocol.handle).not.toHaveBeenCalled();
  });
});
