import React, { useState } from 'react';
import { Alert, Button, Message, Tag } from '@arco-design/web-react';
import { Pause, Play, Refresh } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { IntelStatusView } from '@/common/types/intelligence';
import { requestIntel } from '../api';
import { useIntelFormat } from '../useIntelFormat';
import styles from '../Intelligence.module.css';
import FactGrid from './FactGrid';
import MailCard from './MailCard';
import RunsTable from './RunsTable';
import SourcesTable from './SourcesTable';

const COLLECTOR_COLOR: Record<IntelStatusView['collector'], string> = {
  running: 'green',
  stopped: 'red',
  paused: 'orange',
  never: 'gray',
};

type Props = { status: IntelStatusView; onChanged: () => void };

const StatusPanel: React.FC<Props> = ({ status, onChanged }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  const [busy, setBusy] = useState<'refresh' | 'pause' | null>(null);
  const { paused } = status;
  const timeOr = (iso: string | null, missing: string): string => format.time(iso) || missing;

  const run = async (action: 'refresh' | 'pause', done: string) => {
    setBusy(action);
    try {
      const answer = await (action === 'refresh'
        ? requestIntel('refresh', {})
        : requestIntel('pause', { paused: !paused }));
      if (answer.ok) Message.success(done);
      else Message.error(t('intelligence.run.failed'));
    } catch (error) {
      console.error('[Intelligence] The collector did not take the request:', error);
      Message.error(t('intelligence.run.failed'));
    } finally {
      setBusy(null);
      onChanged();
    }
  };

  return (
    <div className={styles.statusPanel} data-testid='intel-status'>
      <section className={styles.card}>
        <div className={styles.cardHead}>
          <h3 className={styles.sectionTitle}>{t('intelligence.run.collector')}</h3>
          <Tag color={COLLECTOR_COLOR[status.collector]} data-testid='intel-collector-state'>
            {t(`intelligence.run.state.${status.collector}`)}
          </Tag>
          {status.offline && <Tag color='orange'>{t('intelligence.run.offline')}</Tag>}
          <div className={styles.cardActions}>
            <Button
              icon={<Refresh />}
              loading={busy === 'refresh'}
              disabled={busy !== null}
              onClick={() => void run('refresh', t('intelligence.run.refreshAsked'))}
              data-testid='intel-refresh'
            >
              {t('intelligence.run.refresh')}
            </Button>
            <Button
              icon={paused ? <Play /> : <Pause />}
              loading={busy === 'pause'}
              disabled={busy !== null}
              onClick={() => void run('pause', t(paused ? 'intelligence.run.resumed' : 'intelligence.run.pausedDone'))}
              data-testid='intel-pause'
            >
              {t(paused ? 'intelligence.run.resume' : 'intelligence.run.pause')}
            </Button>
          </div>
        </div>
        <FactGrid
          rows={[
            [t('intelligence.run.lastRun'), timeOr(status.lastRunAt, t('intelligence.run.notYet'))],
            [t('intelligence.run.nextRun'), timeOr(status.nextRunAt, t('intelligence.run.notPlanned'))],
            [t('intelligence.run.interval'), format.minutes(status.intervalMinutes)],
            [t('intelligence.run.nextReport'), timeOr(status.nextReportAt, t('intelligence.run.notPlanned'))],
            [t('intelligence.run.waiting'), format.number(status.waitingArticles)],
            [t('intelligence.run.articles'), format.number(status.articles)],
            [t('intelligence.run.events'), format.number(status.events)],
          ]}
        />
      </section>

      {/* Before the first start there is no use to show. */}
      {(status.model.length > 0 || status.modelError) && (
        <section className={styles.card} data-testid='intel-model'>
          <h3 className={styles.sectionTitle}>{t('intelligence.run.model')}</h3>
          {status.modelError && (
            <Alert type='error' content={t('intelligence.run.modelError', { reason: status.modelError })} />
          )}
          <FactGrid
            rows={status.model.map((row) => [
              t(`intelligence.run.role.${row.role}`),
              <>
                <bdi>
                  {format.number(row.used)} / {format.number(row.limit)}
                </bdi>
                {row.used >= row.limit && (
                  <Tag size='small' color='orange' className='ms-8px'>
                    {t('intelligence.run.usedUp')}
                  </Tag>
                )}
              </>,
            ])}
          />
        </section>
      )}

      <MailCard permission={status.permission} mails={status.mails} />
      <SourcesTable sources={status.sources} />
      <RunsTable runs={status.runs} />
    </div>
  );
};

export default StatusPanel;
