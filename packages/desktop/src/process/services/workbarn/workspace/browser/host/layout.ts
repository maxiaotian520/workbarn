import type { Placement, Rect } from '../types';

/** Size of a parked page: large enough for pages to lay out and for screenshots to be readable. */
export const PARKED_BOUNDS: Rect = { x: 0, y: 0, width: 1280, height: 800 };

/** Reads a rectangle out of an untrusted request; `null` when it is not one. */
export function rectOf(input: Record<string, unknown>): Rect | null {
  const [x, y, width, height] = ['x', 'y', 'width', 'height'].map((key) => Number(input[key]));
  if (![x, y, width, height].every(Number.isFinite) || width < 1 || height < 1) return null;
  return { x, y, width, height };
}

/**
 * Turns a rectangle the interface measured (CSS pixels of its window) into view bounds: scaled by the window's zoom
 * and kept inside the window's content area. `null` when nothing of it is left.
 */
export function viewBounds(rect: Rect, zoom: number, content: readonly number[]): Rect | null {
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const [maxWidth, maxHeight] = [content[0] ?? 0, content[1] ?? 0];
  const x = Math.max(0, Math.min(maxWidth, Math.round(rect.x * scale)));
  const y = Math.max(0, Math.min(maxHeight, Math.round(rect.y * scale)));
  const width = Math.max(0, Math.min(maxWidth - x, Math.round(rect.width * scale)));
  const height = Math.max(0, Math.min(maxHeight - y, Math.round(rect.height * scale)));
  return width < 1 || height < 1 ? null : { x, y, width, height };
}

export function samePlacement(a: Placement, b: Placement): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'parked' || a.windowId === (b as Extract<Placement, { windowId: number }>).windowId;
}
