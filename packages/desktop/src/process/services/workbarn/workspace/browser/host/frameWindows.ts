import type { BaseWindow, BrowserWindow } from 'electron';

/**
 * Windows the in-app browser opens for itself (standalone browser windows). Code that looks for "the main window"
 * among all windows must skip them. The parking window is a `BaseWindow`, so `BrowserWindow.getAllWindows()` never
 * lists it.
 *
 * Kept free of runtime imports: bridges and utilities import it without pulling the browser in.
 */
const frames = new WeakMap<BrowserWindow, { groupId: string }>();

export type InstallerCloseTarget = {
  /** True while the Workbarn installer is waiting for the app to close. Must not use the request up. */
  pending: () => boolean;
  /** Asks the main window to close; its close guard still decides. */
  closeMain: () => void;
};
let installerClose: InstallerCloseTarget | null = null;

/** Where a close request of the installer goes when it reaches another window (null: nowhere). */
export function setInstallerCloseTarget(target: InstallerCloseTarget | null): void {
  installerClose = target;
}

/**
 * The installer asks "the process's main window" to close, and Windows picks that as the first visible top-level
 * window without an owner. That is often one of ours (the desk assistant's always-on-top ball, a parked browser page),
 * so the main window never heard of it and the installer had to kill the app. While such a request is pending, a close
 * that reaches `window` is passed on to the main window. Any other close changes nothing.
 */
export function passInstallerClose(window: Pick<BaseWindow, 'on'>): void {
  window.on('close', () => {
    const target = installerClose;
    // After this window's own close: closing the main window destroys the windows beside it.
    if (target?.pending()) setImmediate(() => target.closeMain());
  });
}

export function markBrowserFrameWindow(window: BrowserWindow, groupId: string): void {
  frames.set(window, { groupId });
  passInstallerClose(window);
}

/** True for a standalone browser window; never for the main window. */
export function isBrowserFrameWindow(window: BrowserWindow): boolean {
  return frames.has(window);
}

/**
 * Other small windows Workbarn opens beside the main one (the desk assistant). Like standalone browser windows
 * they are never "the main window", but they carry no tab group.
 */
const satellites = new WeakSet<BrowserWindow>();

export function markSatelliteWindow(window: BrowserWindow): void {
  satellites.add(window);
  passInstallerClose(window);
}

/** True for every window that is not a main window: standalone browser windows and satellites. */
export function isSecondaryWindow(window: BrowserWindow): boolean {
  return frames.has(window) || satellites.has(window);
}

/** The tab group a standalone browser window carries. */
export function browserFrameGroup(window: BrowserWindow): string | undefined {
  return frames.get(window)?.groupId;
}
