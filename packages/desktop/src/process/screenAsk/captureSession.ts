/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { randomUUID } from 'node:crypto';
import { desktopCapturer, screen, type Display, type NativeImage } from 'electron';
import type { ScreenAskMode, ScreenAskShot } from '@/common/types/screenAsk';
import { matchSourcesToDisplays, physicalSize, thumbnailSizeFor } from './geometry';
import { announceShot, overlayPageReady, resetOverlays, showOverlay, warmOverlays } from './overlayWindows';

/**
 * One screen ask session: from the moment Alt was held (or `screenAskStart`) until the user asks, cancels, or
 * leaves it alone for ten minutes. The screenshots of all displays are taken first, before any overlay is shown,
 * and kept in memory for this session only. Taking them needs more than half a second, so it already starts while
 * Alt is still being held (`captureEarly`); when Alt is let go too soon those pictures are dropped unused.
 */

/** A session nobody touches for this long ends by itself. */
export const SESSION_IDLE_MS = 10 * 60_000;
/** An overlay that got its shot but never says it drew it: the session is given up (the next Alt works again). */
export const SHOT_READY_TIMEOUT_MS = 8_000;
/** Screenshots taken while Alt was still being held are used up to this age, then dropped. */
export const EARLY_SHOT_MAX_AGE_MS = 1_500;

type Shot = { image: NativeImage; display: Display };

type Session = {
  id: string;
  shots: Map<string, Shot>;
  mode: ScreenAskMode;
  lastAgent: string;
  /** Displays whose overlay drew the screenshot. */
  ready: Set<string>;
  /** The display under the pointer when the session started: its overlay takes the keyboard. */
  pointerDisplay: string;
  idleTimer: NodeJS.Timeout | null;
  readyTimer: NodeJS.Timeout | null;
};

type EarlyShots = { layout: string; shots: Promise<Map<string, Shot>>; timer: NodeJS.Timeout };

let session: Session | null = null;
let starting = false;
/** The session being started was cancelled before its screenshots were there. */
let startCancelled = false;
let early: EarlyShots | null = null;

/** The id of the session under way, or ''. */
export const activeSessionId = (): string => session?.id ?? '';

/** Whether a session's screenshot exists for this display. */
export const hasShot = (displayId: string): boolean => Boolean(session?.shots.has(displayId));

/** Takes a screenshot of every display (physical pixels), keyed by display id. */
export async function captureDisplays(displays: Display[]): Promise<Map<string, Shot>> {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: thumbnailSizeFor(displays) });
  const displayIds = displays.map((display) => String(display.id));
  const { sourceOf, guessed } = matchSourcesToDisplays(
    sources.map((source) => source.display_id),
    displayIds
  );
  if (guessed) console.warn('[ScreenAsk] Some screenshots were matched to displays by order.');
  const shots = new Map<string, Shot>();
  displays.forEach((display, index) => {
    const source = sources[sourceOf[index]];
    if (!source || source.thumbnail.isEmpty()) {
      console.warn(`[ScreenAsk] No screenshot of display ${displayIds[index]}.`);
      return;
    }
    let image = source.thumbnail;
    // The capturer fits every screen into one box: a smaller display can come out larger than it is.
    const wanted = physicalSize(display);
    const size = image.getSize();
    if (size.width > wanted.width || size.height > wanted.height)
      image = image.resize({ width: wanted.width, height: wanted.height, quality: 'best' });
    shots.set(displayIds[index], { image, display });
  });
  return shots;
}

const layoutOf = (displays: Display[]): string =>
  JSON.stringify(displays.map(({ id, bounds, scaleFactor }) => [id, bounds, scaleFactor]));

function dropEarly(): void {
  if (early) clearTimeout(early.timer);
  early = null;
}

/** Alt alone is being held: the screenshots are taken now, so they are there when it was held long enough. */
export function captureEarly(): void {
  if (session || starting) return;
  dropEarly();
  const displays = screen.getAllDisplays();
  const shots = captureDisplays(displays);
  // A failure here is not the end: the session then takes its own screenshots.
  shots.catch(() => {});
  const timer = setTimeout(dropEarly, EARLY_SHOT_MAX_AGE_MS);
  timer.unref?.();
  early = { layout: layoutOf(displays), shots, timer };
}

