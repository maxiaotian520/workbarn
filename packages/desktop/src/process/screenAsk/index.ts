/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import path from 'node:path';
import { app, clipboard, ClipboardItem, nativeImage, shell, type BrowserWindow, type WebContents } from 'electron';
import type { PlatformAction } from '@/common/platformTypes';
import {
  type ScreenAskMode,
  type ScreenAskSettings,
  type ScreenAskShot,
  type ScreenAskTicket,
} from '@/common/types/screenAsk';
import { showNotification } from '@process/bridge/notificationBridge';
import { onThemeChanged } from '@process/bridge/themeBridge';
import i18n from '@process/services/i18n';
import { ProcessConfig } from '@process/utils/initStorage';
import { AltTapWatcher, findAltTapExe, type AltTapSignal } from './altTap';
import {
  answerTicket,
  answerWindowOp,
  destroyAnswers,
  isAnswerSender,
  openAnswer,
  sendToBubbles,
} from './answerWindows';
import {
  activeSessionId,
  captureEarly,
  endSession,
  isCurrentSession,
  sessionReady,
  sessionShot,
  startSession,
} from './captureSession';
import { handleToDecimal } from './geometry';
import { configureOverlays, destroyOverlays, overlayOf, sendToOverlays, warmOverlays } from './overlayWindows';
import {
  decodePng,
  parseAnswerOp,
  parseAskId,
  parseDisplaySession,
  parsePicture,
  parseSession,
  parseSettingsPatch,
  parseSubmit,
} from './requests';
import { saveCapture } from './saveCapture';

/**
 * 截图问 AI (screen ask): tapping Alt twice anywhere on the desktop freezes the screen; the user marks part of it,
 * which copies it to the clipboard, and may then ask an agent and read the answer beside the spot, or keep
 * the picture in Downloads. This file wires the parts together (key watcher, capture session, overlays, answer
 * bubbles), keeps the settings, and serves the `screenAsk*` requests. The contract with the pages is
 * `common/types/screenAsk.ts`.
 */

export const SCREEN_ASK_ACTIONS: ReadonlySet<PlatformAction> = new Set<PlatformAction>([
  'screenAskStart',
  'screenAskShot',
  'screenAskReady',
  'screenAskCancel',
  'screenAskSubmit',
  'screenAskCopy',
  'screenAskSave',
  'screenAskTicket',
  'screenAskAnswerWindow',
  'screenAskSettings',
  'screenAskSettingsSet',
]);

const THEME_EVENT = 'theme:changed';

export type ScreenAskDeps = {
  /** Folder of the saved marked images (`<data>/screen-ask`). */
  imageFolder: string;
};

let deps: ScreenAskDeps | null = null;
let mainWindow: BrowserWindow | null = null;
let watcher: AltTapWatcher | null = null;
let missingExeWarned = false;

const isValidationRun = (): boolean => process.env.WORKBARN_E2E_TEST === '1';

/** The interface entry the main window was loaded from (the dev server while developing). */
function interfaceEntry(): string | undefined {
  const current = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.getURL().split('#')[0] : '';
  return /^(file|https?):/.test(current)
    ? current
    : (!app.isPackaged && process.env['ELECTRON_RENDERER_URL']) || undefined;
}

/** The settings as saved, with defaults applied. */
export async function readScreenAskSettings(): Promise<ScreenAskSettings> {
  return { enabled: (await ProcessConfig.get('screenAsk.enabled')) !== false };
}

/** The selection mode and agent used last time. */
async function remembered(): Promise<{ mode: ScreenAskMode; lastAgent: string }> {
  const mode = await ProcessConfig.get('screenAsk.mode');
  const lastAgent = await ProcessConfig.get('screenAsk.lastAgent');
  return { mode: mode === 'freehand' ? 'freehand' : 'rect', lastAgent: typeof lastAgent === 'string' ? lastAgent : '' };
}

