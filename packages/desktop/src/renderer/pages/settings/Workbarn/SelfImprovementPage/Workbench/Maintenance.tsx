import React, { useState } from 'react';
import { Alert, Button, Card, Collapse, Empty, Message, Tag, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import type { MaintenanceFinding, MaintenanceStatus, MaintenanceStep } from '@/common/platformTypes';
import { platformRequest } from './workbenchModel';
import styles from './Workbench.module.css';

export const MAINTENANCE_KEY = 'workbarn.workbench.maintenance';

const STEP_LABEL: Record<MaintenanceStep['id'], string> = {
  models: 'update.workbench.stepModels',
  rules: 'update.workbench.stepRules',
  routing: 'update.workbench.stepRouting',
  cleanup: 'update.workbench.stepCleanup',
  bugs: 'update.workbench.stepBugs',
};
const STEP_STATUS: Record<MaintenanceStep['status'], { label: string; color: string }> = {
  pending: { label: 'update.workbench.statusPending', color: 'gray' },
  running: { label: 'update.workbench.statusRunning', color: 'arcoblue' },
  done: { label: 'update.workbench.statusDone', color: 'green' },
  failed: { label: 'update.workbench.statusFailed', color: 'red' },
};
const KIND_LABEL: Record<MaintenanceFinding['kind'], string> = {
  models: 'update.workbench.kindModels',
  rules: 'update.workbench.kindRules',
  skills: 'update.workbench.kindSkills',
  routing: 'update.workbench.kindRouting',
  bug: 'update.workbench.kindBug',
};
const SEVERITY_COLOR: Record<MaintenanceFinding['severity'], string> = { high: 'red', medium: 'orange', low: 'gray' };
const SEVERITY_LABEL: Record<MaintenanceFinding['severity'], string> = {
  high: 'update.workbench.severityHigh',
  medium: 'update.workbench.severityMedium',
  low: 'update.workbench.severityLow',
};
const KINDS: MaintenanceFinding['kind'][] = ['bug', 'routing', 'rules', 'skills', 'models'];

const time = (value?: string | null): string => (value ? new Date(value).toLocaleString() : '-');
const duration = (step: MaintenanceStep): string =>
  step.startedAt && step.finishedAt
    ? Math.max(1, Math.round((new Date(step.finishedAt).getTime() - new Date(step.startedAt).getTime()) / 1000)) + 's'
    : '';

/** Polls the maintenance status: often while a run is going, rarely otherwise. */
export function useMaintenanceStatus(): {
  status: MaintenanceStatus | undefined;
  reload: () => Promise<MaintenanceStatus | undefined>;
} {
  const { data, mutate } = useSWR(MAINTENANCE_KEY, () => platformRequest<MaintenanceStatus>('maintenanceStatus'), {
    refreshInterval: (latest) => (latest?.running || latest?.rechecking ? 5000 : 60000),
  });
  return { status: data, reload: () => mutate() };
}

/** 「每周维护」 report: steps, new models and findings; each finding can start a fix conversation. */
export default function Maintenance({ onFix }: { onFix: (finding: MaintenanceFinding) => void }): React.ReactElement {
  const { t } = useTranslation();
  const { status, reload } = useMaintenanceStatus();
  const [starting, setStarting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const last = status?.last ?? null;
  /** 「刷新」: re-check the open findings now; fixed ones leave the list. */
  const recheck = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await platformRequest('maintenanceRecheck');
      await reload();
    } catch (cause) {
      Message.error((cause as Error).message);
    } finally {
      setRefreshing(false);
    }
  };
  const runNow = async (): Promise<void> => {
    setStarting(true);
    try {
      await platformRequest('maintenanceRun');
      await reload();
    } catch (cause) {
      Message.error((cause as Error).message);
    } finally {
      setStarting(false);
    }
  };
  return (
    <div className={styles.maintenance} data-testid='workbench-maintenance-report'>
      <Card
        title={t('update.workbench.maintenance')}
        extra={
          <div className='flex items-center gap-8px'>
            <Button
              size='small'
              loading={refreshing || status?.rechecking}
              disabled={status?.running || !last?.findings.length}
              onClick={() => void recheck()}
              data-testid='workbench-maintenance-recheck'
            >
              {t('update.workbench.recheck')}
            </Button>
            <Button
              type='primary'
              size='small'
              loading={starting || status?.running}
              onClick={() => void runNow()}
              data-testid='workbench-maintenance-run'
            >
              {t('update.workbench.checkNow')}
            </Button>
          </div>
        }
      >
        <Typography.Paragraph type='secondary'>{t('update.workbench.maintenanceHint')}</Typography.Paragraph>
        <div className={styles.facts}>
          <span>
            {t('update.workbench.lastRun')}: {time(last?.startedAt)}
          </span>
          <span>
            {t('update.workbench.nextRun')}: {time(status?.nextRun)}
          </span>
        </div>
        {last?.status === 'interrupted' && <Alert type='warning' content={t('update.workbench.interrupted')} />}
        {status?.rechecking && <Alert type='info' content={t('update.workbench.rechecking')} />}
      </Card>
      {last && (
        <Card title={t('update.workbench.steps')} size='small'>
          {last.steps.map((step) => (
            <div key={step.id} className={styles.step} data-testid='workbench-maintenance-step'>
              <div className='flex items-center gap-8px'>
                <Tag size='small' color={STEP_STATUS[step.status].color}>
                  {t(STEP_STATUS[step.status].label)}
                </Tag>
                <Typography.Text bold>{t(STEP_LABEL[step.id])}</Typography.Text>
                <Typography.Text type='secondary' className='text-12px'>
                  {duration(step)}
                </Typography.Text>
              </div>
              {!!step.notes?.length && (
                <Typography.Text type='secondary' className='text-12px'>
                  {step.notes.join(' · ')}
                </Typography.Text>
              )}
              {step.error && (
                <Typography.Text type='error' className='text-12px break-all'>
                  {step.error}
                </Typography.Text>
              )}
            </div>
          ))}
        </Card>
      )}
      {last && (
        <Card title={t('update.workbench.newModels')} size='small'>
          {last.modelsAdded.length === 0 ? (
            <Typography.Text type='secondary'>{t('update.workbench.noNewModels')}</Typography.Text>
          ) : (
            <div className='flex flex-wrap gap-6px' data-testid='workbench-new-models'>
              {last.modelsAdded.map((model) => (
                <Tag key={model.agent + model.id} color='green'>
                  {model.agent}: {model.label}
                </Tag>
              ))}
            </div>
          )}
        </Card>
      )}
      {last && last.findings.length === 0 && last.status !== 'running' && (
        <Empty description={t('update.workbench.noFindings')} />
      )}
      {last &&
        KINDS.map((kind) => {
          const findings = last.findings.filter((row) => row.kind === kind);
          if (!findings.length) return null;
          return (
            <Card key={kind} title={`${t(KIND_LABEL[kind])} (${findings.length})`} size='small'>
              {findings.map((finding) => (
                <div key={finding.id} className={styles.finding} data-testid='workbench-finding'>
                  <div className='flex items-center gap-8px'>
                    <Tag size='small' color={SEVERITY_COLOR[finding.severity]}>
                      {t(SEVERITY_LABEL[finding.severity])}
                    </Tag>
                    <Typography.Text bold className='flex-1 min-w-0'>
                      {finding.title}
                    </Typography.Text>
                    <Button size='small' onClick={() => onFix(finding)} data-testid='workbench-finding-fix'>
                      {t('update.workbench.fixInChat')}
                    </Button>
                  </div>
                  {finding.detail && (
                    <Typography.Paragraph className='whitespace-pre-wrap text-12px mb-0'>
                      {finding.detail}
                    </Typography.Paragraph>
                  )}
                  {!!finding.files?.length && (
                    <Typography.Text type='secondary' className='text-12px break-all select-text'>
                      {finding.files.join(', ')}
                    </Typography.Text>
                  )}
                  {finding.check ? (
                    <Typography.Text type='warning' className='text-12px' data-testid='workbench-finding-check'>
                      {t('update.workbench.stillOpen', { time: time(finding.check.at), reason: finding.check.reason })}
                    </Typography.Text>
                  ) : (
                    finding.fix && (
                      <Typography.Text type='secondary' className='text-12px' data-testid='workbench-finding-linked'>
                        {t('update.workbench.fixLinked')}
                      </Typography.Text>
                    )
                  )}
                </div>
              ))}
            </Card>
          );
        })}
      {!!last?.resolved?.length && (
        <Collapse bordered={false} data-testid='workbench-resolved'>
          <Collapse.Item name='resolved' header={t('update.workbench.resolved', { count: last.resolved.length })}>
            {last.resolved.map((row) => (
              <div key={row.id + row.resolvedAt} className={styles.finding}>
                <Typography.Text delete type='secondary'>
                  {row.title}
                </Typography.Text>
                <Typography.Text type='secondary' className='text-12px'>
                  {t(row.via === 'fix' ? 'update.workbench.resolvedByFix' : 'update.workbench.resolvedByRefresh', {
                    time: time(row.resolvedAt),
                  })}
                  {row.reason ? ' — ' + row.reason : ''}
                </Typography.Text>
              </div>
            ))}
          </Collapse.Item>
        </Collapse>
      )}
      {!last && !status?.running && <Empty description={t('update.workbench.neverRun')} />}
    </div>
  );
}
