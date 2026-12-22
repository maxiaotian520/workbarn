/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import {
  SCREEN_ASK_MAX_HOLD_MS,
  SCREEN_ASK_MIN_HOLD_MS,
  type ScreenAskAnswerOp,
  type ScreenAskCopy,
  type ScreenAskMode,
  type ScreenAskSave,
  type ScreenAskSettings,
  type ScreenAskSubmit,
  type ScreenRect,
} from '@/common/types/screenAsk';

/**
 * Checks of the screen ask requests' payloads (they come from pages, so nothing is trusted). Every parser returns
 * the typed value or throws.
 */

type Payload = Record<string, unknown>;

/** Largest marked image accepted (as a data URL): far above a full 8K screenshot as PNG. */
export const MAX_IMAGE_DATA_URL = 64 * 1024 * 1024;
/** Longest question accepted. */
export const MAX_QUESTION_LENGTH = 20_000;
const MAX_ID_LENGTH = 200;
const PNG_PREFIX = 'data:image/png;base64,';

function text(payload: Payload, key: string, options: { allowEmpty?: boolean; max?: number } = {}): string {
  const value = payload[key];
  if (typeof value !== 'string') throw new Error(`Invalid screen ask request: ${key} must be a string.`);
  if (!options.allowEmpty && !value) throw new Error(`Invalid screen ask request: ${key} is empty.`);
  if (value.length > (options.max ?? MAX_ID_LENGTH)) throw new Error(`Invalid screen ask request: ${key} is too long.`);
  return value;
}

function finite(value: unknown, key: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new Error(`Invalid screen ask request: ${key} must be a number.`);
  return value;
}

function rect(value: unknown): ScreenRect {
  if (!value || typeof value !== 'object') throw new Error('Invalid screen ask request: rect is missing.');
  const raw = value as Payload;
  const parsed = {
    x: finite(raw.x, 'rect.x'),
    y: finite(raw.y, 'rect.y'),
    width: finite(raw.width, 'rect.width'),
    height: finite(raw.height, 'rect.height'),
  };
  if (parsed.width <= 0 || parsed.height <= 0) throw new Error('Invalid screen ask request: rect is empty.');
  return parsed;
}

function mode(value: unknown): ScreenAskMode {
  if (value !== 'rect' && value !== 'freehand') throw new Error('Invalid screen ask request: unknown mode.');
  return value;
}

/** `screenAskShot` / `screenAskReady`: which display, and which session ('' allowed only where noted). */
export function parseDisplaySession(
  payload: Payload,
  allowEmptySession: boolean
): { displayId: string; session: string } {
  return {
    displayId: text(payload, 'displayId'),
    session: text(payload, 'session', { allowEmpty: allowEmptySession }),
  };
}

/** `screenAskCancel`. */
export function parseSession(payload: Payload): string {
  return text(payload, 'session');
}

function image(payload: Payload): string {
  const imagePng = text(payload, 'imagePng', { max: MAX_IMAGE_DATA_URL });
  if (!imagePng.startsWith(PNG_PREFIX) || imagePng.length === PNG_PREFIX.length)
    throw new Error('Invalid screen ask request: imagePng must be a PNG data URL.');
  return imagePng;
}

/** `screenAskCopy` and `screenAskSave`: the marked picture and how it was marked. */
export function parsePicture(payload: Payload): ScreenAskCopy & ScreenAskSave {
  return { session: text(payload, 'session'), imagePng: image(payload), mode: mode(payload.mode) };
}

/** `screenAskSubmit`. */
export function parseSubmit(payload: Payload): ScreenAskSubmit {
  const imagePng = image(payload);
  return {
    session: text(payload, 'session'),
    displayId: text(payload, 'displayId'),
    imagePng,
    rect: rect(payload.rect),
    mode: mode(payload.mode),
    question: text(payload, 'question', { allowEmpty: true, max: MAX_QUESTION_LENGTH }),
    agent: text(payload, 'agent'),
  };
}

/** The PNG bytes of a checked `imagePng` data URL. */
export function decodePng(dataUrl: string): Buffer {
  const bytes = Buffer.from(dataUrl.slice(PNG_PREFIX.length), 'base64');
  // Every PNG starts with the same 8 bytes.
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < signature.length || signature.some((byte, index) => bytes[index] !== byte))
    throw new Error('Invalid screen ask request: imagePng is not a PNG image.');
  return bytes;
}

/** `screenAskTicket`. */
export function parseAskId(payload: Payload): string {
  return text(payload, 'askId');
}

/** `screenAskAnswerWindow`. */
export function parseAnswerOp(payload: Payload): ScreenAskAnswerOp {
  const askId = text(payload, 'askId');
  switch (payload.op) {
    case 'ready':
      return { askId, op: 'ready' };
    case 'close':
      return { askId, op: 'close' };
    case 'resize':
      return { askId, op: 'resize', width: finite(payload.width, 'width'), height: finite(payload.height, 'height') };
    default:
      throw new Error('Invalid screen ask request: unknown answer window op.');
  }
}

/** A hold time within the allowed range, in whole milliseconds. */
export function clampHoldMs(value: number): number {
  return Math.round(Math.min(Math.max(value, SCREEN_ASK_MIN_HOLD_MS), SCREEN_ASK_MAX_HOLD_MS));
}

/** `screenAskSettingsSet`: only the fields given; the hold time is brought into its range. */
export function parseSettingsPatch(payload: Payload): Partial<ScreenAskSettings> {
  const patch: Partial<ScreenAskSettings> = {};
  if ('enabled' in payload && payload.enabled !== undefined) {
    if (typeof payload.enabled !== 'boolean') throw new Error('Invalid screen ask request: enabled must be a boolean.');
    patch.enabled = payload.enabled;
  }
  if ('holdMs' in payload && payload.holdMs !== undefined) patch.holdMs = clampHoldMs(finite(payload.holdMs, 'holdMs'));
  return patch;
}