function onSignal(signal: AltTapSignal): void {
  if (signal === 'arm') {
    // Alt was tapped once: the screenshots and the overlays get ready in case the second tap follows.
    if (activeSessionId()) return;
    captureEarly();
    warmOverlays();
    return;
  }
  void startSession(remembered, true).catch((error: unknown) => console.warn('[ScreenAsk] capture failed:', error));
}

/** Starts the key watcher (Windows, packaged, not in validation runs). */
function startWatcher(): void {
  if (process.platform !== 'win32' || isValidationRun()) return;
  if (watcher) {
    watcher.start();
    return;
  }
  const exe = findAltTapExe();
  if (!exe) {
    if (!missingExeWarned) console.warn('[ScreenAsk] The Alt key watcher is not built; tapping Alt does nothing.');
    missingExeWarned = true;
    return;
  }
  watcher = new AltTapWatcher({ exe, onSignal });
  watcher.start();
}

function stopWatcher(): void {
  watcher?.stop();
  watcher = null;
}

/** Starts a screen ask now (the tray menu or `screenAskStart`). Null when one is under way. */
export async function startScreenAskCapture(): Promise<string | null> {
  return startSession(remembered);
}

async function applySettings(patch: Partial<ScreenAskSettings>): Promise<ScreenAskSettings> {
  if (patch.enabled !== undefined) await ProcessConfig.set('screenAsk.enabled', patch.enabled);
  const settings = await readScreenAskSettings();
  if (settings.enabled) startWatcher();
  else stopWatcher();
  return settings;
}

async function clipboardPictureSize(): Promise<{ width: number; height: number }> {
  const item = (await clipboard.read()).find((entry) => entry.types.includes('image/png'));
  if (!item) return { width: 0, height: 0 };
  const picture = await item.getType('image/png');
  return nativeImage.createFromBuffer(Buffer.from(await picture.arrayBuffer())).getSize();
}

/** Puts the marked part on the clipboard as a picture; throws when another program kept the clipboard to itself. */
async function copyToClipboard(imagePng: string): Promise<void> {
  const png = decodePng(imagePng);
  const image = nativeImage.createFromBuffer(png);
  if (image.isEmpty()) throw new Error('The picture could not be read.');
  await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })]);
  // What is there now tells whether it worked: a program that holds the clipboard makes a write do nothing.
  const wanted = image.getSize();
  const copied = await clipboardPictureSize();
  if (copied.width !== wanted.width || copied.height !== wanted.height) throw new Error('The clipboard is in use.');
}

function rememberMode(mode: ScreenAskMode): void {
  void ProcessConfig.set('screenAsk.mode', mode).catch((error: unknown) =>
    console.warn('[ScreenAsk] Failed to remember the choice:', error)
  );
}

/** Keeps the marked part as a file in the user's Downloads folder; the notice shows it in the file manager. */
async function saveToDownloads(imagePng: string): Promise<string> {
  const file = await saveCapture(app.getPath('downloads'), decodePng(imagePng));
  void showNotification({
    title: i18n.t('screenAsk.select.saved'),
    body: path.basename(file),
    // The user just asked for this file, also when Workbarn itself was on screen.
    whileFocused: true,
    onClick: () => shell.showItemInFolder(file),
  }).catch((error: unknown) => console.warn('[ScreenAsk] saved notice failed:', error));
  return file;
}

function requireOverlay(sender: WebContents, displayId?: string): void {
  if (isValidationRun()) return;
  const overlay = overlayOf(sender);
  if (!overlay) throw new Error('Not a screen ask overlay.');
  if (displayId !== undefined && overlay.displayId !== displayId) throw new Error('Not this display’s overlay.');
}

function requireBubble(askId: string, sender: WebContents): void {
  if (!isValidationRun() && !isAnswerSender(askId, sender)) throw new Error('Not this screen ask’s bubble.');
}

