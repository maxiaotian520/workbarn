import { BaseWindow, screen } from 'electron';
import type { WebContentsView } from 'electron';
import { passInstallerClose } from './frameWindows';
import { PARKED_BOUNDS } from './layout';

/** Where Windows itself keeps minimized windows: no display reaches it. */
const OFF_SCREEN = -32000;
const DISPLAY_EVENTS = ['display-added', 'display-removed', 'display-metrics-changed'] as const;

export type Parking = {
  /** Parks the page in a window of its own (created now); `false` when no window may be created at the moment. */
  add(view: WebContentsView): boolean;
  /** Takes the page out and closes its parking window. */
  remove(view: WebContentsView): void;
  /** Closes every parking window; pages in them are left on no window. */
  destroy(): void;
  windows(): BaseWindow[];
};

/**
 * Where pages live while no frame shows them, so agents keep working with the browser closed.
 *
 * Measured on Electron 37 / Windows:
 * - A page on no window or on a hidden window is `hidden` (no animation frames) and screenshots of it never return.
 * - A page put into a window at the moment that window is shown counts as shown, and stays so afterwards (its
 *   background throttling is off), wherever the window is. A page added later to an off-screen window that is already
 *   up is treated as covered and stays `hidden`.
 * - Pages stacked in ONE window: screenshots of the covered ones time out.
 * So every parked page gets a window of its own, opened for it.
 * Since Electron 45 such a page is not drawn either, unless its engine keeps it so (`PageEngine.setParked`).
 *
 * A parking window is shown, but where nobody sees or reaches it: off every display, fully transparent,
 * click-through, never focused, not in the taskbar or Alt-Tab. It has no web page of its own (`BaseWindow`), so it is
 * not among `BrowserWindow.getAllWindows()`. There is none while no page is parked.
 */
export function createParking(options: { mayCreate: () => boolean }): Parking {
  const lots = new Map<WebContentsView, BaseWindow>();
  // A changed display layout may pull stray windows back onto a display.
  const keepAway = (): void => {
    for (const window of lots.values()) if (!window.isDestroyed()) window.setPosition(OFF_SCREEN, OFF_SCREEN);
  };
  const watchDisplays = (on: boolean): void => {
    for (const event of DISPLAY_EVENTS) {
      screen.removeListener(event as 'display-added', keepAway);
      if (on) screen.on(event as 'display-added', keepAway);
    }
  };
  const open = (): BaseWindow => {
    const window = new BaseWindow({
      x: OFF_SCREEN,
      y: OFF_SCREEN,
      width: PARKED_BOUNDS.width,
      height: PARKED_BOUNDS.height,
      show: false,
      frame: false,
      skipTaskbar: true,
      focusable: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      opacity: 0,
      // A tool window is in neither the taskbar nor Alt-Tab.
      ...(process.platform === 'darwin' ? {} : { type: 'toolbar' }),
    });
    passInstallerClose(window);
    window.setIgnoreMouseEvents(true);
    window.showInactive();
    return window;
  };
  const close = (view: WebContentsView, takeOut: boolean): void => {
    const window = lots.get(view);
    if (!window) return;
    lots.delete(view);
    if (lots.size === 0) watchDisplays(false);
    if (window.isDestroyed()) return;
    try {
      if (takeOut) window.contentView.removeChildView(view);
    } catch {
      // The page went away with its tab.
    }
    window.destroy();
  };
  return {
    add(view) {
      const existing = lots.get(view);
      if (existing && !existing.isDestroyed()) return true;
      if (!options.mayCreate()) return false;
      const window = open();
      if (lots.size === 0) watchDisplays(true);
      lots.set(view, window);
      // Closed from outside (the app quitting): the page is simply on no window any more.
      window.once('closed', () => {
        if (lots.get(view) === window) close(view, false);
      });
      window.contentView.addChildView(view);
      view.setBounds(PARKED_BOUNDS);
      return true;
    },
    remove: (view) => close(view, true),
    destroy() {
      for (const view of Array.from(lots.keys())) close(view, true);
    },
    windows: () => [...lots.values()].filter((window) => !window.isDestroyed()),
  };
}
