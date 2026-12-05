import type { LocalSpeechResult, LocalSpeechState } from '@/common/platformTypes';

/** Dispatched on window whenever the Workbarn local dictation settings change. */
export const LOCAL_SPEECH_CHANGED_EVENT = 'workbarn:local-speech-changed';

/** Local dictation state from the desktop main process; null outside the Workbarn desktop build. */
export async function getLocalSpeechStatus(): Promise<LocalSpeechState | null> {
  if (typeof window === 'undefined' || !window.workbarnAPI) return null;
  try {
    return (await window.workbarnAPI.request('speechStatus')) as LocalSpeechState;
  } catch {
    return null;
  }
}

/** True when Workbarn routes dictation to the offline engine instead of the cloud providers. */
export async function isLocalSpeechSelected(): Promise<boolean> {
  return (await getLocalSpeechStatus())?.engine === 'local';
}

/** Mic visibility: the local engine needs its runtime installed; cloud uses the backend `enabled` flag. */
export function isDictationAvailable(local: LocalSpeechState | null, cloudEnabled: boolean): boolean {
  return local?.engine === 'local' ? local.installed : cloudEnabled;
}

const toBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(new Error('STT_READ_FAILED'));
    reader.readAsDataURL(blob);
  });

/** Send a recorded clip to the offline Whisper worker over the IPC bridge. */
export async function transcribeLocally(blob: Blob): Promise<LocalSpeechResult> {
  if (!window.workbarnAPI) throw new Error('STT_LOCAL_NOT_INSTALLED');
  return (await window.workbarnAPI.request('speechTranscribe', {
    audio: await toBase64(blob),
    mimeType: blob.type || 'audio/webm',
  })) as LocalSpeechResult;
}

/** Ask the main process to load the model while the user is still speaking. */
export function warmUpLocalSpeech(): void {
  void window.workbarnAPI?.request('speechWarmup').catch((): undefined => undefined);
}

/** Update local dictation settings and notify mic buttons and settings panels. */
export async function updateLocalSpeech(
  action: 'speechSettings' | 'speechInstall',
  payload?: Record<string, unknown>
): Promise<LocalSpeechState> {
  const state = (await window.workbarnAPI!.request(action, payload)) as LocalSpeechState;
  window.dispatchEvent(new Event(LOCAL_SPEECH_CHANGED_EVENT));
  return state;
}
