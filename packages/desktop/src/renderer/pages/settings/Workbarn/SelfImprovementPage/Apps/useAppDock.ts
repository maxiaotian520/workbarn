import { useCallback, useState } from 'react';
import { readAppDock, writeAppDock, type AppDockState } from './appChat';

const CLOSED: AppDockState = { open: false, conversation: null };

/** The 「项目对话」 dock of the shown app: open or hidden and the conversation it shows, remembered per app. */
export function useAppDock(appId: string | undefined): AppDockState & {
  toggle: () => void;
  close: () => void;
  show: (conversation: string | null) => void;
  /** Open any app's dock on one of its conversations (e.g. one opened from a notification). */
  reveal: (targetAppId: string, conversation: string) => void;
} {
  const [states, setStates] = useState<Record<string, AppDockState>>({});
  const dock = appId ? (states[appId] ?? readAppDock(appId)) : CLOSED;
  const update = useCallback(
    (change: (previous: AppDockState) => AppDockState): void => {
      if (!appId) return;
      setStates((previous) => {
        const next = change(previous[appId] ?? readAppDock(appId));
        writeAppDock(appId, next);
        return { ...previous, [appId]: next };
      });
    },
    [appId]
  );
  const reveal = useCallback((targetAppId: string, conversation: string): void => {
    const next: AppDockState = { open: true, conversation };
    writeAppDock(targetAppId, next);
    setStates((previous) => ({ ...previous, [targetAppId]: next }));
  }, []);
  return {
    ...dock,
    reveal,
    toggle: () => update((previous) => ({ ...previous, open: !previous.open })),
    close: () => update((previous) => ({ ...previous, open: false })),
    show: (conversation) => update((previous) => ({ ...previous, conversation })),
  };
}
