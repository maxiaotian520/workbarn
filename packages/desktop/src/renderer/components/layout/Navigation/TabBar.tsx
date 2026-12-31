import React, { useMemo } from 'react';
import { Tabs } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import { ipcBridge } from '@/common';
import { threadPartIds } from '@/renderer/components/agentThread/agentThread';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';
import BackgroundActivityButton, {
  ActivityDot,
  TAB_ACTIVITY_DOT_CLASS,
} from './BackgroundActivity/BackgroundActivityButton';
import {
  activityLevel,
  useBackgroundActivity,
  type ActivityLevel,
  type ActivityRow,
} from './BackgroundActivity/useBackgroundActivity';
import UpdateReadyButton from './UpdateReadyButton';
import styles from './TabBar.module.css';
import type { InstalledApp } from '@/common/platformTypes';
import { appIdOfPath, APPS_LIST_KEY, type AppTab } from './tabModel';

type Props = {
  tabs: AppTab[];
  activeKey: string | null;
  onSelect: (tab: AppTab) => void;
  onClose: (key: string) => void;
};

const STATIC_LABELS: Record<string, string> = {
  '/guid': 'conversation.welcome.newConversation',
  '/apps': 'update.apps.title',
  '/inbox': 'update.inbox.title',
  '/intelligence': 'intelligence.title',
  '/workspace': 'update.workbarn.workspace',
  '/updates': 'update.workbarn.title',
  '/improvements': 'update.workbarn.selfImprovement',
  '/assistants': 'settings.assistants',
  '/scheduled': 'cron.scheduledTasks',
};

const LEVELS: ActivityLevel[] = ['alert', 'waiting', 'running'];

/** Human label for a tab: conversation/team names from the shared SWR cache, module titles otherwise. */
function TabTitle({ tab, activity }: { tab: AppTab; activity: Map<string, ActivityRow> }): React.ReactElement {
  const { t } = useTranslation();
  const pathname = tab.location.pathname;
  const conversationId = pathname.startsWith('/conversation/') ? pathname.slice('/conversation/'.length) : null;
  const teamId = pathname.startsWith('/team/') ? pathname.slice('/team/'.length) : null;
  const appId = appIdOfPath(pathname);
  const { data: conversation } = useSWR(conversationId ? `conversation/${conversationId}` : null, () =>
    getConversationOrNull(conversationId!)
  );
  const { data: team } = useSWR(teamId ? `team/${teamId}` : null, () => ipcBridge.team.get.invoke({ id: teamId! }));
  // The app list page keeps this list current; a tab opened straight onto an app reads it once.
  const { data: apps } = useSWR(
    appId ? APPS_LIST_KEY : null,
    async () => ((await window.workbarnAPI?.request('appsList')) as InstalledApp[] | undefined) ?? []
  );
  let label: string;
  if (conversationId) label = conversation?.name || t('conversation.welcome.newConversation');
  else if (teamId) label = team?.name || t('team.sider.title');
  else if (appId) label = apps?.find((app) => app.id === appId)?.name || t('update.apps.title');
  else if (tab.key === 'settings')
    label = pathname.startsWith('/settings/tools') ? t('update.workbarn.connections') : t('settings.title');
  else if (pathname.startsWith('/scheduled')) label = t('cron.scheduledTasks');
  else label = STATIC_LABELS[pathname] ? t(STATIC_LABELS[pathname] as 'settings.title') : pathname;
  // A conversation continued by another agent is busy under the id of the part that answers, not its own.
  const partIds = conversationId ? (conversation ? threadPartIds(conversation) : [conversationId]) : [];
  const busy = new Set(
    partIds
      .map((id) => activity.get(id))
      .filter((row): row is ActivityRow => Boolean(row))
      .map(activityLevel)
  );
  const level = LEVELS.find((candidate) => busy.has(candidate));
  return (
    <>
      {level && <ActivityDot level={level} className={TAB_ACTIVITY_DOT_CLASS} />}
      <span className={styles.title} title={label}>
        {label}
      </span>
    </>
  );
}

/** Strip of open pages above the main content; the content itself is rendered by TabbedOutlet. */
export default function TabBar({ tabs, activeKey, onSelect, onClose }: Props): React.ReactElement | null {
  const rows = useBackgroundActivity();
  const activity = useMemo(() => new Map(rows.map((row) => [row.conversationId, row])), [rows]);
  if (!tabs.length) return null;
  return (
    <Tabs
      className={styles.bar}
      data-testid='app-tabs'
      type='card-gutter'
      size='small'
      editable
      showAddButton={false}
      activeTab={activeKey ?? ''}
      onChange={(key) => {
        const tab = tabs.find((row) => row.key === key);
        if (tab) onSelect(tab);
      }}
      onDeleteTab={onClose}
      extra={
        <div className='flex items-center'>
          <UpdateReadyButton busy={rows.length} />
          <BackgroundActivityButton rows={rows} />
        </div>
      }
    >
      {tabs.map((tab) => (
        <Tabs.TabPane key={tab.key} title={<TabTitle tab={tab} activity={activity} />} />
      ))}
    </Tabs>
  );
}
