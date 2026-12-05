import useSWR, { useSWRConfig } from 'swr';
import type { InboxBackfillState, InboxInsightsState } from '@/common/platformTypes';
import { INBOX_SWR_KEY, REFRESH_MS } from '../useInbox';

export const INBOX_INSIGHTS_SWR_KEY = 'workbarn.inbox.insights';

const NO_BACKFILL: InboxBackfillState = { running: false, paused: false, from: null, total: 0, done: 0, error: null };

/** An answer without one of the parts counts as "nothing there", so the page never fails on a partial answer. */
export const toInsights = (value: unknown): InboxInsightsState => {
  const state = (value ?? {}) as Partial<InboxInsightsState>;
  return {
    reminders: Array.isArray(state.reminders) ? state.reminders : [],
    topics: Array.isArray(state.topics) ? state.topics : [],
    backfill: state.backfill ?? NO_BACKFILL,
  };
};

/**
 * Reply reminders, topics and the first scan's progress for the Messages page. Re-read as often as the message list,
 * and not while the window is hidden.
 */
export function useInboxInsights() {
  // Keyed (not bound) mutate: an answer may arrive after the page has unmounted.
  const { mutate } = useSWRConfig();
  const swr = useSWR(
    INBOX_INSIGHTS_SWR_KEY,
    async () =>
      window.workbarnAPI ? toInsights(await window.workbarnAPI.request('inboxInsights', {})) : undefined,
    { refreshInterval: REFRESH_MS, refreshWhenHidden: false }
  );

  /** "No reply needed": closes the reminder; the list shows the new state at once. */
  const dismiss = async (id: string): Promise<void> => {
    if (!window.workbarnAPI) return;
    const next = toInsights(await window.workbarnAPI.request('inboxReminderDismiss', { id }));
    await mutate(INBOX_INSIGHTS_SWR_KEY, next, { revalidate: false });
    // The "awaiting reply" tag of the row comes with the message list: read that again too.
    void Promise.resolve()
      .then(() => mutate(INBOX_SWR_KEY))
      .catch((): undefined => undefined);
  };

  /** Pauses or resumes the first scan of the last half year. */
  const backfill = async (op: 'pause' | 'resume'): Promise<void> => {
    if (!window.workbarnAPI) return;
    const next = (await window.workbarnAPI.request('inboxBackfill', { op })) as InboxBackfillState;
    await mutate(
      INBOX_INSIGHTS_SWR_KEY,
      (current: InboxInsightsState | undefined) => ({ ...toInsights(current), backfill: next }),
      { revalidate: false }
    );
  };

  return { data: swr.data, error: swr.error as unknown, isLoading: swr.isLoading, dismiss, backfill };
}
