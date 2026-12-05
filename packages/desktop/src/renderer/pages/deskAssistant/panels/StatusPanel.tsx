import React from 'react';
import { useTranslation } from 'react-i18next';
import type { DeskOpenTarget, DeskTaskItem, InboxBackfillState } from '@/common/platformTypes';
import { runningFor, usageTone } from '../deskFormat';
import type { DeskUsageAccount } from '../deskModulesApi';
import { BACKFILL_OP, stopOp, type DeskActions } from '../hooks/useDeskActions';
import type { DeskUsage } from '../hooks/useDeskUsage';
import DeskRow from './DeskRow';
import { Bar, Empty, Group, LoadError, PanelButton, Skeleton, Status } from './parts';
import { opStatusLine, usageBarLine } from './statusText';
import styles from '../DeskAssistant.module.css';

const ENGINE_NAME: Record<string, string> = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

type StatusPanelProps = {
  /** The conversations that are running now. */
  running: DeskTaskItem[];
  /** The state was read at least once. */
  loaded: boolean;
  actions: DeskActions;
  usage: DeskUsage;
  backfill?: InboxBackfillState;
  now: number;
  onOpen: (target: DeskOpenTarget) => void;
  /** A single click on a running conversation: show it in the conversation window beside the panel. */
  onSelect: (conversationId: string) => void;
  /** The conversation shown in the conversation window; its row is marked. */
  openConversationId?: string;
};

/**
 * The status panel: the conversations that are running (with 「停止」), the usage of every CLI login as thin bars,
 * and the first tidy-up of the mailboxes while it is going on.
 */
