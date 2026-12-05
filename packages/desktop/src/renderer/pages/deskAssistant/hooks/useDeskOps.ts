import { useCallback, useEffect, useRef, useState } from 'react';
import { parseError } from '@/common/utils';

/** How one operation started from the desk assistant is getting on. */
export type OpState = { phase: 'running' } | { phase: 'done'; at: number } | { phase: 'failed'; reason: string };

export type DeskOps = {
  /** Operation key → its state; absent before it was ever started. */
  ops: Record<string, OpState>;
  /** Some operation is under way. */
  busy: boolean;
  /**
   * Runs `work` as the operation `key` and records running → done / failed (with the reason). Resolves to whether
   * it succeeded. A key that is already running is not started a second time (resolves to false).
   */
  run: (key: string, work: () => Promise<unknown>) => Promise<boolean>;
};

/** Why something failed, in words for a status line. */
export const failureReason = (error: unknown): string =>
  parseError(error) || (error instanceof Error ? error.message : String(error));

/** Keeps the state of the operations of one module (start, stop, switch on, mark read...). */
export function useDeskOps(): DeskOps {
  const [ops, setOps] = useState<Record<string, OpState>>({});
  const running = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(async (key: string, work: () => Promise<unknown>): Promise<boolean> => {
    if (running.current.has(key)) return false;
    running.current.add(key);
    const set = (state: OpState): void => {
      if (mounted.current) setOps((current) => ({ ...current, [key]: state }));
    };
    set({ phase: 'running' });
    try {
      await work();
      set({ phase: 'done', at: Date.now() });
      return true;
    } catch (error) {
      set({ phase: 'failed', reason: failureReason(error) });
      return false;
    } finally {
      running.current.delete(key);
    }
  }, []);

  return { ops, busy: Object.values(ops).some((state) => state.phase === 'running'), run };
}

export type DeskResource<T> = {
  /** What was read last; `undefined` before the first read finished. */
  data: T | undefined;
  /** A read is under way. */
  loading: boolean;
  /** Why the last read failed; null when it succeeded. What was read before stays in `data`. */
  error: string | null;
  /** Reads again now. */
  reload: () => Promise<void>;
  /** Changes what is shown without reading (after an operation whose result is known). */
  setData: (update: (current: T | undefined) => T | undefined) => void;
};

/**
 * Reads the data of one module, but only while that module is on screen (`active`): once when it comes on screen,
 * then every `refreshMs` (0 = never again by itself). Nothing is read while the ball is collapsed or another module
 * is shown. A read that finishes after a newer one started is ignored.
 */
export function useDeskResource<T>(active: boolean, load: () => Promise<T>, refreshMs = 0): DeskResource<T> {
  const [data, setDataState] = useState<T | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const mounted = useRef(true);
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reload = useCallback(async (): Promise<void> => {
    const turn = ++latest.current;
    setLoading(true);
    try {
      const next = await loader.current();
      if (!mounted.current || turn !== latest.current) return;
      setDataState(next);
      setError(null);
    } catch (failure) {
      if (!mounted.current || turn !== latest.current) return;
      setError(failureReason(failure));
    } finally {
      if (mounted.current && turn === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    void reload();
    if (!refreshMs) return undefined;
    const timer = setInterval(() => void reload(), refreshMs);
    return () => clearInterval(timer);
  }, [active, refreshMs, reload]);

  const setData = useCallback((update: (current: T | undefined) => T | undefined) => {
    setDataState(update);
  }, []);

  return { data, loading, error, reload, setData };
}
