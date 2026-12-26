import React, { useState } from 'react';
import { Alert, Button, Card, Message, Progress, Space, Spin, Tag, Typography } from '@arco-design/web-react';
import { Login, Refresh } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import type { CliUsage, CliUsageState, CliUsageWindow, UsageEngine } from '@/common/platformTypes';
import { CURSOR_DISPLAY_NAME, GEMINI_DISPLAY_NAME } from '@/common/types/agent/assistantTypes';
import WorkbarnScrollArea from '@/renderer/components/base/WorkbarnScrollArea';
import { useSettingsViewMode } from '@/renderer/components/settings/SettingsModal/settingsViewContext';
import SettingsPageWrapper from '../../components/SettingsPageWrapper';
import CliAccountsSection from './CliAccountsSection';

export const USAGE_SWR_KEY = 'workbarn.usageStatus';
/** While the page is open it picks up what the main process reads in the background; the CLIs are not asked. */
const USAGE_POLL_MS = 60_000;
const NAMES: Record<UsageEngine, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: GEMINI_DISPLAY_NAME,
  cursor: CURSOR_DISPLAY_NAME,
};
/** Without the Antigravity CLI the card shows the older Gemini CLI, the one whose limits cannot be read. */
const cardName = (usage: CliUsage): string => (usage.limitsInteractiveOnly ? 'Gemini CLI' : NAMES[usage.engine]);
const GEMINI_LOGIN_COMMAND = 'agy login';
const CURSOR_LOGIN_COMMAND = 'cursor-agent login';

const fetchUsage = async (force = false): Promise<CliUsageState | undefined> =>
  window.workbarnAPI ? ((await window.workbarnAPI.request('usageStatus', { force })) as CliUsageState) : undefined;

/**
 * "Sign in" for the main Claude Code / Codex login. It opens a terminal pointed at the folder Workbarn really
 * uses; `claude auth login` typed in an ordinary terminal would sign in the user's own folder instead.
 */
function MainLoginButton({ engine }: { engine: 'claude' | 'codex' }): React.ReactElement {
  const { t } = useTranslation();
  const login = (): void => {
    if (!window.workbarnAPI) return;
    void window.workbarnAPI
      .request('accountLogin', { engine, main: true })
      .then(() => Message.info(t('update.workbarn.accountLoginOpened')))
      .catch((error: Error) => Message.error(t('update.workbarn.accountActionFailed', { error: error?.message })));
  };
  return (
    <Button size='mini' icon={<Login />} onClick={login} data-testid={'usage-login-' + engine}>
      {t('update.workbarn.accountLogin')}
    </Button>
  );
}

const formatTime = (iso: string): string => new Date(iso).toLocaleString();
const progressStatus = (percent: number): 'normal' | 'warning' | 'error' =>
  percent >= 90 ? 'error' : percent >= 75 ? 'warning' : 'normal';

function WindowRow({ window: row }: { window: CliUsageWindow }): React.ReactElement {
  const { t } = useTranslation();
  const label =
    row.kind === 'session'
      ? t('settings.usage.session')
      : row.kind === 'week'
        ? t('settings.usage.week')
        : row.kind === 'weekModel'
          ? t('settings.usage.weekModel', { model: row.model ?? '' })
          : row.label || t('settings.usage.hours', { hours: Math.round((row.minutes ?? 0) / 60) });
  const resets = row.resetsAt ? formatTime(row.resetsAt) : row.resetsText;
  return (
    <div data-testid='usage-window' className='flex flex-col gap-4px'>
      <div className='flex items-center justify-between gap-12px'>
        <Typography.Text>{label}</Typography.Text>
        <Typography.Text type='secondary' className='text-12px'>
          {t('settings.usage.used', { percent: row.usedPercent })}
        </Typography.Text>
      </div>
      <Progress percent={row.usedPercent} status={progressStatus(row.usedPercent)} showText={false} />
      {resets && (
        <Typography.Text type='secondary' className='text-12px'>
          {t('settings.usage.resets', { time: resets })}
        </Typography.Text>
      )}
    </div>
  );
}

