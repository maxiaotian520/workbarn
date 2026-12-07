import React, { useCallback, useEffect, useState } from 'react';
import { Card, Message, Select, Space, Switch, Table, Tag, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { RoutingDecision, RoutingSettings, RoutingState } from '@/common/platformTypes';
import { useCliUpdateState } from '@/renderer/hooks/agent/useCliModels';

const BRAIN_EFFORTS: RoutingSettings['effort'][] = ['low', 'medium', 'high'];
const SOURCE_COLORS: Record<RoutingDecision['source'], string> = {
  brain: 'arcoblue',
  cache: 'green',
  fallback: 'orange',
  rule: 'purple',
};

/** Older main processes answer unknown actions differently; render only a real routing state. */
function asRoutingState(value: unknown): RoutingState | null {
  const state = value as Partial<RoutingState> | null;
  return state?.settings && Array.isArray(state.decisions) ? (state as RoutingState) : null;
}

/** Central allocation brain: switch, brain model/effort and the latest per-task decisions. */
export default function RoutingCard(): React.ReactElement | null {
  const { t } = useTranslation();
  const cli = useCliUpdateState();
  const [state, setState] = useState<RoutingState | null>(null);
  const [saving, setSaving] = useState(false);
  const load = useCallback(async () => {
    setState(asRoutingState(await window.workbarnAPI!.request('routingStatus')));
  }, []);
  useEffect(() => {
    void load().catch((cause: Error) => Message.error(cause.message));
    const timer = setInterval(() => void load().catch(() => {}), 15000);
    return () => clearInterval(timer);
  }, [load]);
  if (!state) return null;
  const save = async (patch: Partial<RoutingSettings>): Promise<void> => {
    setSaving(true);
    try {
      setState(
        asRoutingState(
          await window.workbarnAPI!.request('routingSettings', { settings: { ...state.settings, ...patch } })
        )
      );
    } catch (cause) {
      Message.error((cause as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const models = (cli?.targets.claude.models || []).filter((model) => model.id !== 'default');
  if (!models.some((model) => model.id === state.settings.model))
    models.unshift({ id: state.settings.model, label: state.settings.model, efforts: [] });
  const unchanged = t('update.workbarn.routing.unchanged');
  return (
    <Card title={t('update.workbarn.routing.title')} data-testid='routing-card'>
      <Typography.Paragraph type='secondary'>{t('update.workbarn.routing.description')}</Typography.Paragraph>
      <Space wrap size={16} className='mb-12px'>
        <Space>
          <Switch
            checked={state.settings.enabled}
            loading={saving}
            onChange={(enabled) => void save({ enabled })}
            data-testid='routing-enabled'
          />
          <Typography.Text>{t('update.workbarn.routing.enabled')}</Typography.Text>
        </Space>
        <Space>
          <Typography.Text type='secondary'>{t('update.workbarn.routing.brainModel')}</Typography.Text>
          <Select
            className='w-180px'
            value={state.settings.model}
            disabled={saving}
            onChange={(model: string) => void save({ model })}
            options={models.map((model) => ({ label: model.label, value: model.id }))}
          />
        </Space>
        <Space>
          <Typography.Text type='secondary'>{t('update.workbarn.routing.brainEffort')}</Typography.Text>
          <Select
            className='w-120px'
            value={state.settings.effort}
            disabled={saving}
            onChange={(effort: RoutingSettings['effort']) => void save({ effort })}
            options={BRAIN_EFFORTS.map((effort) => ({ label: effort, value: effort }))}
          />
        </Space>
      </Space>
      <Typography.Text bold>{t('update.workbarn.routing.recent')}</Typography.Text>
      <Table
        className='mt-8px'
        size='small'
        rowKey={(row) => row.at + row.task}
        data={state.decisions.slice(0, 20)}
        pagination={false}
        noDataElement={<Typography.Text type='secondary'>{t('update.workbarn.routing.empty')}</Typography.Text>}
        columns={[
          {
            title: t('update.workbarn.routing.time'),
            render: (_: unknown, row: RoutingDecision) => new Date(row.at).toLocaleTimeString(),
            width: 96,
          },
          {
            title: t('update.workbarn.routing.taskColumn'),
            render: (_: unknown, row: RoutingDecision) => (
              <Space direction='vertical' size={2}>
                <Typography.Text ellipsis className='max-w-320px'>
                  {row.task}
                </Typography.Text>
                <Typography.Text type='secondary' className='text-12px'>
                  {t(('update.workbarn.routing.kind.' + row.kind) as 'update.workbarn.routing.kind.chat')} ·{' '}
                  {row.engine}
                </Typography.Text>
              </Space>
            ),
          },
          {
            title: t('update.workbarn.routing.allocation'),
            render: (_: unknown, row: RoutingDecision) =>
              row.source === 'fallback'
                ? unchanged
                : [row.model || unchanged, row.effort || unchanged].join(' · ') +
                  (row.complexity ? ' (' + row.complexity + ')' : ''),
          },
          {
            title: t('update.workbarn.routing.reason'),
            render: (_: unknown, row: RoutingDecision) => (
              <Space size={4}>
                <Tag size='small' color={SOURCE_COLORS[row.source]}>
                  {t(('update.workbarn.routing.source.' + row.source) as 'update.workbarn.routing.source.brain')}
                </Tag>
                <Typography.Text ellipsis className='max-w-260px'>
                  {row.reason}
                </Typography.Text>
              </Space>
            ),
          },
        ]}
      />
    </Card>
  );
}
