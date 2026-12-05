import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalSpeechState } from '@/common/platformTypes';

const mocks = vi.hoisted(() => ({ cloud: { enabled: false } as { enabled: boolean } | undefined }));
vi.mock('@/renderer/services/clientBusinessSettings', () => ({
  getClientBusinessSetting: vi.fn(() => Promise.resolve(mocks.cloud)),
  setClientBusinessSetting: vi.fn(() => Promise.resolve()),
  removeClientBusinessSetting: vi.fn(() => Promise.resolve()),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }) }));

import SpeechInputButton from '@/renderer/components/chat/SpeechInputButton';
import LocalSpeechSection from '@/renderer/components/settings/SettingsModal/contents/SystemModalContent/VoiceInputSection/LocalSpeechSection';
import { transcribeAudioBlob } from '@/renderer/services/SpeechToTextService';
import { isDictationAvailable } from '@/renderer/services/speech/localSpeech';

const state = (change: Partial<LocalSpeechState> = {}): LocalSpeechState => ({
  engine: 'local',
  model: 'large-v3-turbo',
  language: 'zh',
  installed: true,
  installing: false,
  progress: '',
  error: null,
  device: 'cuda',
  vocabulary: 'Claude Code',
  ...change,
});
const desktop = (initial: LocalSpeechState): ReturnType<typeof vi.fn> => {
  let current = initial;
  const request = vi.fn(async (action: string, payload?: Record<string, unknown>) => {
    if (action === 'speechStatus') return current;
    if (action === 'speechSettings') return (current = { ...current, ...payload });
    if (action === 'speechInstall') return (current = { ...current, installing: true, progress: 'packages' });
    if (action === 'speechTranscribe') return { text: '你好', language: 'zh', model: current.model, device: 'cuda' };
    if (action === 'speechWarmup') return { ok: true };
    throw new Error('unexpected ' + action);
  });
  window.workbarnAPI = { request };
  return request;
};

beforeEach(() => {
  // Arco's responsive Form/Grid reads matchMedia, which jsdom lacks.
  window.matchMedia = vi.fn(() => ({
    matches: false,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  delete window.workbarnAPI;
  mocks.cloud = { enabled: false };
});

describe('dictation availability', () => {
  it('needs the local runtime for the local engine and the cloud flag otherwise', () => {
    expect(isDictationAvailable(state(), false)).toBe(true);
    expect(isDictationAvailable(state({ installed: false }), true)).toBe(false);
    expect(isDictationAvailable(state({ engine: 'cloud' }), true)).toBe(true);
    expect(isDictationAvailable(null, false)).toBe(false);
  });
  it('shows the mic for an installed local engine without any cloud key', async () => {
    desktop(state());
    render(<SpeechInputButton onTranscript={vi.fn()} />);
    expect(await screen.findByRole('button')).toBeTruthy();
  });
  it('shows only the setup entry while the local runtime is not installed', async () => {
    const request = desktop(state({ installed: false }));
    const { container } = render(<SpeechInputButton onTranscript={vi.fn()} />);
    await waitFor(() => expect(request).toHaveBeenCalledWith('speechStatus'));
    expect(await screen.findByTestId('speech-input-setup')).toBeInTheDocument();
    expect(container.querySelectorAll('.speech-input-button')).toHaveLength(1);
  });
});

describe('local transcription routing', () => {
  it('sends recorded audio to the desktop engine instead of the cloud endpoint', async () => {
    const request = desktop(state());
    const open = vi.spyOn(XMLHttpRequest.prototype, 'open');
    const result = await transcribeAudioBlob(new Blob(['abc'], { type: 'audio/webm' }));
    expect(result).toMatchObject({ text: '你好', provider: 'local' });
    expect(request).toHaveBeenCalledWith('speechTranscribe', { audio: btoa('abc'), mimeType: 'audio/webm' });
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });
});

describe('LocalSpeechSection', () => {
  it('saves the vocabulary when the box loses focus', async () => {
    const request = desktop(state());
    render(
      <LocalSpeechSection>
        <div />
      </LocalSpeechSection>
    );
    const box = (await screen.findByTestId('local-speech-vocabulary')) as HTMLTextAreaElement;
    expect(box.value).toBe('Claude Code');
    fireEvent.change(box, { target: { value: 'Claude Code\nKubernetes' } });
    expect(request).not.toHaveBeenCalledWith('speechSettings', expect.anything());
    fireEvent.blur(box);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('speechSettings', { vocabulary: 'Claude Code\nKubernetes' })
    );
  });
  it('shows local status and hides the cloud settings while the local engine is selected', async () => {
    desktop(state());
    render(
      <LocalSpeechSection>
        <div data-testid='cloud-settings' />
      </LocalSpeechSection>
    );
    expect(await screen.findByTestId('local-speech-section')).toBeTruthy();
    expect(screen.getByText('settings.localSpeech.installed')).toBeTruthy();
    expect(screen.getByText('settings.localSpeech.deviceGpu')).toBeTruthy();
    expect(screen.queryByTestId('cloud-settings')).toBeNull();
  });
  it('switches to the cloud engine and starts installation on request', async () => {
    const request = desktop(state({ installed: false, device: null }));
    render(
      <LocalSpeechSection>
        <div data-testid='cloud-settings' />
      </LocalSpeechSection>
    );
    fireEvent.click(await screen.findByText('settings.localSpeech.install'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('speechInstall', undefined));
    expect(await screen.findByText(/settings\.localSpeech\.installing/)).toBeTruthy();
    fireEvent.click(screen.getByText('settings.localSpeech.engineCloud'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('speechSettings', { engine: 'cloud' }));
    expect(await screen.findByTestId('cloud-settings')).toBeTruthy();
  });
  it('renders only the cloud settings outside the Workbarn desktop build', async () => {
    render(
      <LocalSpeechSection>
        <div data-testid='cloud-settings' />
      </LocalSpeechSection>
    );
    expect(await screen.findByTestId('cloud-settings')).toBeTruthy();
    expect(screen.queryByTestId('local-speech-section')).toBeNull();
  });
});
