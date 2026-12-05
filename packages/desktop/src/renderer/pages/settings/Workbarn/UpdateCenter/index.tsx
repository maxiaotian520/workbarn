import SettingsPageHeader from '../../components/SettingsPageHeader';
import styles from '../DesktopModules.module.css';
import { useLocation } from 'react-router-dom';
import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Collapse,
  Input,
  Link,
  Message,
  Select,
  Space,
  Spin,
  Tag,
  Typography,
} from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import {
  type PlatformAction,
  type PlatformState,
  type UpdateFeature,
  type UpdateSettings,
} from '@/common/platformTypes';
import { useCodexCliModels } from '@/renderer/hooks/agent/useCliModels';
import CliUpdatesCard from './CliUpdatesCard';
import DiscoveryCard from './DiscoveryCard';
import RoutingCard from './RoutingCard';

async function request(action: PlatformAction, payload?: Record<string, unknown>): Promise<PlatformState> {
  if (!window.workbarnAPI) throw new Error('This module requires the Workbarn desktop build.');
  return window.workbarnAPI.request(action, payload) as Promise<PlatformState>;
}

/** Presents upstream evidence, per-feature decisions and validated release activation in the app. */
export default function UpdateCenter(): React.ReactElement {
  const { t } = useTranslation();
  const location = useLocation();
  const codexModels = useCodexCliModels();
  const [state, setState] = useState<PlatformState | null>(null);
  const [settings, setSettings] = useState<UpdateSettings | null>(null);
  const [error, setError] = useState('');
  const [approvals, setApprovals] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const refresh = useCallback(async () => {
    try {
      const current = await request('status');
      setState(current);
      setSettings((old) => old ?? current.settings);
      setError('');
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [refresh]);
  const act = async (action: PlatformAction, payload?: Record<string, unknown>): Promise<void> => {
    setLoading(true);
    try {
      setState(await request(action, payload));
    } catch (cause) {
      Message.error((cause as Error).message);
    } finally {
      setLoading(false);
    }
  };
  const decide = (feature: UpdateFeature, decision: string): Promise<void> =>
    act('decide', {
      id: feature.id,
      decision,
      approvedReplacements: feature.replaces.filter((name) => approvals[feature.id + '::' + name] === true),
    });
  const busy = loading || Boolean(state?.busy);
  if (!state || !settings)
    return (
      <div className='p-24px'>
        <Spin />
        <Alert type='info' content={error || t('update.workbarn.loading')} />
      </div>
    );
  return (
    <div className={styles.page} data-testid='workbarn-updates'>
      <div className={styles.content}>
        <SettingsPageHeader
          sticky={false}
          title={t('update.workbarn.title')}
          description={t('update.workbarn.updatesDescription')}
        />
        <Alert type='info' content={t('update.workbarn.policy')} />
        <Card title={t('update.workbarn.schedule')}>
          <div className={styles.schedule}>
            <div className={styles.field}>
              <span className={styles.label}>{t('update.workbarn.scheduleDay')}</span>
              <Select value={settings.weekday} onChange={(weekday: number) => setSettings({ ...settings, weekday })}>
                {[0, 1, 2, 3, 4, 5, 6].map((day) => (
                  <Select.Option key={day} value={day}>
                    {t(('update.workbarn.day' + day) as 'update.workbarn.day0')}
                  </Select.Option>
                ))}
              </Select>
            </div>
            <div className={styles.field}>
              <span className={styles.label}>{t('update.workbarn.scheduleTime')}</span>
              <Input
                value={settings.time}
                placeholder='10:00'
                onChange={(time) => setSettings({ ...settings, time })}
              />
            </div>
            <div className={styles.field}>
              <span className={styles.label}>{t('update.workbarn.scheduleTimezone')}</span>
              <div className={styles.path}>{settings.timezone}</div>
            </div>
            <div className={styles.field}>
              <span className={styles.label}>{t('update.workbarn.analysisEngine')}</span>
              <Select
                value={settings.engine}
                onChange={(engine: 'codex' | 'claude') => setSettings({ ...settings, engine })}
              >
                <Select.Option value='codex'>Codex CLI</Select.Option>
                <Select.Option value='claude'>Claude Code</Select.Option>
              </Select>
            </div>
            <div className={styles.field}>
              <span className={styles.label}>{t('update.workbarn.codexModel')}</span>
              <Select
                aria-label={t('update.workbarn.codexModel')}
                data-testid='update-codex-model'
                showSearch
                allowCreate
                value={settings.codexModel || ''}
                onChange={(codexModel: string) => setSettings({ ...settings, codexModel })}
              >
                <Select.Option value=''>{t('common.defaultModel')}</Select.Option>
                {[
                  ...codexModels,
                  ...(settings.codexModel && !codexModels.some((row) => row.id === settings.codexModel)
                    ? [{ id: settings.codexModel, label: settings.codexModel }]
                    : []),
                ].map((row) => (
                  <Select.Option key={row.id} value={row.id}>
                    {row.label}
                  </Select.Option>
                ))}
              </Select>
            </div>
          </div>
          <div className={styles.scheduleActions}>
            <Checkbox checked={settings.enabled} onChange={(enabled) => setSettings({ ...settings, enabled })}>
              {t('update.workbarn.enabled')}
            </Checkbox>
            <Checkbox
              checked={settings.analyseAutomatically}
              onChange={(analyseAutomatically) => setSettings({ ...settings, analyseAutomatically })}
            >
              {t('update.workbarn.autoAnalyse')}
            </Checkbox>
            <Button disabled={busy} onClick={() => void act('settings', settings)}>
              {t('update.workbarn.saveSchedule')}
            </Button>
          </div>
          <div className='mt-12px text-t-secondary'>
            {t('update.workbarn.nextCheck')}:{' '}
            {new Date(state.nextCheck).toLocaleString(undefined, { timeZone: settings.timezone })} ·
            {t('update.workbarn.background')}:{' '}
            {state.scheduler.installed ? t('update.workbarn.registered') : t('update.workbarn.notRegistered')}
          </div>
          {state.scheduler.error && <Alert type='error' content={state.scheduler.error} />}
          <Typography.Paragraph className='mt-8px'>{t('update.workbarn.offlineSchedule')}</Typography.Paragraph>
        </Card>
        <CliUpdatesCard />
        <RoutingCard />
        <Card title={t('update.workbarn.repositories')}>
          <Space direction='vertical' className='w-full'>
            {state.sources.map((source) => (
              <div key={source.id} className={styles.repository}>
                <Typography.Text bold>
                  {source.repository}
                  {source.reference && (
                    <Tag size='small' className='ms-6px'>
                      {t('update.workbarn.discovery.referenceTag')}
                    </Tag>
                  )}
                </Typography.Text>
                <Tag>{source.release || source.baseline.slice(0, 8)}</Tag>
                <Tag color={source.error ? 'red' : 'arcoblue'}>
                  {source.ahead} {t('update.workbarn.newChanges')}
                </Tag>
                <Typography.Text type='secondary'>{source.latest.slice(0, 10)}</Typography.Text>
                {source.error && <Typography.Text type='error'>{source.error}</Typography.Text>}
              </div>
            ))}
          </Space>
          <Space className='mt-12px' wrap>
            <Button type='primary' disabled={busy} onClick={() => void act('check')}>
              {t('update.workbarn.checkNow')}
            </Button>
            <Button disabled={busy} onClick={() => void act('analyse')}>
              {t('update.workbarn.analyse')}
            </Button>
            <Typography.Text type='secondary'>
              {t('update.workbarn.lastCheck')}:{' '}
              {state.lastCheck ? new Date(state.lastCheck).toLocaleString() : t('update.workbarn.never')}
            </Typography.Text>
          </Space>
          {state.progress && (
            <Alert className='mt-12px' type={state.busy ? 'info' : 'success'} content={state.progress} />
          )}
        </Card>
        <DiscoveryCard state={state} busy={busy} act={act} />
        <Card title={t('update.workbarn.candidates')}>
          {!state.features.length && <Typography.Paragraph>{t('update.workbarn.empty')}</Typography.Paragraph>}
          <Collapse
            defaultActiveKey={
              (location.state as { featureId?: string } | null)?.featureId
                ? [(location.state as { featureId: string }).featureId]
                : []
            }
          >
            {state.features.map((feature) => (
              <Collapse.Item
                key={feature.id}
                name={feature.id}
                header={
                  <div className={styles.featureHeading}>
                    <Tag>{feature.origin === 'self' ? t('update.workbarn.selfImprovement') : feature.source}</Tag>
                    <Typography.Text>{feature.title}</Typography.Text>
                    <Tag>{t(('update.workbarn.kind.' + feature.kind) as 'update.workbarn.kind.unknown')}</Tag>
                    {feature.appliedIn && <Tag color='green'>{t('update.workbarn.applied')}</Tag>}
                    <Tag color={feature.decision === 'accept' ? 'green' : undefined}>
                      {t(('update.workbarn.decision.' + feature.decision) as 'update.workbarn.decision.pending')}
                    </Tag>
                  </div>
                }
              >
                <div className='flex flex-col gap-12px' data-testid={'feature-' + feature.id}>
                  <Typography.Paragraph>{feature.detail}</Typography.Paragraph>
                  {feature.url && (
                    <Link href={feature.url} target='_blank' rel='noreferrer'>
                      {t('update.workbarn.source')}
                    </Link>
                  )}
                  <Typography.Paragraph>
                    <strong>{t('update.workbarn.plan')}: </strong>
                    {feature.plan || t('update.workbarn.notAnalysed')}
                  </Typography.Paragraph>
                  <Typography.Paragraph>
                    <strong>{t('update.workbarn.risks')}: </strong>
                    {feature.risks.join(' · ') || t('update.workbarn.notAnalysed')}
                  </Typography.Paragraph>
                  <Typography.Paragraph>
                    <strong>{t('update.workbarn.tests')}: </strong>
                    {feature.tests.join(' · ') || t('update.workbarn.notAnalysed')}
                  </Typography.Paragraph>
                  {(feature.kind === 'replacement' || feature.replaces.length > 0) && (
                    <Alert
                      type='warning'
                      content={
                        <div>
                          <strong>{t('update.workbarn.replacements')}</strong>
                          <div>
                            {feature.replaces.map((replacement) => (
                              <div key={replacement}>
                                <Checkbox
                                  checked={approvals[feature.id + '::' + replacement] || false}
                                  onChange={(checked) =>
                                    setApprovals({ ...approvals, [feature.id + '::' + replacement]: checked })
                                  }
                                >
                                  {replacement}
                                </Checkbox>
                              </div>
                            ))}
                          </div>
                          <Typography.Paragraph>{t('update.workbarn.confirmReplacement')}</Typography.Paragraph>
                        </div>
                      }
                    />
                  )}
                  <Space wrap>
                    <Button
                      type='primary'
                      disabled={
                        busy ||
                        !feature.analysed ||
                        feature.kind === 'unknown' ||
                        ((feature.kind === 'replacement' || feature.replaces.length > 0) &&
                          !feature.replaces.every((name) => approvals[feature.id + '::' + name]))
                      }
                      onClick={() => void decide(feature, 'accept')}
                    >
                      {t('update.workbarn.accept')}
                    </Button>
                    <Button disabled={busy} onClick={() => void decide(feature, 'reject')}>
                      {t('update.workbarn.reject')}
                    </Button>
                    <Button disabled={busy} onClick={() => void decide(feature, 'defer')}>
                      {t('update.workbarn.defer')}
                    </Button>
                    <Checkbox
                      disabled={feature.decision !== 'accept' || !feature.analysed || Boolean(feature.appliedIn)}
                      checked={selected.includes(feature.id)}
                      onChange={(checked) =>
                        setSelected(checked ? [...selected, feature.id] : selected.filter((id) => id !== feature.id))
                      }
                    >
                      {t('update.workbarn.include')}
                    </Checkbox>
                  </Space>
                </div>
              </Collapse.Item>
            ))}
          </Collapse>
          <Button
            className='mt-16px'
            type='primary'
            disabled={busy || !selected.length}
            onClick={() => void act('prepare', { ids: selected })}
          >
            {t('update.workbarn.prepare')}
          </Button>
        </Card>
        <Card title={t('update.workbarn.releases')}>
          <Typography.Paragraph>
            {t('update.workbarn.current')}: {state.currentRelease || t('update.workbarn.initialRelease')}
          </Typography.Paragraph>
          <Button disabled={busy || !state.previousRelease} onClick={() => void act('rollback')}>
            {t('update.workbarn.rollback')}
          </Button>
          {state.runs.map((run) => (
            <Card
              key={run.id}
              className='mt-12px'
              title={
                <Space>
                  <Tag>{run.status}</Tag>
                  <Typography.Text>{run.createdAt}</Typography.Text>
                </Space>
              }
            >
              <Typography.Paragraph>{run.featureIds.join(' · ')}</Typography.Paragraph>
              {run.changedFiles.length > 0 && (
                <Typography.Paragraph>{run.changedFiles.join('\n')}</Typography.Paragraph>
              )}
              {run.error && <Alert type='error' content={run.error} />}
              <Typography.Paragraph>{run.report}</Typography.Paragraph>
              <Button disabled={busy || run.status !== 'ready'} onClick={() => void act('activate', { id: run.id })}>
                {t('update.workbarn.activate')}
              </Button>
            </Card>
          ))}
          <Typography.Paragraph className='mt-12px'>{t('update.workbarn.restart')}</Typography.Paragraph>
          <Button disabled={busy} onClick={() => void act('restart')}>
            {t('update.workbarn.restartButton')}
          </Button>
        </Card>
      </div>
    </div>
  );
}
