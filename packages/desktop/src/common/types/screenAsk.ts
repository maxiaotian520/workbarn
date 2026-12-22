/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

/**
 * 截图问 AI (screen ask): hold Alt alone for a moment anywhere on the desktop, mark part of the frozen screen with a
 * rectangle or a freehand loop, ask an agent about it, and read the answer floating beside the spot.
 *
 * This file is the contract between the main process (`process/screenAsk/`: key watcher, capture, windows) and the
 * two pages that run in those windows (`renderer/pages/screenAsk/`: the selection overlay and the answer bubble).
 */

/** Route of the selection overlay; the main process loads `#/screen-ask/select?display=<displayId>` per display. */
export const SCREEN_ASK_SELECT_ROUTE = '/screen-ask/select';
/** Route of the answer bubble; loaded as `#/screen-ask/answer?ask=<askId>`. */
export const SCREEN_ASK_ANSWER_ROUTE = '/screen-ask/answer';

/**
 * Bridge event (sent to one overlay window only, as `{ name, data }` on `ADAPTER_BRIDGE_EVENT_KEY`) telling a warm
 * overlay page that a new screenshot is ready: it asks for it with `screenAskShot` and draws it. `data` is
 * `{ session: string }`, the capture session the shot belongs to.
 */
export const SCREEN_ASK_SHOT_EVENT = 'screen-ask:shot';
/** Bridge event to an overlay page: the session ended elsewhere (another display was used, or Escape); reset. */
export const SCREEN_ASK_RESET_EVENT = 'screen-ask:reset';

/** Agent value meaning "Auto picks the agent" (the same id as the chat's agent switcher uses for Auto). */
export const SCREEN_ASK_AUTO = '__workbarn_auto__';

export type ScreenAskMode = 'rect' | 'freehand';

/** A rectangle in screen coordinates (device-independent pixels, the same space as Electron's `screen` module). */
export type ScreenRect = { x: number; y: number; width: number; height: number };

/** `screenAskShot` → the screenshot of one display, taken before any overlay was shown. */
export type ScreenAskShot = {
  session: string;
  displayId: string;
  /** PNG data URL of the whole display in physical pixels. */
  dataUrl: string;
  /** Size of the image in pixels. */
  width: number;
  height: number;
  /** The display's bounds in screen coordinates (DIP); the overlay window covers exactly this. */
  bounds: ScreenRect;
  scaleFactor: number;
  /** The selection mode to start in (the one used last time). */
  mode: ScreenAskMode;
  /** The agent picked last time: an assistant id or `SCREEN_ASK_AUTO`; '' when none was picked yet. */
  lastAgent: string;
};

/** `screenAskSubmit` payload: what the user marked and asked. */
export type ScreenAskSubmit = {
  session: string;
  displayId: string;
  /** PNG data URL of the marked part only (cropped to the selection; outside a freehand loop painted white). */
  imagePng: string;
  /** The selection's bounding box in screen coordinates (DIP): the answer bubble is placed beside it. */
  rect: ScreenRect;
  mode: ScreenAskMode;
  question: string;
  /** Assistant id of the chosen agent, or `SCREEN_ASK_AUTO`. */
  agent: string;
};

/** `screenAskCopy` payload: the marked part goes to the clipboard as soon as it is marked; the session goes on. */
export type ScreenAskCopy = Pick<ScreenAskSubmit, 'session' | 'imagePng' | 'mode'>;

/** `screenAskSave` payload: the marked part is kept as a file in the user's Downloads folder; nothing is asked. */
export type ScreenAskSave = Pick<ScreenAskSubmit, 'session' | 'imagePng' | 'mode'>;

/** `screenAskTicket` → what the answer bubble needs to ask the question. */
export type ScreenAskTicket = {
  askId: string;
  question: string;
  agent: string;
  /** Absolute path of the saved PNG (under Workbarn's data folder), attached to the message as a local file. */
  imagePath: string;
  rect: ScreenRect;
  createdAt: number;
};

/** `screenAskAnswerWindow` payload: what the answer bubble asks of its own window. */
export type ScreenAskAnswerOp =
  /** The page measured its content: the window takes this size (clamped by the main process) and is placed again. */
  | { askId: string; op: 'resize'; width: number; height: number }
  /** The page is drawn: the window is shown (without taking the keyboard from the user's program). */
  | { askId: string; op: 'ready' }
  /** Closes the bubble (a click on it). The conversation stays. */
  | { askId: string; op: 'close' };

/** `screenAskSettings` → and `screenAskSettingsSet` payload. */
export type ScreenAskSettings = {
  /** Holding Alt alone starts a screen ask. Default true. */
  enabled: boolean;
  /** How long Alt must be held, in milliseconds (300–3000). Default 500. */
  holdMs: number;
};

export const SCREEN_ASK_DEFAULT_HOLD_MS = 500;
export const SCREEN_ASK_MIN_HOLD_MS = 300;
export const SCREEN_ASK_MAX_HOLD_MS = 3000;