/** The screenshots taken by `captureEarly`, when they are recent and the displays are still the same. */
async function takeEarly(displays: Display[]): Promise<Map<string, Shot> | null> {
  const taken = early;
  dropEarly();
  if (!taken || taken.layout !== layoutOf(displays)) return null;
  const shots = await taken.shots.catch((): null => null);
  return shots?.size ? shots : null;
}

function touch(current: Session): void {
  if (current.idleTimer) clearTimeout(current.idleTimer);
  current.idleTimer = setTimeout(() => {
    if (session === current) endSession();
  }, SESSION_IDLE_MS);
  current.idleTimer.unref?.();
}

/**
 * Starts a session: screenshots first, then the overlays are told. Returns the session id, or null when a session
 * is already under way (holding Alt again then does nothing) or nothing could be captured. `useEarly`: Alt was held,
 * so the screenshots taken during the hold are the ones to show.
 */
export async function startSession(
  remembered: () => Promise<{ mode: ScreenAskMode; lastAgent: string }>,
  useEarly = false
): Promise<string | null> {
  if (session || starting) return null;
  starting = true;
  startCancelled = false;
  try {
    const displays = screen.getAllDisplays();
    const pointer = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    // Before any overlay is shown (warm overlays are hidden, so they are not in the picture).
    const shots = (useEarly ? await takeEarly(displays) : null) ?? (await captureDisplays(displays));
    if (!shots.size) return null;
    const { mode, lastAgent } = await remembered();
    if (startCancelled) return null;
    const current: Session = {
      id: randomUUID(),
      shots,
      mode,
      lastAgent,
      ready: new Set(),
      pointerDisplay: String(pointer.id),
      idleTimer: null,
      readyTimer: null,
    };
    session = current;
    touch(current);
    current.readyTimer = setTimeout(() => {
      if (session !== current || current.ready.size) return;
      console.warn('[ScreenAsk] No overlay drew the screenshot; the session is given up.');
      endSession();
    }, SHOT_READY_TIMEOUT_MS);
    current.readyTimer.unref?.();
    warmOverlays(displays);
    announceShot(current.id, [...shots.keys()]);
    return current.id;
  } finally {
    starting = false;
  }
}

/** `screenAskShot`: the screenshot of one display for the session under way. */
export function sessionShot(displayId: string, sessionId: string): ScreenAskShot {
  const current = session;
  if (!current || current.id !== sessionId) throw new Error('The screen ask session has ended.');
  const shot = current.shots.get(displayId);
  if (!shot) throw new Error('No screenshot of this display.');
  touch(current);
  const size = shot.image.getSize();
  return {
    session: current.id,
    displayId,
    dataUrl: shot.image.toDataURL(),
    width: size.width,
    height: size.height,
    bounds: { ...shot.display.bounds },
    scaleFactor: shot.display.scaleFactor,
    mode: current.mode,
    lastAgent: current.lastAgent,
  };
}

/**
 * `screenAskReady`: an empty session means the page loaded and waits (it gets the shot event of a session under
 * way); a session id means the page drew that session's screenshot, so its window is shown.
 */
export function sessionReady(displayId: string, sessionId: string): void {
  if (!sessionId) {
    overlayPageReady(displayId, hasShot);
    return;
  }
  const current = session;
  if (!current || current.id !== sessionId || !current.shots.has(displayId)) return;
  touch(current);
  current.ready.add(displayId);
  // The display under the pointer takes the keyboard; when it has no shot, the first display that is shown does.
  const keyboard =
    displayId === current.pointerDisplay || (!current.shots.has(current.pointerDisplay) && current.ready.size === 1);
  showOverlay(displayId, current.id, keyboard);
}

/** Whether this id is the session under way. */
export const isCurrentSession = (sessionId: string): boolean => Boolean(session && session.id === sessionId);

/** Ends the session under way, or the one still being started. */
export function cancelSession(): void {
  if (starting) startCancelled = true;
  if (session) endSession();
}

/** Ends the session under way: overlays reset and hide (they stay warm a minute), the screenshots are dropped. */
export function endSession(): void {
  const current = session;
  session = null;
  dropEarly();
  if (current) {
    if (current.idleTimer) clearTimeout(current.idleTimer);
    if (current.readyTimer) clearTimeout(current.readyTimer);
    current.shots.clear();
  }
  resetOverlays();
}
