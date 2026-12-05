import React from 'react';
import { Button } from '@arco-design/web-react';
import { Down } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { DeskAssistantState, DeskOpenTarget, InboxReminder } from '@/common/platformTypes';
import type { DeskActions } from './hooks/useDeskActions';
import type { DeskApps } from './hooks/useDeskApps';
import type { DeskCommands } from './hooks/useDeskCommands';
import type { DeskCompose } from './hooks/useDeskCompose';
import type { DeskCron } from './hooks/useDeskCron';
import type { DeskUsage } from './hooks/useDeskUsage';
import AppsPanel from './panels/AppsPanel';
import ConversationsPanel from './panels/ConversationsPanel';
import CronPanel from './panels/CronPanel';
import MessagesPanel from './panels/MessagesPanel';
import { keepDoubleClick } from './panels/parts';
import StatusPanel from './panels/StatusPanel';
import styles from './DeskAssistant.module.css';

export type DeskTab = 'messages' | 'projects' | 'cron' | 'apps' | 'status';
/** The tabs in the order they are shown. `projects` is the conversations tab (its name in the interface). */
export const DESK_TABS: readonly DeskTab[] = ['messages', 'projects', 'cron', 'apps', 'status'];

type DeskPanelProps = {
  state: DeskAssistantState;
  /** The state was read at least once; before that the lists show as loading, not as empty. */
  loaded: boolean;
  tab: DeskTab;
  onTab: (tab: DeskTab) => void;
  /** The panel is on its way out (its closing animation runs). */
  closing?: boolean;
  /** The collapse button in the head. */
  onCollapse: () => void;
  commands: DeskCommands;
  /** The input boxes of the rows: which one is open, and what is typed in each. */
  compose: DeskCompose;
  /** The current time, for "5 min" and "today 18:00". */
  now: number;
  onOpen: (target: DeskOpenTarget) => void;
  onDismiss: (conversationId: string) => void;
  onDismissReminder: (reminder: InboxReminder) => Promise<unknown>;
  /** Stopping a conversation, marking a message as read, pausing the mailbox scan. */
  actions: DeskActions;
  cron: DeskCron;
  apps: DeskApps;
  usage: DeskUsage;
  /** The scrolling list, for the page to see how much room the content would like. */
  bodyRef?: React.Ref<HTMLDivElement>;
  /** A single click on a conversation row: show that conversation in the conversation window beside the panel. */
  onSelectConversation: (conversationId: string) => void;
};

/**
 * The desk assistant's panel: a head with the name and the collapse button, five text tabs of the same width, the
 * list of the chosen tab, and a foot that says how to open an item. What each tab shows is in `panels/`.
 */
const DeskPanel: React.FC<DeskPanelProps> = ({
  state,
  loaded,
  tab,
  onTab,
  closing,
  onCollapse,
  commands,
  compose,
  now,
  onOpen,
  onDismiss,
  onDismissReminder,
  actions,
  cron,
  apps,
  usage,
  bodyRef,
  onSelectConversation,
}) => {
  const { t } = useTranslation();
  // Only what waits for the user is counted on a tab; the other tabs carry no number.
  const counts: Partial<Record<DeskTab, number>> = {
    messages: state.reminders.length,
    projects: state.tasks.filter((task) => task.state === 'waiting_user').length,
  };

  return (
    <div
      className={`${styles.panel} ${closing ? styles.panelClosing : ''}`}
      role='dialog'
      aria-label={t('desk.title')}
      data-testid='desk-panel'
    >
      {/* Double-clicking the head opens the page behind the tab. */}
      <div
        className={styles.head}
        data-testid='desk-panel-head'
        onDoubleClick={() => onOpen(tab === 'messages' ? { kind: 'inbox' } : { kind: 'home' })}
      >
        <span className={styles.headTitle}>{t('desk.title')}</span>
        <Button
          className={styles.iconButton}
          type='text'
          size='mini'
          icon={<Down theme='outline' size='16' strokeWidth={3} />}
          aria-label={t('desk.collapse')}
          data-testid='desk-collapse'
          onClick={onCollapse}
          onDoubleClick={keepDoubleClick}
        />
      </div>
      <div className={styles.tabs} role='tablist'>
        {DESK_TABS.map((name) => (
          <Button
            key={name}
            className={`${styles.tab} ${name === tab ? styles.tabOn : ''}`}
            type='text'
            size='mini'
            role='tab'
            aria-selected={name === tab}
            data-testid={`desk-tab-${name}`}
            onClick={() => onTab(name)}
          >
            {t(`desk.tabs.${name}`)}
            {counts[name] ? (
              <span className={styles.tabCount} data-testid={`desk-count-${name}`}>
                {counts[name]}
              </span>
            ) : null}
          </Button>
        ))}
      </div>
      {/* `key`: a new tab fades in. */}
      <div key={tab} ref={bodyRef} className={styles.body} role='tabpanel' data-testid={`desk-list-${tab}`}>
        {tab === 'messages' ? (
          <MessagesPanel
            state={state}
            loaded={loaded}
            commands={commands}
            actions={actions}
            compose={compose}
            now={now}
            onOpen={onOpen}
            onDismissReminder={onDismissReminder}
          />
        ) : null}
        {tab === 'projects' ? (
          <ConversationsPanel
            tasks={state.tasks}
            loaded={loaded}
            commands={commands}
            compose={compose}
            now={now}
            onOpen={onOpen}
            onDismiss={onDismiss}
            onSelect={onSelectConversation}
            openConversationId={state.openConversationId}
          />
        ) : null}
        {tab === 'cron' ? <CronPanel cron={cron} now={now} onOpen={onOpen} /> : null}
        {tab === 'apps' ? <AppsPanel apps={apps} onOpen={onOpen} /> : null}
        {tab === 'status' ? (
          <StatusPanel
            running={state.tasks.filter((task) => task.state === 'running')}
            loaded={loaded}
            actions={actions}
            usage={usage}
            backfill={state.backfill}
            now={now}
            onOpen={onOpen}
            onSelect={onSelectConversation}
            openConversationId={state.openConversationId}
          />
        ) : null}
      </div>
      {/* The status tab has no rows to open in bulk; it carries no foot. */}
      {tab === 'status' ? null : <div className={styles.foot}>{t('desk.hint')}</div>}
    </div>
  );
};

export default DeskPanel;
