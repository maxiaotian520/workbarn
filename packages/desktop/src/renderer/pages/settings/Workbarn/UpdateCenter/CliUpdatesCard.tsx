import React, { useState } from 'react';
import { Alert, Button, Card, Message, Space, Switch, Tag, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import { mutate } from 'swr';
import type { CliEngine, CliTargetState, CliUpdateState } from '@/common/platformTypes';
import { CLI_UPDATE_SWR_KEY, useCliUpdateState } from '@/renderer/hooks/agent/useCliModels';

const NAMES: Record<CliEngine, string> = { claude: 'Claude Code CLI', codex: 'Codex CLI' };
const STATUS_COLORS: Record<CliTargetState['status'], string> = {
  unknown: 'gray',
  current: 'green',
  available: 'orange',
  updated: 'arcoblue',
  failed: 'red',
};

/** Hourly version and model alignment for the CLIs Workbarn launches. */
export default function CliUpdatesCard(): React.ReactElement | null {
  const { t } = useTranslation();
  const state = useCliUpdateState();
  const [loading, setLoading] = useState(false);
  if (!state) return null;
  const request = async (action: 'cliCheck' | 'cliSettings', payload?: Record<string, unknown>): Promise<void> => {
    setLoading(true);
    try {
      const next = (await window.workbarnAPI!.request(action, payload)) as CliUpdateState;
      await mutate(CLI_UPDATE_SWR_KEY, next, { revalidate: false });
    } catch (cause) {
      Message.error((cause as Error).message);
    } finally {
      setLoading(false);
    }
  };
  const busy = loading || state.running;
  return (
    <Card title={t('update.workbarn.cli.title')} data-testid='cli-updates'>
      <Typography.Paragraph type='secondary'>{t('update.workbarn.cli.description')}</Typography.Paragraph>
      <Space direction='vertical' className='w-full' size={16}>
        {(['claude', 'codex'] as const).map((engine) => {
          const target = state.targets[engine];
          const last = target.history[0];
          return (
            <div key={engine} data-testid={'cli-target-' + engine} className='flex flex-col gap-6px min-w-0'>
              <Space wrap>
                <Typography.Text bold>{NAMES[engine]}</Typography.Text>
                <Tag color={STATUS_COLORS[target.status]}>
                  {t(('update.workbarn.cli.status.' + target.status) as 'update.workbarn.cli.status.current')}
                </Tag>
                <Typography.Text type='secondary'>
                  {t('update.workbarn.cli.current')}: {target.current || '-'} · {t('update.workbarn.cli.latest')}:{' '}
                  {target.latest || '-'}
                </Typography.Text>
              </Space>
              <Typography.Text type='secondary' className='break-all text-12px'>
                {target.path}
              </Typography.Text>
              {target.models.length > 0 && (
                <Space wrap size={4}>
                  <Typography.Text type='secondary'>{t('update.workbarn.cli.models')}:</Typography.Text>
                  {target.models.map((model) => (
                    <Tag key={model.id} size='small'>
                      {model.label}
                    </Tag>
                  ))}
                </Space>
              )}
              {target.newModels && target.newModels.length > 0 && target.newModelsAt && (
                <Space wrap size={4} data-testid={'cli-new-models-' + engine}>
                  <Typography.Text type='secondary'>
                    {t('update.workbarn.cli.newModels', { date: new Date(target.newModelsAt).toLocaleDateString() })}:
                  </Typography.Text>
                  {target.newModels.map((model) => (
                    <Tag key={model.id} size='small' color='arcoblue'>
                      {model.label}
                    </Tag>
                  ))}
                </Space>
              )}
              {engine === 'claude' && (
                <Typography.Text type='secondary' className='text-12px'>
                  {t('update.workbarn.cli.claudeAliases')}
                </Typography.Text>
              )}
              {last && (
                <Typography.Text type='secondary' className='text-12px'>
                  {t('update.workbarn.cli.lastUpdate')}: {new Date(last.at).toLocaleString()} · {last.from || '-'} →{' '}
                  {last.to || '-'}
                </Typography.Text>
              )}
              {target.error && <Alert type='error' content={target.error} />}
            </div>
          );
        })}
      </Space>
      <Space className='mt-16px' wrap size={16}>
        <Space>
          <Switch
            data-testid='cli-auto-update'
            checked={state.autoUpdate}
            disabled={busy}
            onChange={(autoUpdate: boolean) => void request('cliSettings', { autoUpdate })}
          />
          <Typography.Text>{t('update.workbarn.cli.autoUpdate')}</Typography.Text>
        </Space>
        <Button type='primary' loading={busy} onClick={() => void request('cliCheck')}>
          {t('update.workbarn.cli.checkNow')}
        </Button>
        <Typography.Text type='secondary'>
          {t('update.workbarn.lastCheck')}:{' '}
          {state.lastCheck ? new Date(state.lastCheck).toLocaleString() : t('update.workbarn.never')}
          {state.nextCheck && (
            <>
              {' '}
              · {t('update.workbarn.nextCheck')}: {new Date(state.nextCheck).toLocaleString()}
            </>
          )}
        </Typography.Text>
      </Space>
    </Card>
  );
}
