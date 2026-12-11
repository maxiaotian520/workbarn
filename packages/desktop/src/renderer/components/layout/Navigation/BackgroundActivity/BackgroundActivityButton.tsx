import React, { useState } from 'react';
import { Badge, Button, Popover } from '@arco-design/web-react';
import { Electrocardiogram } from '@icon-park/react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import useSWR from 'swr';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';
import styles from './BackgroundActivity.module.css';
import BackgroundStepList, { useElapsedText, useNow } from './BackgroundStepList';
import { formatSetting } from '@/renderer/pages/conversation/Messages/acp/turnSettings';
import { useLatestTurnSetting } from '@/renderer/pages/conversation/Messages/acp/useTurnSettings';
import { activityLevel, type ActivityLevel, type ActivityRow } from './useBackgroundActivity';

/** The small mark that says a conversation is busy: pulsing while it works, still when it needs the user. */
export function ActivityDot({ level, className }: { level: ActivityLevel; className?: string }): React.ReactElement {
  return (
    <span
      data-activity-level={level}
      className={classNames(
        styles.dot,
        level === 'waiting' && styles.dotWaiting,
        level === 'alert' && styles.dotAlert,
        className
      )}
    />
  );
}

/** Class for the mark when it sits before a tab title. */
export const TAB_ACTIVITY_DOT_CLASS = styles.tabDot;

function ActivityRowView({
  row,
  now,
  onOpen,
}: {
  row: ActivityRow;
  now: number;
  onOpen: (conversationId: string) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  // Same cache entry the tab titles use, so an open conversation costs no extra request.
  const { data: conversation } = useSWR(`conversation/${row.conversationId}`, () =>
    getConversationOrNull(row.conversationId)
  );
  const elapsed = useElapsedText()(row.since, now);
  const setting = useLatestTurnSetting(row.generating ? row.conversationId : undefined);
  const details: string[] = [];
  if (row.generating) details.push(t('conversation.backgroundActivity.answering'));
  // The model and effort of the turn being answered.
  if (row.generating && setting) details.push(formatSetting(setting));
  if (row.waitingConfirmation) details.push(t('conversation.backgroundActivity.waitingConfirmation'));
  if (row.backgroundSteps.length > 0) {
    details.push(t('conversation.backgroundActivity.backgroundSteps', { n: row.backgroundSteps.length }));
  }
  if (row.historyLoad && !row.historyLoad.alert) {
    details.push(t('conversation.backgroundActivity.loadingHistory', { n: row.historyLoad.perMinute }));
  }
  details.push(elapsed);
  return (
    <div
      className={styles.row}
      role='button'
      tabIndex={0}
      data-testid={`background-activity-row-${row.conversationId}`}
      onClick={() => onOpen(row.conversationId)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onOpen(row.conversationId);
      }}
    >
      <ActivityDot level={activityLevel(row)} />
      <div className={styles.rowText}>
        <div className={styles.rowTitle}>{conversation?.name || t('conversation.welcome.newConversation')}</div>
        {row.historyLoad?.alert && (
          <div className={classNames(styles.rowDetail, styles.rowDetailAlert)}>
            {t('conversation.backgroundActivity.historyAlert', { n: row.historyLoad.perMinute })}
          </div>
        )}
        <div className={styles.rowDetail}>{details.join(' · ')}</div>
      </div>
    </div>
  );
}

function ActivityPanel({
  rows,
  onOpen,
}: {
  rows: ActivityRow[];
  onOpen: (conversationId: string) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const now = useNow();
  return (
    <div className={styles.panel} data-testid='background-activity-panel'>
      <div className={styles.heading}>{t('conversation.backgroundActivity.title')}</div>
      {rows.length === 0 ? (
        <div className={styles.empty}>{t('conversation.backgroundActivity.empty')}</div>
      ) : (
        <>
          {rows.map((row) => (
            <div key={row.conversationId}>
              <ActivityRowView row={row} now={now} onOpen={onOpen} />
              {row.backgroundSteps.length > 0 && (
                <div className={styles.rowSteps}>
                  <BackgroundStepList steps={row.backgroundSteps} conversationId={row.conversationId} />
                </div>
              )}
            </div>
          ))}
          <div className={styles.hint}>{t('conversation.backgroundActivity.hint')}</div>
        </>
      )}
    </div>
  );
}

/**
 * Tab bar button listing what runs in the background: agents answering or waiting for a confirmation, sub-agents
 * and background commands, and conversations loading their history. The number is how many conversations are busy.
 */
export default function BackgroundActivityButton({ rows }: { rows: ActivityRow[] }): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const openConversation = (conversationId: string): void => {
    setOpen(false);
    // The conversation page sends app, inbox and workbench conversations on to the page they live on.
    void navigate(`/conversation/${conversationId}`);
  };
  return (
    <div className={styles.trigger}>
      <Popover
        trigger='click'
        position='br'
        // Arco stops at 350px, narrower than the panel: its content would stick out and push the window sideways.
        style={{ maxWidth: 'min(420px, 96vw)' }}
        popupVisible={open}
        onVisibleChange={setOpen}
        content={<ActivityPanel rows={rows} onOpen={openConversation} />}
      >
        <Badge count={rows.length} maxCount={99} className={styles.badge}>
          <Button
            type='text'
            size='small'
            data-testid='background-activity-button'
            aria-label={t('conversation.backgroundActivity.title')}
            title={t('conversation.backgroundActivity.title')}
            icon={<Electrocardiogram theme='outline' size='16' />}
          />
        </Badge>
      </Popover>
    </div>
  );
}
