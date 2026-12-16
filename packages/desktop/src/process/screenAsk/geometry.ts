/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import type { ScreenRect } from '@/common/types/screenAsk';

/**
 * Pure calculations of the screen ask (截图问 AI): where the answer bubble goes, how big it may be, which screenshot
 * belongs to which display, and how soon the key watcher is started again. No Electron here, so all of it is tested
 * directly.
 */

export type Size = { width: number; height: number };

/** Space between the marked part and the answer bubble (DIP). */
export const BUBBLE_GAP = 12;
export const BUBBLE_MIN_WIDTH = 240;
export const BUBBLE_MAX_WIDTH = 520;
export const BUBBLE_MIN_HEIGHT = 80;
/** The bubble is at most this share of its display's work area high. */
export const BUBBLE_MAX_HEIGHT_SHARE = 0.7;

const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), Math.max(min, max));

const finite = (value: number, fallback: number): number => (Number.isFinite(value) ? value : fallback);

/** The bubble size the page asked for, within the limits (240–520 wide, 80 to 70% of the work area high). */
export function clampBubbleSize(size: Size, workArea: ScreenRect): Size {
  const maxHeight = Math.max(BUBBLE_MIN_HEIGHT, Math.floor(workArea.height * BUBBLE_MAX_HEIGHT_SHARE));
  return {
    width: Math.round(clamp(finite(size.width, BUBBLE_MIN_WIDTH), BUBBLE_MIN_WIDTH, BUBBLE_MAX_WIDTH)),
    height: Math.round(clamp(finite(size.height, BUBBLE_MIN_HEIGHT), BUBBLE_MIN_HEIGHT, maxHeight)),
  };
}

/**
 * Where the answer bubble goes beside the marked part: right of it, else left, else below, else above; beside it
 * the bubble's top is level with the selection's top. Whatever is chosen is kept inside the display's work area.
 */
export function placeBubble(selection: ScreenRect, size: Size, workArea: ScreenRect, gap = BUBBLE_GAP): ScreenRect {
  const right = workArea.x + workArea.width;
  const bottom = workArea.y + workArea.height;
  const fitX = (x: number): number => Math.round(clamp(x, workArea.x, right - size.width));
  const fitY = (y: number): number => Math.round(clamp(y, workArea.y, bottom - size.height));
  const place = (x: number, y: number): ScreenRect => ({ x: fitX(x), y: fitY(y), ...size });

  const rightX = selection.x + selection.width + gap;
  if (rightX + size.width <= right) return place(rightX, selection.y);
  const leftX = selection.x - gap - size.width;
  if (leftX >= workArea.x) return place(leftX, selection.y);
  const belowY = selection.y + selection.height + gap;
  if (belowY + size.height <= bottom) return place(selection.x, belowY);
  const aboveY = selection.y - gap - size.height;
  if (aboveY >= workArea.y) return place(selection.x, aboveY);
  // No free side: over the selection's right part, inside the work area.
  return place(rightX, selection.y);
}

/**
 * Pairs each display with its screenshot. Electron names the display a screen source shows (`display_id`); a source
 * whose name matches no display (old drivers, remote sessions) is paired by order with the displays left over, and
 * `guessed` says so. Returns, per display index, the source index (or -1 when there is no screenshot for it).
 */
export function matchSourcesToDisplays(
  sourceDisplayIds: readonly string[],
  displayIds: readonly string[]
): { sourceOf: number[]; guessed: boolean } {
  const sourceOf = displayIds.map((id) => (id ? sourceDisplayIds.indexOf(id) : -1));
  const used = new Set(sourceOf.filter((index) => index >= 0));
  const free = sourceDisplayIds.map((_, index) => index).filter((index) => !used.has(index));
  let guessed = false;
  for (let display = 0; display < sourceOf.length; display++) {
    if (sourceOf[display] >= 0) continue;
    const next = free.shift();
    if (next === undefined) break;
    sourceOf[display] = next;
    guessed = true;
  }
  return { sourceOf, guessed };
}

/** Physical pixel size of a display. */
export function physicalSize(display: { bounds: ScreenRect; scaleFactor: number }): Size {
  return {
    width: Math.round(display.bounds.width * display.scaleFactor),
    height: Math.round(display.bounds.height * display.scaleFactor),
  };
}

/** The thumbnail size to ask the capturer for: large enough for the biggest display in physical pixels. */
export function thumbnailSizeFor(displays: ReadonlyArray<{ bounds: ScreenRect; scaleFactor: number }>): Size {
  let width = 1;
  let height = 1;
  for (const display of displays) {
    const size = physicalSize(display);
    width = Math.max(width, size.width);
    height = Math.max(height, size.height);
  }
  return { width, height };
}

/** How long to wait before starting the key watcher again after its exits within the last minute. */
export const RESTART_DELAYS_MS = [2_000, 5_000, 30_000] as const;
export const RESTART_WINDOW_MS = 60_000;

/**
 * The wait before the next start of a key watcher that ended by itself, from the times it ended (`exits`, newest
 * last). The first exit in a minute waits 2 s, the second 5 s, any more 30 s: at most a few starts a minute.
 */
export function restartDelayMs(exits: readonly number[], now: number): number {
  const recent = exits.filter((at) => now - at < RESTART_WINDOW_MS).length;
  return RESTART_DELAYS_MS[Math.min(Math.max(recent, 1), RESTART_DELAYS_MS.length) - 1];
}

/** Reads a native window handle (`getNativeWindowHandle()`, 4 or 8 bytes, little-endian) as a decimal number. */
export function handleToDecimal(handle: Uint8Array): string {
  const bytes = Buffer.from(handle.buffer, handle.byteOffset, handle.byteLength);
  if (bytes.length >= 8) return bytes.readBigUInt64LE(0).toString();
  if (bytes.length >= 4) return String(bytes.readUInt32LE(0));
  return '0';
}
