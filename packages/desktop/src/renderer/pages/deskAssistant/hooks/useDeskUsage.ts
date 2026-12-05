import { useCallback, useEffect, useRef, useState } from 'react';
import { loadUsage, type DeskUsageAccount } from '../deskModulesApi';
import { useDeskResource } from './useDeskOps';

/** How often the status module picks up what the main process read in the background. */
export const USAGE_POLL_MS = 60_000;

export type DeskUsage = {
  /** Every login of Claude Code, Codex and Gemini with its limits; empty before the first read. */
  accounts: DeskUsageAccount[];
  /** There is nothing to show yet, or `refresh` is asking the CLIs. Picking up newer numbers does not count. */
  loading: boolean;
  error: string | null;
  /** Asks the CLIs again now (the 「刷新」 action); slower than showing what was read before. */
  refresh: () => Promise<void>;
};

/**
 * The usage part of the status module. The main process asks the CLIs every few minutes and answers at once with
 * what it has, so while `active` this picks that up every USAGE_POLL_MS; only `refresh` makes the CLIs be asked.
 */
export function useDeskUsage(active: boolean): DeskUsage {
  const force = useRef(false);
  const readAt = useRef(0);
  const [asking, setAsking] = useState(false);
  const load = useCallback(async (): Promise<DeskUsageAccount[]> => {
    const accounts = await loadUsage(force.current);
    readAt.current = Date.now();
    return accounts;
  }, []);
  // The resource itself is never "active": when to read is decided here.
  const { data, loading, error, reload } = useDeskResource(false, load);

  useEffect(() => {
    if (!active) return undefined;
    if (Date.now() - readAt.current >= USAGE_POLL_MS) void reload();
    const timer = setInterval(() => void reload(), USAGE_POLL_MS);
    return () => clearInterval(timer);
  }, [active, reload]);

  const refresh = useCallback(async (): Promise<void> => {
    force.current = true;
    setAsking(true);
    try {
      await reload();
    } finally {
      force.current = false;
      setAsking(false);
    }
  }, [reload]);

  return { accounts: data ?? [], loading: asking || (loading && !data), error, refresh };
}
