import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { InboxReminder } from '@/common/platformTypes';
import { dismissInboxReminder, sendFailure, sendToConversation } from '../deskApi';
import { NoMailAgentError, sendMailInstruction, watchMailInstruction, type MailProgress } from '../mailCommand';

/** How an instruction typed under an item is getting on (shown as one line under it). */
export type CommandStatus =
  | { phase: 'sending' }
  /** Delivered to a conversation; what happens next shows in the conversation's own state. */
  | { phase: 'sent'; at: number }
  | { phase: 'busy' }
  | { phase: 'noAgent' }
  | { phase: 'failed'; reason: string }
  | MailProgress;

export const taskItemId = (conversationId: string): string => `task:${conversationId}`;
export const reminderItemId = (key: string): string => `mail:${key}`;

export type DeskCommands = {
  /** Item id (see `taskItemId`, `reminderItemId`) → the status of its last instruction. */
  statuses: Record<string, CommandStatus>;
  /** An instruction is on its way: the panel stays open meanwhile. */
  sending: boolean;
  /** The text becomes the user's next message in the conversation. Resolves to whether it was delivered. */
  sendToTask: (conversationId: string, text: string) => Promise<boolean>;
  /** The text becomes an instruction for the assistant of that message. Resolves to whether it was delivered. */
  sendToReminder: (reminder: InboxReminder, text: string) => Promise<boolean>;
  /**
   * 「不用回」: the message needs no reply, so it is not reminded of again. Resolves to whether that was recorded;
   * when it was not, the reason is the item's status.
   */
  dismissReminder: (reminder: InboxReminder) => Promise<boolean>;
};

/** Sends the instructions typed in the desk assistant and keeps one status per item. */
export function useDeskCommands(): DeskCommands {
  const { t, i18n } = useTranslation();
  const [statuses, setStatuses] = useState<Record<string, CommandStatus>>({});
  const [pending, setPending] = useState(0);
  /** Item id → the function that stops following its mail conversation. */
  const watches = useRef(new Map<string, () => void>());

  const setStatus = useCallback((id: string, status: CommandStatus) => {
    setStatuses((current) => ({ ...current, [id]: status }));
  }, []);

  useEffect(
    () => () => {
      for (const stop of watches.current.values()) stop();
      watches.current.clear();
    },
    []
  );

  const run = useCallback(
    async (id: string, work: () => Promise<void>): Promise<boolean> => {
      setStatus(id, { phase: 'sending' });
      setPending((count) => count + 1);
      try {
        await work();
        return true;
      } catch (error) {
        if (error instanceof NoMailAgentError) setStatus(id, { phase: 'noAgent' });
        else {
          const failure = sendFailure(error);
          setStatus(id, failure.busy ? { phase: 'busy' } : { phase: 'failed', reason: failure.reason });
        }
        return false;
      } finally {
        setPending((count) => count - 1);
      }
    },
    [setStatus]
  );

  const sendToTask = useCallback(
    (conversationId: string, text: string) => {
      const id = taskItemId(conversationId);
      return run(id, async () => {
        await sendToConversation(conversationId, text);
        setStatus(id, { phase: 'sent', at: Date.now() });
      });
    },
    [run, setStatus]
  );

  const sendToReminder = useCallback(
    (reminder: InboxReminder, text: string) => {
      const id = reminderItemId(reminder.key);
      return run(id, async () => {
        watches.current.get(id)?.();
        watches.current.delete(id);
        const conversationId = await sendMailInstruction(reminder, text, {
          chatLabel: t('update.inbox.chatName'),
          locale: i18n.language,
        });
        watches.current.set(
          id,
          watchMailInstruction(reminder.key, conversationId, (progress) => setStatus(id, progress))
        );
      });
    },
    [run, setStatus, t, i18n.language]
  );

  const dismissReminder = useCallback(
    async (reminder: InboxReminder): Promise<boolean> => {
      const id = reminderItemId(reminder.key);
      try {
        await dismissInboxReminder(reminder.id);
      } catch (error) {
        setStatus(id, { phase: 'failed', reason: sendFailure(error).reason });
        return false;
      }
      // Nothing more is expected of this message: its assistant conversation is not followed any longer.
      watches.current.get(id)?.();
      watches.current.delete(id);
      return true;
    },
    [setStatus]
  );

  return { statuses, sending: pending > 0, sendToTask, sendToReminder, dismissReminder };
}
