import React from 'react';
import { Alert, Button, Empty, Spin } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import styles from '../Intelligence.module.css';

export const LoadingState: React.FC = () => {
  const { t } = useTranslation();
  return (
    <div className={styles.state} data-testid='intel-loading'>
      <Spin />
      <span>{t('intelligence.state.loading')}</span>
    </div>
  );
};

/** Nothing could be read: what went wrong, and a way to try again. */
export const ErrorState: React.FC<{ error: Error; onRetry: () => void }> = ({ error, onRetry }) => {
  const { t } = useTranslation();
  return (
    <div className={styles.state} data-testid='intel-error'>
      <strong>{t('intelligence.state.failed')}</strong>
      {error.message && <span className={styles.wrapText}>{error.message}</span>}
      <Button type='primary' onClick={onRetry} data-testid='intel-retry'>
        {t('intelligence.state.retry')}
      </Button>
    </div>
  );
};

/** A refresh failed while earlier content is still on screen. */
export const StaleNotice: React.FC<{ onRetry: () => void }> = ({ onRetry }) => {
  const { t } = useTranslation();
  return (
    <Alert
      type='warning'
      className='mb-8px'
      content={t('intelligence.state.stale')}
      action={
        <Button size='mini' onClick={onRetry}>
          {t('intelligence.state.retry')}
        </Button>
      }
      data-testid='intel-stale'
    />
  );
};

export const EmptyState: React.FC<{
  title: string;
  hint?: string;
  action?: React.ReactNode;
  'data-testid'?: string;
}> = ({ title, hint, action, 'data-testid': testId }) => (
  <div className={styles.state} data-testid={testId}>
    <Empty description={title} />
    {hint && <span className={styles.stateHint}>{hint}</span>}
    {action}
  </div>
);
