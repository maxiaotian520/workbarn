import React, { useState } from 'react';
import classNames from 'classnames';
import { Button } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { pressable } from '../components/pressable';
import SplitView from '../components/SplitView';
import { EmptyState, ErrorState, LoadingState, StaleNotice } from '../components/StateBlock';
import { MailTag } from '../components/Tags';
import { useIntelFormat } from '../useIntelFormat';
import { useIntelReports } from '../useIntelligence';
import styles from '../Intelligence.module.css';
import ReportView from './ReportView';

type Props = {
  /** When the next report is due (ISO); unknown until the status answered. */
  nextReportAt: string | undefined;
  onOpenEvent: (id: string) => void;
};

const ReportsPanel: React.FC<Props> = ({ nextReportAt, onOpenEvent }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  const [pages, setPages] = useState(1);
  const [picked, setPicked] = useState<string | null>(null);
  const { data, error, isLoading, mutate } = useIntelReports(pages);
  const retry = (): void => void mutate();

  if (!data) return error ? <ErrorState error={error} onRetry={retry} /> : <LoadingState />;
  if (data.rows.length === 0) {
    const time = format.time(nextReportAt);
    return (
      <EmptyState
        title={t('intelligence.reports.empty')}
        hint={time ? t('intelligence.reports.next', { time }) : undefined}
        data-testid='intel-no-reports'
      />
    );
  }
  // Without a choice the newest report is open.
  const shown = picked ?? data.rows[0].date;

  return (
    <SplitView
      open={picked !== null}
      onBack={() => setPicked(null)}
      list={
        <>
          {error && <StaleNotice onRetry={retry} />}
          <div className={styles.muted}>{t('intelligence.reports.dateNote')}</div>
          <div className={styles.rows}>
            {data.rows.map((row) => (
              <div
                key={row.date}
                className={classNames(styles.row, row.date === shown && styles.rowSelected)}
                {...pressable(() => setPicked(row.date))}
                aria-current={row.date === shown}
                data-testid={`intel-report-${row.date}`}
              >
                <div className={styles.tags}>
                  <strong>{format.day(row.date)}</strong>
                  {row.mailState && <MailTag state={row.mailState} />}
                </div>
                <div className={styles.rowSummary}>{row.headline}</div>
              </div>
            ))}
          </div>
          {data.more && (
            <Button
              long
              className='mt-8px'
              loading={isLoading}
              onClick={() => setPages((current) => current + 1)}
              data-testid='intel-reports-more'
            >
              {t('intelligence.loadMore')}
            </Button>
          )}
        </>
      }
      detail={<ReportView key={shown} date={shown} onOpenEvent={onOpenEvent} />}
    />
  );
};

export default ReportsPanel;
