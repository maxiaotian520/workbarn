import useSWR from 'swr';
import type { InboxState } from '@/common/platformTypes';

export const INBOX_SWR_KEY = 'workbarn.inbox';
/** The page and the sidebar badge re-read the stored list this often; the main process checks the mailboxes itself. */
export const REFRESH_MS = 30_000;

export const requestInbox = async (
  action: 'inboxStatus' | 'inboxRefresh' | 'inboxSeen'
): Promise<InboxState | undefined> =>
  window.workbarnAPI ? ((await window.workbarnAPI.request(action)) as InboxState) : undefined;

/** A check this recent is fresh enough that opening the Messages page does not start another one. */
export const FRESH_CHECK_MS = 2 * 60_000;

/** Whether every connected account was checked within FRESH_CHECK_MS (the main process checks in the background). */
export const checkedRecently = (state: InboxState, now = Date.now()): boolean =>
  state.accounts.length > 0 &&
  state.accounts.every((account) => account.checkedAt !== null && now - Date.parse(account.checkedAt) < FRESH_CHECK_MS);

/** Inbox state shared by the Messages page and the sidebar badge. */
export function useInbox() {
  return useSWR(INBOX_SWR_KEY, () => requestInbox('inboxStatus'), { refreshInterval: REFRESH_MS });
}
