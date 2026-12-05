import { useCallback } from 'react';
import { markMessageRead, setBackfillPaused, stopConversation } from '../deskModulesApi';
import { useDeskOps, type OpState } from './useDeskOps';

export const stopOp = (conversationId: string): string => `stop:${conversationId}`;
export const readOp = (messageKey: string): string => `read:${messageKey}`;
export const BACKFILL_OP = 'backfill';

export type DeskActions = {
  /** State of each operation, by `stopOp(id)`, `readOp(key)` and `BACKFILL_OP`. */
  ops: Record<string, OpState>;
  /** Stops a running conversation (the reply, its sub-agents, and the automatic follow-up). */
  stopTask: (conversationId: string) => Promise<boolean>;
  /** Marks an unread message as read; it leaves the list at once. */
  markRead: (messageKey: string) => Promise<boolean>;
  /** Pauses or resumes the first scan of the mailboxes. */
  pauseBackfill: (paused: boolean) => Promise<boolean>;
};

/**
 * The operations on what the pushed state lists (running conversations, unread messages, the mailbox scan). The data
 * itself comes from `useDeskState`; `hideUnread` and `reload` are its functions.
 */
export function useDeskActions({
  hideUnread,
  reload,
}: {
  hideUnread: (messageKey: string) => void;
  reload: () => void;
}): DeskActions {
  const { ops, run } = useDeskOps();

  const stopTask = useCallback(
    (conversationId: string) => run(stopOp(conversationId), () => stopConversation(conversationId)),
    [run]
  );

  const markRead = useCallback(
    (messageKey: string) =>
      run(readOp(messageKey), async () => {
        await markMessageRead(messageKey);
        hideUnread(messageKey);
        // The unread count on the panel follows.
        reload();
      }),
    [run, hideUnread, reload]
  );

  const pauseBackfill = useCallback(
    (paused: boolean) =>
      run(BACKFILL_OP, async () => {
        await setBackfillPaused(paused);
        reload();
      }),
    [run, reload]
  );

  return { ops, stopTask, markRead, pauseBackfill };
}
