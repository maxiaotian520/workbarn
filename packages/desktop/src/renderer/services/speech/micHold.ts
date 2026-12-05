/**
 * Keeps the microphone usable while Workbarn records, even when Windows has it muted for every program: the main
 * process lifts the mute for the recording and puts it back afterwards (see MicMuteGuard). Outside the desktop build
 * these calls do nothing.
 */

/** How often a running recording tells the main process it is still going (its lease expires after a minute). */
export const MIC_KEEP_INTERVAL_MS = 20_000;

export type MicHold = {
  /** Ends the hold; safe to call more than once. */
  release: () => void;
};

const NOOP_HOLD: MicHold = { release: () => undefined };

/**
 * Called right before the microphone is opened. Resolves once the mute is lifted (or immediately when nothing needs
 * to change); never rejects, so a failure only leaves the microphone as the user set it.
 */
export async function holdMicrophone(): Promise<MicHold> {
  const api = typeof window === 'undefined' ? undefined : window.workbarnAPI;
  if (!api?.request) return NOOP_HOLD;
  let lease = '';
  try {
    const result = (await api.request('speechMicHold')) as { lease?: unknown } | null;
    lease = typeof result?.lease === 'string' ? result.lease : '';
  } catch {
    return NOOP_HOLD;
  }
  if (!lease) return NOOP_HOLD;
  const timer = window.setInterval(() => {
    void api.request('speechMicKeep', { lease }).catch((): undefined => undefined);
  }, MIC_KEEP_INTERVAL_MS);
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      window.clearInterval(timer);
      void api.request('speechMicRelease', { lease }).catch((): undefined => undefined);
    },
  };
}
