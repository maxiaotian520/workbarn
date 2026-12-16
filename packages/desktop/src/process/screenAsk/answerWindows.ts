/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, screen, type WebContents } from 'electron';
import { ADAPTER_BRIDGE_EVENT_KEY } from '@/common/adapter/constant';
import {
  SCREEN_ASK_ANSWER_ROUTE,
  type ScreenAskAnswerOp,
  type ScreenAskSubmit,
  type ScreenAskTicket,
  type ScreenRect,
} from '@/common/types/screenAsk';
import { markSatelliteWindow } from '@process/services/workbarn/workspace/browser/host/frameWindows';
import { getZoomFactor } from '@process/utils/zoom';
import { clampBubbleSize, placeBubble, type Size } from './geometry';
import { decodePng } from './requests';

/**
 * The answer bubbles of the screen ask: a small transparent window beside the marked part that asks the agent and
 * shows the answer. The marked image is saved under Workbarn's data folder (the conversation refers to it, so it
 * stays when the bubble closes; images older than 30 days are removed). Several bubbles may be open at once.
 */

/** Size of a bubble before its page measured its content (DIP). */
export const BUBBLE_INITIAL_SIZE: Size = { width: 360, height: 140 };
/** Saved images older than this are removed. */
export const IMAGE_KEEP_MS = 30 * 24 * 60 * 60_000;
/** A bubble whose page never says it is drawn is closed (it would stay hidden in memory). */
export const BUBBLE_READY_TIMEOUT_MS = 60_000;

type Bubble = { ticket: ScreenAskTicket; window: BrowserWindow; ready: boolean };

const bubbles = new Map<string, Bubble>();

const alive = (bubble: Bubble | undefined): bubble is Bubble =>
  Boolean(bubble && !bubble.window.isDestroyed() && !bubble.window.webContents.isDestroyed());

const workAreaOf = (rect: ScreenRect): ScreenRect => screen.getDisplayMatching(rect).workArea;

/** Removes saved images older than 30 days (best effort, in the background). */
export async function pruneImages(folder: string, now = Date.now()): Promise<void> {
  const names = await fs.promises.readdir(folder).catch((): string[] => []);
  await Promise.all(
    names
      .filter((name) => name.endsWith('.png'))
      .map(async (name) => {
        const file = path.join(folder, name);
        const stat = await fs.promises.stat(file).catch((): null => null);
        if (stat && now - stat.mtimeMs > IMAGE_KEEP_MS) await fs.promises.rm(file, { force: true }).catch(() => {});
      })
  );
}

/** Saves the marked image as `<folder>/<askId>.png`. */
async function saveImage(folder: string, askId: string, dataUrl: string): Promise<string> {
  const bytes = decodePng(dataUrl);
  await fs.promises.mkdir(folder, { recursive: true });
  const file = path.join(folder, `${askId}.png`);
  await fs.promises.writeFile(file, bytes);
  void pruneImages(folder).catch(() => {});
  return file;
}

/** The bubble's size in DIP: the page measures in its own (zoomed) pixels. */
function windowSize(bubble: Bubble, size: Size): Size {
  const zoom = bubble.window.webContents.getZoomFactor() || 1;
  return clampBubbleSize({ width: size.width * zoom, height: size.height * zoom }, workAreaOf(bubble.ticket.rect));
}

function place(bubble: Bubble, size: Size): void {
  if (!alive(bubble)) return;
  bubble.window.setBounds(placeBubble(bubble.ticket.rect, size, workAreaOf(bubble.ticket.rect)));
}

function closeBubble(askId: string): void {
  const bubble = bubbles.get(askId);
  bubbles.delete(askId);
  if (bubble && !bubble.window.isDestroyed()) bubble.window.destroy();
}

/**
 * The user asked: the image is saved, a ticket is kept for the bubble's page, and the bubble opens (hidden until
 * its page is drawn). Returns the ask id.
 */
