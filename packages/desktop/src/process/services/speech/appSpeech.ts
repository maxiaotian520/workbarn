/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

/**
 * Voice input for installed apps.
 *
 * Apps run in their own sandboxed views with no Workbarn preload or IPC. An app the user allowed to use the
 * microphone can still turn a recording into text with Workbarn's local speech engine (the model is already
 * loaded for the chat window): it posts the audio to `workbarn-speech://app/transcribe` from its own page.
 * The handler lives only in that app's session and answers only requests from the app's own origin.
 *
 * Routes (all POST):
 * - `transcribe`: body = the recorded audio, `Content-Type` = its MIME type → `{ text }`
 * - `hold` → `{ lease }`: lifts the Windows microphone mute while recording (as the chat window does)
 * - `keep?lease=…`: renews the lease every few seconds; `release?lease=…`: puts the mute back
 */
import type { LocalSpeechResult } from '@/common/platformTypes';

export const APP_SPEECH_SCHEME = 'workbarn-speech';

/** Same limit as the chat window's recordings. */
const MAX_BODY_BYTES = 25 * 1024 * 1024;

export type AppSpeechEngine = {
  transcribe(payload: Record<string, unknown>): Promise<LocalSpeechResult>;
  hold(): Promise<{ lease: string; unmuted: boolean }>;
  keep(lease: string): { ok: boolean };
  release(lease: string): Promise<{ restored: boolean }>;
};

const json = (body: unknown, status: number, origin: string): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
    },
  });

/**
 * The request handler for one app's session. `allowed(origin)` says whether the page asking belongs to the app.
 */
export function appSpeechHandler(
  engine: AppSpeechEngine,
  allowed: (origin: string) => boolean
): (request: Request) => Promise<Response> {
  return async (request) => {
    const origin = request.headers.get('origin') ?? '';
    if (!origin || !allowed(origin)) return new Response('Forbidden', { status: 403 });
    if (request.method === 'OPTIONS')
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '600',
          Vary: 'Origin',
        },
      });
    if (request.method !== 'POST') return json({ error: 'METHOD_NOT_ALLOWED' }, 405, origin);
    const url = new URL(request.url);
    const route = url.pathname.replace(/^\/+/, '');
    const lease = url.searchParams.get('lease') ?? '';
    try {
      switch (route) {
        case 'transcribe': {
          const audio = Buffer.from(await request.arrayBuffer());
          if (!audio.length) return json({ error: 'STT_EMPTY_AUDIO' }, 400, origin);
          if (audio.length > MAX_BODY_BYTES) return json({ error: 'STT_FILE_TOO_LARGE' }, 413, origin);
          const mimeType = request.headers.get('content-type') || 'audio/webm';
          const result = await engine.transcribe({ audio: audio.toString('base64'), mimeType });
          return json({ text: result.text }, 200, origin);
        }
        case 'hold': {
          const held = await engine.hold();
          return json({ lease: held.lease }, 200, origin);
        }
        case 'keep':
          return json(engine.keep(lease), 200, origin);
        case 'release':
          return json(await engine.release(lease), 200, origin);
        default:
          return json({ error: 'NOT_FOUND' }, 404, origin);
      }
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500, origin);
    }
  };
}
