import { useCallback, useEffect, useRef } from 'react';
import { isAppOnline, listApps, startApp, toDeskApp, type DeskApp } from '../deskModulesApi';
import { useDeskOps, useDeskResource, type OpState } from './useDeskOps';

/** Whether each service answers is checked again this often while the applications are on screen. */
export const APPS_REFRESH_MS = 30_000;

export const appStartOp = (appId: string): string => `app:${appId}:start`;

export type DeskApps = {
  /**
   * The applications of the library, listed as soon as the library was read. `online` of each one is `null`
   * ("checking") until its own check came back; one slow or stopped service does not hold up the others.
   */
  apps: DeskApp[];
  /** The library itself is being read (not the checks of the services). */
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  /** State of each start, by `appStartOp(id)`. */
  ops: Record<string, OpState>;
  /** Starts the application's service and waits until it answers (applications with a start program). */
  start: (appId: string) => Promise<boolean>;
};

/**
 * The applications module: what is in the application library, whether each service is running, and starting one.
 * Reads only while `active`. Opening an application is a jump of the main window (`DeskOpenTarget` `app`).
 * Stopping a service is not offered: Workbarn has no way to stop one.
 */
export function useDeskApps(active: boolean): DeskApps {
  /** What each service answered last, so a refresh shows that instead of "checking" again. */
  const known = useRef(new Map<string, boolean>());
  /** Counts the reads of the library: checks started for an older read are ignored. */
  const round = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const setRef = useRef<(update: (current: DeskApp[] | undefined) => DeskApp[] | undefined) => void>(() => {});

  const load = useCallback(async (): Promise<DeskApp[]> => {
    const installed = await listApps();
    const turn = ++round.current;
    // Each service is asked on its own; its row is brought up to date when its answer is there.
    for (const app of installed)
      void isAppOnline(app.id).then((online) => {
        known.current.set(app.id, online);
        if (!mounted.current || turn !== round.current) return;
        setRef.current((apps) => apps?.map((row) => (row.id === app.id ? { ...row, online } : row)));
      });
    return installed.map((app) => toDeskApp(app, known.current.get(app.id) ?? null));
  }, []);

  const { data, loading, error, reload, setData } = useDeskResource(active, load, APPS_REFRESH_MS);
  setRef.current = setData;
  const { ops, run } = useDeskOps();

  const start = useCallback(
    (appId: string) =>
      run(appStartOp(appId), async () => {
        await startApp(appId);
        known.current.set(appId, true);
        setData((apps) => apps?.map((app) => (app.id === appId ? { ...app, online: true } : app)));
      }),
    [run, setData]
  );

  // An answer that came in before the list itself was stored is not lost: what is known always wins.
  const apps = (data ?? []).map((app) => {
    const online = known.current.get(app.id);
    return online === undefined || online === app.online ? app : { ...app, online };
  });

  return { apps, loading, error, reload, ops, start };
}