function UsageCard({
  usage,
  title,
  actions,
}: {
  usage: CliUsage;
  title?: string;
  actions?: React.ReactNode;
}): React.ReactElement {
  const { t } = useTranslation();
  const account = [
    { label: t('settings.usage.account'), value: usage.email },
    { label: t('settings.usage.plan'), value: usage.plan && usage.plan.charAt(0).toUpperCase() + usage.plan.slice(1) },
    { label: t('settings.usage.method'), value: usage.method },
    { label: t('settings.usage.organization'), value: usage.organization },
    { label: t('settings.usage.currentModel'), value: usage.model },
  ].filter((row): row is { label: string; value: string } => Boolean(row.value));
  return (
    <Card
      data-testid={'usage-card-' + usage.engine}
      title={
        <Space>
          <Typography.Text bold>{title ?? cardName(usage)}</Typography.Text>
          <Tag color={usage.loggedIn ? 'green' : 'gray'}>
            {usage.loggedIn ? t('settings.usage.loggedIn') : t('settings.usage.loggedOut')}
          </Tag>
        </Space>
      }
      extra={
        <Space size={8}>
          <Typography.Text type='secondary' className='text-12px'>
            {t('settings.usage.checkedAt', { time: formatTime(usage.checkedAt) })}
          </Typography.Text>
          {actions}
        </Space>
      }
    >
      <Space direction='vertical' className='w-full' size={16}>
        {account.length > 0 && (
          <div className='flex flex-col gap-6px'>
            {account.map((row) => (
              <div key={row.label} className='flex gap-12px min-w-0'>
                <Typography.Text type='secondary' className='w-96px shrink-0'>
                  {row.label}
                </Typography.Text>
                <Typography.Text className='break-all'>{row.value}</Typography.Text>
              </div>
            ))}
          </div>
        )}
        {!usage.loggedIn && !usage.error && (
          <Alert
            type='info'
            content={
              usage.engine === 'gemini' || usage.engine === 'cursor'
                ? t('settings.usage.loginHint', {
                    command: usage.engine === 'cursor' ? CURSOR_LOGIN_COMMAND : GEMINI_LOGIN_COMMAND,
                  })
                : t('settings.usage.loginButtonHint')
            }
          />
        )}
        {usage.error && <Alert type='warning' content={t('settings.usage.failed', { reason: usage.error })} />}
        {usage.loggedIn && (
          <div className='flex flex-col gap-12px'>
            <Typography.Text bold>{t('settings.usage.limits')}</Typography.Text>
            {usage.windows.length ? (
              usage.windows.map((row, index) => <WindowRow key={row.kind + row.label + index} window={row} />)
            ) : (
              <Typography.Text type='secondary' data-testid='usage-no-limits'>
                {usage.limitsOnWeb
                  ? t('settings.usage.webOnly', { site: usage.limitsOnWeb })
                  : usage.limitsInteractiveOnly
                    ? t('settings.usage.interactiveOnly')
                    : t('settings.usage.noLimits')}
              </Typography.Text>
            )}
            {usage.credits && (
              <div className='flex items-center justify-between'>
                <Typography.Text>{t('settings.usage.credits')}</Typography.Text>
                <Typography.Text data-testid='usage-credits'>
                  {usage.credits.unlimited
                    ? t('settings.usage.unlimited')
                    : Number(usage.credits.balance).toLocaleString()}
                </Typography.Text>
              </div>
            )}
          </div>
        )}
      </Space>
    </Card>
  );
}

/** Settings page: who is signed in to each CLI and how much of its subscription limits are used. */
const UsageSettings: React.FC = () => {
  const { t } = useTranslation();
  const isPageMode = useSettingsViewMode() === 'page';
  const { data, isLoading, mutate } = useSWR(USAGE_SWR_KEY, () => fetchUsage(), { refreshInterval: USAGE_POLL_MS });
  const [refreshing, setRefreshing] = useState(false);
  /** Bumped by "refresh" so the extra accounts re-read their usage too. */
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    setRefreshKey((key) => key + 1);
    try {
      await mutate(await fetchUsage(true), { revalidate: false });
    } catch (cause) {
      Message.error(t('settings.usage.failed', { reason: (cause as Error).message }));
    } finally {
      setRefreshing(false);
    }
  };
  return (
    <SettingsPageWrapper>
      <WorkbarnScrollArea className='flex-1 min-h-0 pb-16px' disableOverflow={isPageMode}>
        <Space direction='vertical' className='w-full' size={16} data-testid='usage-settings'>
          <div className='flex items-start justify-between gap-12px'>
            <div className='flex flex-col gap-4px'>
              <Typography.Title heading={5} className='!m-0'>
                {t('settings.usage.title')}
              </Typography.Title>
              <Typography.Text type='secondary'>{t('settings.usage.description')}</Typography.Text>
            </div>
            <Button
              icon={<Refresh />}
              loading={refreshing}
              disabled={isLoading}
              onClick={() => void refresh()}
              data-testid='usage-refresh'
            >
              {t('settings.usage.refresh')}
            </Button>
          </div>
          {isLoading && <Spin tip={t('settings.usage.loading')} className='w-full py-32px' />}
          {data &&
            (['claude', 'codex'] as const).map((engine) => (
              <Space key={engine} direction='vertical' className='w-full' size={12}>
                <UsageCard
                  usage={data[engine]}
                  title={t('update.workbarn.accountMain', { name: NAMES[engine] })}
                  actions={<MainLoginButton engine={engine} />}
                />
                <CliAccountsSection
                  engine={engine}
                  title={NAMES[engine]}
                  refreshKey={refreshKey}
                  pollMs={USAGE_POLL_MS}
                  renderUsage={(usage, title, actions) => <UsageCard usage={usage} title={title} actions={actions} />}
                />
              </Space>
            ))}
          {data?.cursor && <UsageCard usage={data.cursor} />}
          {data?.gemini && <UsageCard usage={data.gemini} />}
        </Space>
      </WorkbarnScrollArea>
    </SettingsPageWrapper>
  );
};

export default UsageSettings;
