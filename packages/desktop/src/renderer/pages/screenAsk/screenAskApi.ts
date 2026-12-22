import type { PlatformAction } from '@/common/platformTypes';
import { bridge } from '@/common/platform/bridge';
import {
  SCREEN_ASK_RESET_EVENT,
  SCREEN_ASK_SHOT_EVENT,
  type ScreenAskAnswerOp,
  type ScreenAskCopy,
  type ScreenAskSave,
  type ScreenAskSettings,
  type ScreenAskShot,
  type ScreenAskSubmit,
  type ScreenAskTicket,
} from '@/common/types/screenAsk';

/** Requests of the screen ask pages to the main process (see `common/types/screenAsk.ts`). */
const request = async <T>(action: PlatformAction, payload: Record<string, unknown> = {}): Promise<T> => {
  if (!window.workbarnAPI) throw new Error('Workbarn desktop API unavailable.');
  return (await window.workbarnAPI.request(action, payload)) as T;
};

/** The overlay page of `displayId` is ready: for `session` '' it is loaded and waiting, else the shot is drawn. */
export const screenAskReady = (displayId: string, session: string): Promise<null> =>
  request<null>('screenAskReady', { displayId, session });

/** The screenshot of `displayId` taken for `session`. */
export const screenAskShot = (displayId: string, session: string): Promise<ScreenAskShot> =>
  request<ScreenAskShot>('screenAskShot', { displayId, session });

/** Ends `session` without asking (Escape, 完成, or right-click with nothing marked). */
export const screenAskCancel = (session: string): Promise<null> => request<null>('screenAskCancel', { session });

/** Hands what the user marked and asked to the main process, which opens the answer bubble beside it. */
export const screenAskSubmit = (submit: ScreenAskSubmit): Promise<{ askId: string } | null> =>
  request<{ askId: string } | null>('screenAskSubmit', submit as unknown as Record<string, unknown>);

/** Puts the marked part on the clipboard; the session goes on. */
export const screenAskCopy = (copy: ScreenAskCopy): Promise<null> =>
  request<null>('screenAskCopy', copy as unknown as Record<string, unknown>);

/** Keeps the marked part as a PNG in the Downloads folder and ends the session; answers where it is. */
export const screenAskSave = (save: ScreenAskSave): Promise<{ path: string }> =>
  request<{ path: string }>('screenAskSave', save as unknown as Record<string, unknown>);

/** What the answer bubble of `askId` has to ask. */
export const screenAskTicket = (askId: string): Promise<ScreenAskTicket> =>
  request<ScreenAskTicket>('screenAskTicket', { askId });

/** A request of the answer bubble about its own window (resize, ready, close). */
export const screenAskAnswerWindow = (op: ScreenAskAnswerOp): Promise<null> =>
  request<null>('screenAskAnswerWindow', op as unknown as Record<string, unknown>);

/** The screen ask settings (on or off, how long Alt is held). */
export const readScreenAskSettings = (): Promise<ScreenAskSettings> => request<ScreenAskSettings>('screenAskSettings');

/** Changes the screen ask settings; answers the settings as stored. */
export const writeScreenAskSettings = (patch: Partial<ScreenAskSettings>): Promise<ScreenAskSettings> =>
  request<ScreenAskSettings>('screenAskSettingsSet', patch);

/** main → one overlay window: a new screenshot is ready for `session`. */
const shotReady = bridge.buildEmitter<{ session: string }>(SCREEN_ASK_SHOT_EVENT);
/** main → one overlay window: the session ended elsewhere; back to waiting. */
const sessionReset = bridge.buildEmitter<{ session?: string }>(SCREEN_ASK_RESET_EVENT);

/** Listens for new screenshots; returns the function that stops listening. */
export const onScreenAskShot = (listener: (data: { session: string }) => void): (() => void) => shotReady.on(listener);

/** Listens for resets; returns the function that stops listening. */
export const onScreenAskReset = (listener: () => void): (() => void) => sessionReset.on(() => listener());
