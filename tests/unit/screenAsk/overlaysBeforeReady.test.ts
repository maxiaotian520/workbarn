/**
 * The bridges set up the screen ask before Electron is ready. Electron's 'screen' module throws
 * until then, so the overlays must wait for 'ready' before they listen to display changes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OverlayHooks } from '@process/screenAsk/overlayWindows';

const state = vi.hoisted(() => ({
  ready: false,
  resolveReady: null as (() => void) | null,
  screenTouched: 0,
  listened: [] as string[],
}));

vi.mock('electron', () => {
  const screen = {
    on: (name: string) => {
      state.listened.push(name);
    },
  };
  return {
    app: {
      getAppPath: () => 'D:/app',
      isPackaged: true,
      isReady: () => state.ready,
      whenReady: () =>
        new Promise<void>((resolve) => {
          state.resolveReady = resolve;
        }),
    },
    BrowserWindow: class {},
    get screen() {
      state.screenTouched++;
      if (!state.ready) throw new Error("The 'screen' module can't be used before the app 'ready' event");
      return screen;
    },
  };
});
vi.mock('@process/utils/zoom', () => ({ getZoomFactor: () => 1 }));
vi.mock('@process/services/workbarn/workspace/browser/host/frameWindows', () => ({ markSatelliteWindow: () => {} }));

const HOOKS: OverlayHooks = {
  entry: () => undefined,
  activeSession: () => '',
  onDisplaysChanged: () => {},
  onOverlayGone: () => {},
  onFocused: () => {},
};

describe('screen ask overlays before Electron is ready', () => {
  beforeEach(() => {
    vi.resetModules();
    state.ready = false;
    state.resolveReady = null;
    state.screenTouched = 0;
    state.listened = [];
  });

  it('does not touch the screen module until ready, then listens to display changes', async () => {
    const { configureOverlays } = await import('@process/screenAsk/overlayWindows');
    expect(() => configureOverlays(HOOKS)).not.toThrow();
    expect(state.screenTouched).toBe(0);

    state.ready = true;
    state.resolveReady?.();
    await vi.waitFor(() =>
      expect(state.listened).toEqual(['display-added', 'display-removed', 'display-metrics-changed'])
    );
  });

  it('listens at once when Electron is already ready', async () => {
    state.ready = true;
    const { configureOverlays } = await import('@process/screenAsk/overlayWindows');
    configureOverlays(HOOKS);
    expect(state.listened).toEqual(['display-added', 'display-removed', 'display-metrics-changed']);
  });
});
