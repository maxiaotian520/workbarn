import React, { useState } from 'react';
import { Button, Message, Progress } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { InboxBackfillState } from '@/common/platformTypes';
import styles from './Insights.module.css';

/**
 * Progress of the first scan (the last half year of mail), with Pause / Resume. Nothing is shown before a scan has
 * anything to report and after it has finished without an error.
 */
export default function BackfillBar({
  state,
  onOp,
}: {
  state: InboxBackfillState;
  onOp: (op: 'pause' | 'resume') => Promise<void>;
}): React.ReactElement | null {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const active = state.running || state.paused;
  // A paused scan always shows, also before it has counted the mail: Resume is the only way to carry on.
  const shown = active || (Boolean(state.error) && state.total > 0);
  if (!shown) return null;

  const run = async (op: 'pause' | 'resume'): Promise<void> => {
    setBusy(true);
    try {
      await onOp(op);
    } catch (error) {
      Message.error(t('update.inbox.actionFailed', { reason: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(false);
    }
  };
  const counts = { done: state.done, total: state.total };
  const text = state.paused
    ? t('update.inbox.backfillPaused', counts)
    : state.total > 0
      ? t('update.inbox.backfillProgress', counts)
      : t('update.inbox.backfillPreparing');

  return (
    <div className={styles.backfill} data-testid='inbox-backfill'>
      {active && (
        <div className={styles.backfillLine}>
          <span className={styles.backfillText} data-testid='inbox-backfill-text'>
            {text}
          </span>
          {state.paused ? (
            <Button
              size='mini'
              type='primary'
              loading={busy}
              onClick={() => void run('resume')}
              data-testid='inbox-backfill-resume'
            >
              {t('update.inbox.backfillResume')}
            </Button>
          ) : (
            <Button size='mini' loading={busy} onClick={() => void run('pause')} data-testid='inbox-backfill-pause'>
              {t('update.inbox.backfillPause')}
            </Button>
          )}
        </div>
      )}
      {active && state.total > 0 && (
        <Progress
          size='small'
          showText={false}
          percent={Math.min(100, Math.round((state.done / state.total) * 100))}
          data-testid='inbox-backfill-bar'
        />
      )}
      {state.error && (
        <div className={styles.backfillError} data-testid='inbox-backfill-error'>
          {t('update.inbox.backfillError', { reason: state.error })}
        </div>
      )}
    </div>
  );
}