/** Serves the `screenAsk*` requests of Workbarn's pages (see `SCREEN_ASK_ACTIONS`). */
export async function handleScreenAskRequest(
  action: PlatformAction,
  payload: Record<string, unknown>,
  sender: WebContents
): Promise<unknown> {
  switch (action) {
    case 'screenAskStart': {
      const session = await startScreenAskCapture();
      return session ? { session } : null;
    }
    case 'screenAskShot': {
      const { displayId, session } = parseDisplaySession(payload, false);
      requireOverlay(sender, displayId);
      return sessionShot(displayId, session) satisfies ScreenAskShot;
    }
    case 'screenAskReady': {
      const { displayId, session } = parseDisplaySession(payload, true);
      requireOverlay(sender, displayId);
      sessionReady(displayId, session);
      return null;
    }
    case 'screenAskCancel': {
      const session = parseSession(payload);
      requireOverlay(sender);
      if (isCurrentSession(session)) endSession();
      return null;
    }
    case 'screenAskSubmit': {
      const submit = parseSubmit(payload);
      requireOverlay(sender);
      if (!isCurrentSession(submit.session)) throw new Error('The screen ask session has ended.');
      if (!deps) throw new Error('Screen ask is not ready.');
      // The bubble first: when saving fails the overlay stays and the page can say so.
      const askId = await openAnswer(submit, deps.imageFolder, interfaceEntry());
      endSession();
      void Promise.all([
        ProcessConfig.set('screenAsk.mode', submit.mode),
        ProcessConfig.set('screenAsk.lastAgent', submit.agent),
      ]).catch((error: unknown) => console.warn('[ScreenAsk] Failed to remember the choice:', error));
      return { askId };
    }
    case 'screenAskCopy': {
      const copy = parsePicture(payload);
      requireOverlay(sender);
      if (!isCurrentSession(copy.session)) throw new Error('The screen ask session has ended.');
      await copyToClipboard(copy.imagePng);
      rememberMode(copy.mode);
      return null;
    }
    case 'screenAskSave': {
      const save = parsePicture(payload);
      requireOverlay(sender);
      if (!isCurrentSession(save.session)) throw new Error('The screen ask session has ended.');
      // Saved first: when it fails the overlay stays and the page can say so.
      const file = await saveToDownloads(save.imagePng);
      if (isCurrentSession(save.session)) endSession();
      rememberMode(save.mode);
      return { path: file };
    }
    case 'screenAskTicket': {
      const askId = parseAskId(payload);
      requireBubble(askId, sender);
      return answerTicket(askId) satisfies ScreenAskTicket;
    }
    case 'screenAskAnswerWindow': {
      const op = parseAnswerOp(payload);
      requireBubble(op.askId, sender);
      answerWindowOp(op);
      return null;
    }
    case 'screenAskSettings':
      return readScreenAskSettings();
    case 'screenAskSettingsSet':
      return applySettings(parseSettingsPatch(payload));
    default:
      throw new Error('Unknown screen ask request.');
  }
}

/** Connects the screen ask. Called once, when the bridges are set up. */
export function initScreenAsk(dependencies: ScreenAskDeps): void {
  deps = dependencies;
  configureOverlays({
    entry: interfaceEntry,
    activeSession: activeSessionId,
    onDisplaysChanged: () => {
      if (activeSessionId()) endSession();
    },
    onOverlayGone: () => {
      if (activeSessionId()) endSession();
    },
    // Windows keeps background programs from taking the keyboard; the key watcher brings the overlay to the front.
    onFocused: (window) => watcher?.focus(handleToDecimal(window.getNativeWindowHandle())),
  });
  // These windows are not the bridge's windows: the theme is passed on by hand.
  onThemeChanged((theme) => {
    sendToOverlays(THEME_EVENT, theme);
    sendToBubbles(THEME_EVENT, theme);
  });
}

/** The main window: the overlays and bubbles load the same interface entry. */
export function setScreenAskMainWindow(window: BrowserWindow): void {
  mainWindow = window;
}

/** Starts the Alt key watcher at startup when the screen ask is switched on. */
export async function startScreenAsk(): Promise<void> {
  const settings = await readScreenAskSettings();
  if (settings.enabled) startWatcher();
}

/** Ends everything of the screen ask when Workbarn quits. */
export function destroyScreenAsk(): void {
  stopWatcher();
  endSession();
  destroyOverlays();
  destroyAnswers();
}
