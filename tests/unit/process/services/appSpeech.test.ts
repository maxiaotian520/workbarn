/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it, vi } from 'vitest';
import { appSpeechHandler, type AppSpeechEngine } from '@process/services/speech/appSpeech';

const APP = 'http://127.0.0.1:8765';

const engine = (): AppSpeechEngine & { [K in keyof AppSpeechEngine]: ReturnType<typeof vi.fn> } => ({
  transcribe: vi.fn(async () => ({ text: '把底座加厚两毫米', model: 'qwen3-asr-0.6b' })),
  hold: vi.fn(async () => ({ lease: 'lease-1', unmuted: true })),
  keep: vi.fn(() => ({ ok: true })),
  release: vi.fn(async () => ({ restored: true })),
});

const post = (route: string, init: RequestInit & { origin?: string } = {}) =>
  new Request('workbarn-speech://app/' + route, {
    method: init.method ?? 'POST',
    headers: { origin: init.origin ?? APP, ...(init.headers as Record<string, string>) },
    body: init.body,
  });

describe('voice input for installed apps', () => {
  it('turns the app page’s recording into text with the local engine', async () => {
    const speech = engine();
    const handle = appSpeechHandler(speech, (origin) => origin === APP);
    const response = await handle(
      post('transcribe', { body: new Uint8Array([1, 2, 3]), headers: { 'content-type': 'audio/webm;codecs=opus' } })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(APP);
    expect(await response.json()).toEqual({ text: '把底座加厚两毫米' });
    expect(speech.transcribe).toHaveBeenCalledWith({
      audio: Buffer.from([1, 2, 3]).toString('base64'),
      mimeType: 'audio/webm;codecs=opus',
    });
  });

  it('refuses pages that are not the app (or apps without the microphone)', async () => {
    const speech = engine();
    const handle = appSpeechHandler(speech, (origin) => origin === APP);
    expect((await handle(post('transcribe', { origin: 'https://example.com', body: 'x' }))).status).toBe(403);
    expect((await handle(new Request('workbarn-speech://app/transcribe', { method: 'POST', body: 'x' }))).status).toBe(
      403
    );
    expect(speech.transcribe).not.toHaveBeenCalled();
  });

  it('answers the browser’s preflight for the app only', async () => {
    const handle = appSpeechHandler(engine(), (origin) => origin === APP);
    const response = await handle(post('transcribe', { method: 'OPTIONS' }));
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-headers')).toBe('Content-Type');
  });

  it('holds, renews and releases the microphone like the chat window', async () => {
    const speech = engine();
    const handle = appSpeechHandler(speech, () => true);
    expect(await (await handle(post('hold'))).json()).toEqual({ lease: 'lease-1' });
    expect(await (await handle(post('keep?lease=lease-1'))).json()).toEqual({ ok: true });
    expect(await (await handle(post('release?lease=lease-1'))).json()).toEqual({ restored: true });
    expect(speech.keep).toHaveBeenCalledWith('lease-1');
    expect(speech.release).toHaveBeenCalledWith('lease-1');
  });

  it('reports an empty recording and engine errors instead of failing silently', async () => {
    const speech = engine();
    speech.transcribe.mockRejectedValueOnce(new Error('STT_LOCAL_NOT_INSTALLED'));
    const handle = appSpeechHandler(speech, () => true);
    expect((await handle(post('transcribe'))).status).toBe(400);
    const failed = await handle(post('transcribe', { body: new Uint8Array([9]) }));
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: 'STT_LOCAL_NOT_INSTALLED' });
    expect((await handle(post('nothing'))).status).toBe(404);
  });
});