const StatusPanel: React.FC<StatusPanelProps> = ({
  running,
  loaded,
  actions,
  usage,
  backfill,
  now,
  onOpen,
  onSelect,
  openConversationId,
}) => {
  const { t } = useTranslation();

  const runningRow = (task: DeskTaskItem): React.ReactElement => {
    const op = actions.ops[stopOp(task.conversationId)];
    const id = `task:${task.conversationId}`;
    return (
      <DeskRow
        key={id}
        testId={`desk-item-${id}`}
        title={task.title || t('desk.task.untitled')}
        time={runningFor(task.since, now, t)}
        sub={task.project}
        onOpen={() => onOpen({ kind: 'conversation', conversationId: task.conversationId })}
        onSelect={() => onSelect(task.conversationId)}
        selected={task.conversationId === openConversationId}
        headActions={
          <PanelButton
            loading={op?.phase === 'running'}
            onClick={() => void actions.stopTask(task.conversationId)}
            data-testid={`desk-stop-${id}`}
          >
            {t('desk.running.stop')}
          </PanelButton>
        }
      >
        <Status
          line={op?.phase === 'running' ? undefined : opStatusLine(op, t, 'desk.running.stopped')}
          testId={`desk-status-${id}`}
        />
      </DeskRow>
    );
  };

  const usageRows = (account: DeskUsageAccount): React.ReactNode => {
    const name = [ENGINE_NAME[account.engine] ?? account.engine, account.name].filter(Boolean).join(' · ');
    const note = account.error || (!account.loggedIn ? t('settings.usage.loggedOut') : '');
    return (
      <div key={account.id} className={styles.row} role='listitem' data-testid={`desk-usage-${account.id}`}>
        {account.bars.length ? (
          account.bars.map((bar, index) => (
            <div
              key={`${bar.kind}-${bar.model ?? ''}-${index}`}
              className={styles.usage}
              data-testid={`desk-usage-bar-${account.id}-${index}`}
            >
              <div className={styles.line}>
                {/* The name once per login; further limits of the same login line up under it. */}
                <span className={styles.usageName} title={name}>
                  {index === 0 ? name : ''}
                </span>
                <Bar
                  percent={bar.usedPercent}
                  tone={usageTone(bar.usedPercent)}
                  label={`${name} ${usageBarLine(bar, now, t)}`}
                />
                <span className={styles.percent}>{bar.usedPercent}%</span>
              </div>
              <div className={styles.line}>
                <span className={`${styles.sub} ${styles.usageNote}`}>{usageBarLine(bar, now, t)}</span>
              </div>
            </div>
          ))
        ) : (
          <div className={styles.line}>
            <span className={styles.usageName} title={name}>
              {name}
            </span>
            <span className={styles.sub}>{note || t('settings.usage.noLimits')}</span>
          </div>
        )}
        {account.bars.length && note ? (
          <div className={styles.line}>
            <span className={`${styles.sub} ${styles.usageNote}`}>{note}</span>
          </div>
        ) : null}
      </div>
    );
  };

  // The oldest of the numbers shown. Gemini's account comes from local files, read anew every time.
  const checkedAt = usage.accounts
    .filter((account) => account.engine !== 'gemini' && account.bars.length)
    .map((account) => Date.parse(account.checkedAt ?? ''))
    .filter((time) => Number.isFinite(time))
    .toSorted((a, b) => a - b)[0];
  const checkedText =
    checkedAt === undefined
      ? ''
      : now - checkedAt < 12 * 3_600_000
        ? new Date(checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : new Date(checkedAt).toLocaleString();

  const scanning = backfill && (backfill.running || backfill.paused || backfill.error);
  const backfillOp = actions.ops[BACKFILL_OP];

  return (
    <>
      <Group title={t('desk.groups.running')} />
      {!loaded ? <Skeleton /> : null}
      {loaded && running.length ? <div role='list'>{running.map(runningRow)}</div> : null}
      {loaded && !running.length ? <Empty text={t('desk.empty.status')} /> : null}

      <Group
        title={t('desk.groups.usage')}
        action={
          <PanelButton
            variant='ghost'
            loading={usage.loading && usage.accounts.length > 0}
            onClick={() => void usage.refresh()}
            data-testid='desk-usage-refresh'
          >
            {t('settings.usage.refresh')}
          </PanelButton>
        }
      />
      {usage.error ? <LoadError id='usage' reason={usage.error} onRetry={() => void usage.refresh()} /> : null}
      {usage.loading && !usage.accounts.length && !usage.error ? <Skeleton /> : null}
      <div role='list' data-testid='desk-usage'>
        {usage.accounts.map(usageRows)}
      </div>
      {checkedText ? (
        <div className={styles.line}>
          <span className={styles.sub} data-testid='desk-usage-checked'>
            {t('settings.usage.checkedAt', { time: checkedText })}
          </span>
        </div>
      ) : null}

      {scanning ? (
        <>
          <Group title={t('desk.groups.backfill')} />
          <div className={styles.row} data-testid='desk-backfill'>
            <div className={styles.line}>
              <Bar
                percent={backfill.total > 0 ? (backfill.done / backfill.total) * 100 : 0}
                label={t('desk.groups.backfill')}
              />
              <span className={styles.count} data-testid='desk-backfill-progress'>
                {backfill.total > 0
                  ? t('desk.backfill.progress', { done: backfill.done, total: backfill.total })
                  : t('desk.backfill.preparing')}
              </span>
              {backfill.running || backfill.paused ? (
                <PanelButton
                  loading={backfillOp?.phase === 'running'}
                  onClick={() => void actions.pauseBackfill(!backfill.paused)}
                  data-testid='desk-backfill-toggle'
                >
                  {t(backfill.paused ? 'desk.backfill.resume' : 'desk.backfill.pause')}
                </PanelButton>
              ) : null}
            </div>
            {backfill.paused ? (
              <div className={styles.line}>
                <span className={styles.sub}>{t('desk.backfill.paused')}</span>
              </div>
            ) : null}
            <Status
              line={
                backfill.error
                  ? { text: t('desk.backfill.error', { reason: backfill.error }), tone: 'error' }
                  : backfillOp?.phase === 'failed'
                    ? opStatusLine(backfillOp, t)
                    : undefined
              }
              testId={`desk-op-${BACKFILL_OP}`}
            />
          </div>
        </>
      ) : null}
    </>
  );
};

export default StatusPanel;
