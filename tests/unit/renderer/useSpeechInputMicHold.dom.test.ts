/**
 * The microphone is held (Windows mute lifted for Workbarn) from right before it opens until the recording ends,
 * whichever way it ends.
 */

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ transcribeAudioBlob: vi.fn(), events: [] as string[] }));

vi.mock('@/renderer/services/SpeechToTextService', () => ({ transcribeAudioBlob: mocks.transcribeAudioBlob }));
vi.mock('@/renderer/services/clientBusinessSettings', () => ({
  getClientBusinessSetting: vi.fn(async () => undefined),
  setClientBusinessSetting: vi.fn(() => Promise.resolve()),
  removeClientBusinessSetting: vi.fn(() => Promise.resolve()),
}));

import { useSpeechInput } from '@/renderer/hooks/system/useSpeechInput';
import { holdMicrophone, MIC_KEEP_INTERVAL_MS } from '@/renderer/services/speech/micHold';

class FakeMediaRecorder {
  static isTypeSupported = () => true;
  static last: FakeMediaRecorder | null = null;
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onerror: (() => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() {
    FakeMediaRecorder.last = this;
  }
  start() {
    this.state = 'recording';
    mocks.events.push('record');
  }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['voice'], { type: 'audio/webm' }) });
    this.onstop?.();
  }
}

const getUserMedia = vi.fn();
const request = vi.fn(async (action: string, _payload?: Record<string, unknown>) => {
  mocks.events.push(action);
  if (action === 'speechStatus') return { engine: 'local', installed: true };
  if (action === 'speechMicHold') return { lease: 'lease-1', unmuted: true };
  return { ok: true };
});

beforeEach(() => {
  mocks.events.length = 0;
  request.mockClear();
  getUserMedia.mockReset().mockImplementation(async () => {
    mocks.events.push('open microphone');
    return { getTracks: () => [{ stop: () => mocks.events.push('close microphone') }] };
  });
  mocks.transcribeAudioBlob.mockReset().mockResolvedValue({ text: '你好', provider: 'local', model: 'm' });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  (window as unknown as { workbarnAPI: unknown }).workbarnAPI = { request, onBrowserEvent: () => () => {} };
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (window as unknown as { workbarnAPI?: unknown }).workbarnAPI;
});

const speechCalls = () => mocks.events.filter((event) => /Mic|microphone|record/.test(event));

describe('useSpeechInput microphone hold', () => {
  it('lifts the mute before the microphone opens and puts it back when the recording stops', async () => {
    const onTranscript = vi.fn();
    const { result } = renderHook(() => useSpeechInput({ onTranscript }));
    await act(async () => {
      await result.current.startRecording();
    });
    expect(speechCalls()).toEqual(['speechMicHold', 'open microphone', 'record']);
    act(() => result.current.stopRecording());
    await waitFor(() => expect(onTranscript).toHaveBeenCalledWith('你好'));
    expect(speechCalls()).toEqual([
      'speechMicHold',
      'open microphone',
      'record',
      'close microphone',
      'speechMicRelease',
    ]);
    expect(request).toHaveBeenCalledWith('speechMicRelease', { lease: 'lease-1' });
  });

  it('puts the mute back when the microphone cannot be opened', async () => {
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    const { result } = renderHook(() => useSpeechInput({ onTranscript: vi.fn() }));
    await act(async () => {
      await result.current.startRecording();
    });
    expect(result.current.status).toBe('error');
    expect(speechCalls()).toEqual(['speechMicHold', 'speechMicRelease']);
  });

  it('puts the mute back when the input box goes away mid-recording', async () => {
    const { result, unmount } = renderHook(() => useSpeechInput({ onTranscript: vi.fn() }));
    await act(async () => {
      await result.current.startRecording();
    });
    unmount();
    expect(speechCalls()).toContain('speechMicRelease');
    expect(speechCalls().filter((call) => call === 'speechMicRelease')).toHaveLength(1);
  });
});

describe('holdMicrophone', () => {
  it('renews the lease while recording and stops renewing once released', async () => {
    vi.useFakeTimers();
    const hold = await holdMicrophone();
    await vi.advanceTimersByTimeAsync(MIC_KEEP_INTERVAL_MS * 2 + 10);
    expect(request.mock.calls.filter(([action]) => action === 'speechMicKeep')).toHaveLength(2);
    hold.release();
    hold.release();
    await vi.advanceTimersByTimeAsync(MIC_KEEP_INTERVAL_MS * 3);
    expect(request.mock.calls.filter(([action]) => action === 'speechMicKeep')).toHaveLength(2);
    expect(request.mock.calls.filter(([action]) => action === 'speechMicRelease')).toHaveLength(1);
  });

  it('does nothing outside the desktop app and never blocks a recording on failure', async () => {
    delete (window as unknown as { workbarnAPI?: unknown }).workbarnAPI;
    const none = await holdMicrophone();
    expect(() => none.release()).not.toThrow();
    (window as unknown as { workbarnAPI: unknown }).workbarnAPI = {
      request: vi.fn(async () => {
        throw new Error('main process busy');
      }),
    };
    const failed = await holdMicrophone();
    expect(() => failed.release()).not.toThrow();
  });
});
