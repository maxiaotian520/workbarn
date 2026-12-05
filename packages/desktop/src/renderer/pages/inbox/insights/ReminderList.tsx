import React, { useEffect, useState } from 'react';
import { Button, Empty, Message } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { InboxProvider, InboxReminder } from '@/common/platformTypes';
import { pressable, waitedFor } from './helpers';
import type { Waited } from './helpers';
import styles from './Insights.module.css';

const WAITED_KEY = {
  now: 'update.inbox.waitedNow',
  minutes: 'update.inbox.waitedMinutes',
  hours: 'update.inbox.waitedHours',
  days: 'update.inbox.waitedDays',
} as const satisfies Record<Waited['unit'], string>;

/** The "waiting for …" texts move on while the list stays open. */
const TICK_MS = 60_000;

/**
 * Messages whose sender is waiting for the user's reply, longest wait first (the order the main process gives).
 * A row opens its message; "No reply needed" closes the reminder.
 */
export default function ReminderList({
  reminders,
  renderMark,
  senderName,
  onOpen,
  onDismiss,
}: {
  reminders: InboxReminder[];
  /** The provider mark used on the message list. */
  renderMark: (provider: InboxProvider) => React.ReactNode;
  /** The display name in a "Name <address>" sender. */
  senderName: (from: string) => string;
  onOpen: (reminder: InboxReminder) => void;
  onDismiss: (id: string) => Promise<void>;
}): React.ReactElement {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  const [dismissing, setDismissing] = useState<string | null>(null);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);

  const dismiss = async (id: string): Promise<void> => {
    setDismissing(id);
    try {
      await onDismiss(id);
    } catch (error) {
      Message.error(t('update.inbox.actionFailed', { reason: error instanceof Error ? error.message : String(error) }));
    } finally {
      setDismissing(null);
    }
  };

  if (reminders.length === 0)
    return <Empty description={t('update.inbox.awaitingEmpty')} data-testid='inbox-reminders-empty' />;
  return (
    <div className={styles.rows}>
      {reminders.map((reminder) => {
        const waited = waitedFor(reminder.since, now);
        return (
          <div
            key={reminder.id}
            className={styles.row}
            data-testid='inbox-reminder'
            {...pressable(() => onOpen(reminder))}
          >
            {renderMark(reminder.provider)}
            <div className={styles.rowMain}>
              <div className={styles.rowTop}>
                <span className={styles.rowTitle}>{senderName(reminder.from) || t('update.inbox.unknownSender')}</span>
                <span className={styles.waited} data-testid='inbox-reminder-waited'>
                  {t(WAITED_KEY[waited.unit], { n: waited.n })}
                </span>
              </div>
              <div className={styles.rowLine}>{reminder.subject || t('update.inbox.noSubject')}</div>
              {reminder.reason && (
                <div className={styles.rowNote} data-testid='inbox-reminder-reason'>
                  {reminder.reason}
                </div>
              )}
            </div>
            <Button
              size='small'
              className='shrink-0'
              loading={dismissing === reminder.id}
              onClick={(event) => {
                // The row itself opens the message.
                event.stopPropagation();
                void dismiss(reminder.id);
              }}
              data-testid='inbox-reminder-dismiss'
            >
              {t('update.inbox.awaitingDismiss')}
            </Button>
          </div>
        );
      })}
    </div>
  );
}
