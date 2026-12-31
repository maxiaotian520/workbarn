import React from 'react';
import { Alert, Button } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelReport } from '@/common/types/intelligence';
import ExternalLink from '../components/ExternalLink';
import { EmptyState, ErrorState, LoadingState, StaleNotice } from '../components/StateBlock';
import { DelayTag, MailTag } from '../components/Tags';
import TextSection from '../components/TextSection';
import { useIntelFormat } from '../useIntelFormat';
import { useIntelReport } from '../useIntelligence';
import styles from '../Intelligence.module.css';

type Props = { date: string; onOpenEvent: (id: string) => void };

const ReportBody: React.FC<{ report: IntelReport; onOpenEvent: Props['onOpenEvent'] }> = ({ report, onOpenEvent }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  const { mail } = report;
  return (
    <article className={styles.detail} data-testid='intel-report'>
      <div className={styles.rowMeta}>
        <strong>{format.day(report.date)}</strong>
        <span>{t('intelligence.reports.visibleAt', { time: format.time(report.visibleAt) })}</span>
      </div>
      <h2 className={styles.detailTitle}>{report.headline}</h2>
      <div className={styles.tags} data-testid='intel-report-mail'>
        {mail ? <MailTag state={mail.state} /> : <span className={styles.muted}>{t('intelligence.mail.none')}</span>}
        {mail?.sentAt && <span className={styles.muted}>{format.time(mail.sentAt)}</span>}
        <DelayTag minutes={report.delayedMinutes} />
      </div>
      {mail?.error && mail.state !== 'sent' && (
        <Alert type='error' content={t('intelligence.mail.reason', { reason: mail.error })} />
      )}
      {report.writtenBy === 'program' && (
        <Alert type='warning' content={t('intelligence.reports.byProgram')} data-testid='intel-by-program' />
      )}
      {report.items.length > 0 && (
        <section>
          <h3 className={styles.sectionTitle}>{t('intelligence.reports.items')}</h3>
          <ol className={styles.bullets}>
            {report.items.map((item, index) => (
              <li key={index}>
                <Button
                  type='text'
                  size='small'
                  className={styles.link}
                  onClick={() => onOpenEvent(item.eventId)}
                  data-testid={`intel-report-event-${item.eventId}`}
                >
                  {item.title}
                </Button>
                {item.what && <p className={styles.text}>{item.what}</p>}
                {item.why && <p className={styles.text}>{t('intelligence.reports.why', { why: item.why })}</p>}
              </li>
            ))}
          </ol>
        </section>
      )}
      <TextSection title={t('intelligence.reports.links')} text={report.links} />
      <TextSection title={t('intelligence.reports.changes')} text={report.changes} />
      <TextSection title={t('intelligence.reports.relevance')} text={report.relevance} />
      <TextSection title={t('intelligence.reports.tomorrow')} items={report.tomorrow} />
      {report.sources.length > 0 && (
        <section data-testid='intel-report-sources'>
          <h3 className={styles.sectionTitle}>{t('intelligence.reports.sources')}</h3>
          <ul className={styles.bullets}>
            {report.sources.map((source, index) => (
              <li key={index}>
                <ExternalLink url={source.url}>
                  <bdi>{source.title || source.url}</bdi>
                </ExternalLink>
                <div className={styles.muted}>
                  {[source.publisher, format.time(source.publishedAt)].filter(Boolean).join(' · ')}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </article>
  );
};

const ReportView: React.FC<Props> = ({ date, onOpenEvent }) => {
  const { t } = useTranslation();
  const { data, error, mutate } = useIntelReport(date);
  const retry = (): void => void mutate();

  if (data) {
    return (
      <>
        {error && <StaleNotice onRetry={retry} />}
        <ReportBody report={data} onOpenEvent={onOpenEvent} />
      </>
    );
  }
  if (error) return <ErrorState error={error} onRetry={retry} />;
  if (data === null) return <EmptyState title={t('intelligence.reports.gone')} />;
  return <LoadingState />;
};

export default ReportView;
