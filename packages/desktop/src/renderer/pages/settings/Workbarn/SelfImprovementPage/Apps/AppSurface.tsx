import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Spin } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { InstalledApp } from '@/common/platformTypes';
import { useIsActiveTab } from '@renderer/components/layout/Navigation/AppTabsContext';
import styles from './Apps.module.css';

/** A dialog of Workbarn itself that covers the window and is showing. */
const dialogShowing = (): boolean =>
  Array.from(document.querySelectorAll<HTMLElement>('.arco-modal-wrapper')).some(
    (node) => node.style.display !== 'none' && node.isConnected
  );

/**
 * Whether a window dialog is open (e.g. 「添加成员」 from the app's 「项目对话」, a confirmation). The app is a native
 * view drawn over the window, so a dialog would open underneath it: the view is parked while one shows.
 */
export function useWindowDialogOpen(): boolean {
  const [open, setOpen] = useState(dialogShowing);
  useEffect(() => {
    let frame = 0;
    const check = (): void => {
      frame = 0;
      setOpen(dialogShowing());
    };
    // Dialogs are added to the page and shown or hidden through their style; one look per frame is enough.
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(check);
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
    check();
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);
  return open;
}

export default function AppSurface({
  app,
  layoutKey,
}: {
  app: InstalledApp;
  /** Changes when something beside the app takes or gives back space (the chat dock opening, closing or resizing). */
  layoutKey?: string | number;
}): React.ReactElement {
  const { t } = useTranslation();
  const container = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  /** The service is being started and Workbarn waits for it to answer. */
  const [starting, setStarting] = useState(false);
  // The app is a native view drawn over the window, so it must follow its tab: a background tab
  // parks it (kept running) and the foreground tab puts the same view back.
  // A window dialog parks it the same way, and closing the dialog puts it back.
  const inFront = useIsActiveTab();
  const covered = useWindowDialogOpen();
  const tabActive = inFront && !covered;
  const bounds = useCallback((): Record<string, unknown> => {
    const rect = container.current?.getBoundingClientRect();
    return { id: app.id, x: rect?.x, y: rect?.y, width: rect?.width, height: rect?.height };
  }, [app.id]);
  // The native view never overlaps the dock: follow its space at once (the ResizeObserver reports it a frame later).
  const lastLayout = useRef(layoutKey);
  useEffect(() => {
    if (lastLayout.current === layoutKey) return;
    lastLayout.current = layoutKey;
    if (tabActive) void window.workbarnAPI?.request('appBounds', bounds()).catch(() => {});
  }, [layoutKey, tabActive, bounds]);
  const hasLauncher = Boolean(app.launch);
  useEffect(() => {
    if (!tabActive) return undefined;
    let stopped = false;
    setError('');
    setLoading(true);
    setStarting(false);
    const update = (): void => {
      if (!stopped) void window.workbarnAPI?.request('appBounds', bounds()).catch(() => {});
    };
    const observer = new ResizeObserver(update);
    if (container.current) observer.observe(container.current);
    window.addEventListener('resize', update);
    const open = async (): Promise<void> => {
      // An offline app with a saved launcher is started first (main waits until it answers), then shown.
      if (hasLauncher) {
        const health = (await window.workbarnAPI?.request('appHealth', { id: app.id })) as
          | { online: boolean }
          | undefined;
        if (stopped) return;
        if (health?.online === false) {
          setStarting(true);
          await window.workbarnAPI?.request('appStart', { id: app.id });
          if (stopped) return;
          setStarting(false);
        }
      }
      await window.workbarnAPI?.request('appShow', bounds());
    };
    open()
      .then(() => {
        if (!stopped) setLoading(false);
      })
      .catch((cause: Error) => {
        if (!stopped) {
          setError(cause.message);
          setStarting(false);
          setLoading(false);
        }
      });
    return () => {
      stopped = true;
      observer.disconnect();
      window.removeEventListener('resize', update);
      void window.workbarnAPI?.request('appHide', { id: app.id, keepAlive: true });
    };
  }, [app.id, attempt, tabActive, bounds, hasLauncher]);
  // Leaving the app (closed tab, other page) or retrying really closes it.
  useEffect(
    () => () => {
      void window.workbarnAPI?.request('appHide', { id: app.id });
    },
    [app.id, attempt]
  );
  return (
    <div ref={container} className={styles.surface} data-testid='app-native-surface'>
      {loading && (
        <Spin
          className='m-24px'
          tip={starting ? t('update.apps.starting') : undefined}
          data-testid={starting ? 'app-service-starting' : undefined}
        />
      )}
      {error && (
        <div className='p-24px flex flex-col items-start gap-12px'>
          <Alert type='warning' content={t(hasLauncher ? 'update.apps.startFailedHint' : 'update.apps.offlineHint')} />
          <Alert type='error' content={<span className='whitespace-pre-wrap'>{error}</span>} />
          {/* One way forward: retrying starts the service first when it is offline and has a launcher. */}
          <Button type='primary' onClick={() => setAttempt((value) => value + 1)} data-testid='app-service-retry'>
            {t(hasLauncher ? 'update.apps.startAndConnect' : 'update.apps.retry')}
          </Button>
        </div>
      )}
    </div>
  );
}