export async function openAnswer(submit: ScreenAskSubmit, folder: string, entry: string | undefined): Promise<string> {
  const askId = randomUUID();
  const imagePath = await saveImage(folder, askId, submit.imagePng);
  const ticket: ScreenAskTicket = {
    askId,
    question: submit.question,
    agent: submit.agent,
    imagePath,
    rect: { ...submit.rect },
    createdAt: Date.now(),
  };
  const workArea = workAreaOf(ticket.rect);
  const size = clampBubbleSize(BUBBLE_INITIAL_SIZE, workArea);
  const window = new BrowserWindow({
    ...placeBubble(ticket.rect, size, workArea),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    title: 'Workbarn',
    webPreferences: { preload: path.join(app.getAppPath(), 'out/preload/index.js') },
  });
  const bubble: Bubble = { ticket, window, ready: false };
  bubbles.set(askId, bubble);
  markSatelliteWindow(window);
  if (process.platform !== 'darwin') window.removeMenu();
  window.setAlwaysOnTop(true, 'floating');
  window.on('page-title-updated', (event) => event.preventDefault());
  window.webContents.once('did-finish-load', () => {
    if (!window.isDestroyed()) window.webContents.setZoomFactor(getZoomFactor());
  });
  const readyTimer = setTimeout(() => {
    if (bubbles.get(askId) !== bubble || bubble.ready) return;
    console.warn('[ScreenAsk] An answer bubble did not report ready; it is closed.');
    closeBubble(askId);
  }, BUBBLE_READY_TIMEOUT_MS);
  readyTimer.unref?.();
  window.webContents.on('render-process-gone', () => closeBubble(askId));
  window.on('closed', () => {
    clearTimeout(readyTimer);
    if (bubbles.get(askId) === bubble) bubbles.delete(askId);
  });
  const base = entry ?? pathToFileURL(path.join(app.getAppPath(), 'out/renderer/index.html')).href;
  void window
    .loadURL(`${base}#${SCREEN_ASK_ANSWER_ROUTE}?ask=${encodeURIComponent(askId)}`)
    .catch((error: unknown) => console.warn('[ScreenAsk] answer bubble did not load:', error));
  return askId;
}

/** Whether this sender is the bubble of this ask. */
export const isAnswerSender = (askId: string, sender: WebContents): boolean => {
  const bubble = bubbles.get(askId);
  return alive(bubble) && bubble.window.webContents === sender;
};

/** `screenAskTicket`: what the bubble's page needs to ask. */
export function answerTicket(askId: string): ScreenAskTicket {
  const bubble = bubbles.get(askId);
  if (!bubble) throw new Error('This screen ask is gone.');
  return { ...bubble.ticket, rect: { ...bubble.ticket.rect } };
}

/** `screenAskAnswerWindow`: the bubble's page shows, resizes or closes its window. */
export function answerWindowOp(op: ScreenAskAnswerOp): void {
  const bubble = bubbles.get(op.askId);
  if (op.op === 'close') {
    closeBubble(op.askId);
    return;
  }
  if (!alive(bubble)) throw new Error('This screen ask is gone.');
  if (op.op === 'resize') {
    place(bubble, windowSize(bubble, op));
    return;
  }
  bubble.ready = true;
  // Shown without taking the keyboard from the program the user works in.
  if (!bubble.window.isVisible()) bubble.window.showInactive();
  bubble.window.setAlwaysOnTop(true, 'floating');
}

/** Sends one bridge event to every bubble (e.g. the theme changed). */
export function sendToBubbles(name: string, data: unknown): void {
  for (const bubble of bubbles.values())
    if (alive(bubble)) bubble.window.webContents.send(ADAPTER_BRIDGE_EVENT_KEY, JSON.stringify({ name, data }));
}

/** Closes every bubble (Workbarn quits). */
export function destroyAnswers(): void {
  // Deleting the current entry while iterating a Map is safe.
  for (const askId of bubbles.keys()) closeBubble(askId);
}

/** Ids of the open bubbles (for tests and diagnostics). */
export const openAskIds = (): string[] => [...bubbles.keys()];
