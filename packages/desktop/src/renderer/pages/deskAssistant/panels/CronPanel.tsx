import React from 'react';
import { Switch } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { DeskOpenTarget } from '@/common/platformTypes';
import { cronRunOp, cronToggleOp, type DeskCron } from '../hooks/useDeskCron';
import DeskRow from './DeskRow';
import { Empty, LoadError, PanelButton, Skeleton, Status, Summary } from './parts';
import { cronLine, opStatusLine } from './statusText';
import styles from '../DeskAssistant.module.css';

/**
 * The scheduled tasks panel: every task with when it runs next and how its last run went; a switch turns it on or
 * off, 「立即运行」 runs it once now. A double-click opens the task's detail page.
 */
const CronPanel: React.FC<{ cron: DeskCron; now: number; onOpen: (target: DeskOpenTarget) => void }> = ({
  cron,
  now,
  onOpen,
}) => {
  const { t } = useTranslation();
  const { jobs } = cron;
  return (
    <>
      {cron.error ? <LoadError id='cron' reason={cron.error} onRetry={() => void cron.reload()} /> : null}
      {/* A refresh in the background keeps the list on screen; the skeleton is for the first read only. */}
      {cron.loading && !jobs.length && !cron.error ? <Skeleton /> : null}
      {jobs.length ? (
        <Summary
          left={t('desk.summary.cron', { enabled: jobs.filter((job) => job.enabled).length, total: jobs.length })}
        />
      ) : null}
      <div role='list'>
        {jobs.map((job) => {
          const toggle = cron.ops[cronToggleOp(job.id)];
          const run = cron.ops[cronRunOp(job.id)];
          const line = cronLine(job, now, t);
          return (
            <DeskRow
              key={job.id}
              testId={`desk-cron-${job.id}`}
              title={job.name}
              muted={!job.enabled}
              dot={line.dot}
              sub={line.text}
              onOpen={() => onOpen({ kind: 'cron', jobId: job.id })}
              headActions={
                <>
                  <PanelButton
                    // Not a second time while the first run is being started.
                    loading={run?.phase === 'running'}
                    onClick={() => void cron.runNow(job.id)}
                    data-testid={`desk-cron-run-${job.id}`}
                  >
                    {t('desk.cron.runNow')}
                  </PanelButton>
                  <Switch
                    className={styles.switch}
                    size='small'
                    checked={job.enabled}
                    loading={toggle?.phase === 'running'}
                    aria-label={`${t(job.enabled ? 'desk.cron.disable' : 'desk.cron.enable')}: ${job.name}`}
                    onChange={(enabled) => void cron.setEnabled(job.id, enabled)}
                    data-testid={`desk-cron-toggle-${job.id}`}
                  />
                </>
              }
            >
              <Status
                line={toggle?.phase === 'failed' ? opStatusLine(toggle, t) : undefined}
                testId={`desk-op-${cronToggleOp(job.id)}`}
              />
              <Status
                line={run?.phase === 'running' ? undefined : opStatusLine(run, t, 'desk.cron.started')}
                testId={`desk-op-${cronRunOp(job.id)}`}
              />
            </DeskRow>
          );
        })}
      </div>
      {!jobs.length && !cron.loading && !cron.error ? <Empty text={t('desk.empty.cron')} /> : null}
    </>
  );
};

export default CronPanel;
