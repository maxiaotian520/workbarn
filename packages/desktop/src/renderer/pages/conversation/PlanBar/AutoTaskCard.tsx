/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { autoBrandLabel, type AutoRiskReason, type AutoTaskState, type AutoTaskView } from '@/common/platformTypes';
import { Button, Collapse, Tag } from '@arco-design/web-react';
import { Down, Right } from '@icon-park/react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  decideAutoTask,
  formatElapsed,
  isAutoTaskFinished,
  isAutoTaskWaitingForUser,
  useAutoTasks,
} from './useAutoTasks';

const STATE_COLOR: Record<AutoTaskState, string> = {
  queued: 'gray',
  running: 'arcoblue',
  done: 'green',
  failed: 'red',
  cancelled: 'gray',
  waiting_user: 'orange',
  merged: 'green',
  declined: 'gray',
};
const STATE_KEY: Record<AutoTaskState, string> = {
  queued: 'queued',
  running: 'running',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  waiting_user: 'waitingUser',
  merged: 'merged',
  declined: 'declined',
};
const REASON_KEY: Record<AutoRiskReason, string> = {
  business_data: 'businessData',
  erp: 'erp',
  database_migration: 'databaseMigration',
  folder_deleted: 'folderDeleted',
  security: 'security',
  permissions: 'permissions',
  concurrency: 'concurrency',
  large_change: 'largeChange',
  untested: 'untested',
};
/** Merge outcomes worth showing on a task that was not merged. */
const FAILED_MERGES = new Set(['tests_failed', 'conflict', 'not_mergeable']);

/** Re-renders every second while `active`, so elapsed times count up. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

const TaskHeader: React.FC<{ task: AutoTaskView; now: number }> = ({ task, now }) => {
  const { t } = useTranslation();
  const elapsed = task.startedAt ? formatElapsed((task.endedAt ?? now) - task.startedAt) : '';
  return (
    <div className='flex items-center gap-8px min-w-0 w-full text-13px' data-testid='auto-task-row'>
      <span className='truncate text-t-primary'>{task.title}</span>
      <span className='shrink-0 text-12px text-t-secondary'>
        {[
          autoBrandLabel(task.brand),
          // No model named (or the brand was switched): the worker runs on its brand's default model.
          task.model || t('conversation.autoTasks.defaultModel'),
          task.effort,
          task.switchedFrom
            ? t('conversation.autoTasks.switchedFrom', { brand: autoBrandLabel(task.switchedFrom) })
            : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
      <span className='flex-1' />
      {task.state === 'queued' && task.waitReason && (
        <span className='shrink-0 text-12px text-t-secondary'>
          {t(`conversation.autoTasks.wait.${task.waitReason}`)}
        </span>
      )}
      <Tag size='small' color={STATE_COLOR[task.state]} className='shrink-0'>
        {t(`conversation.autoTasks.state.${STATE_KEY[task.state]}`)}
      </Tag>
      {elapsed && <span className='shrink-0 w-56px text-right text-12px text-t-secondary tabular-nums'>{elapsed}</span>}
    </div>
  );
};

/**
 * A task waiting for the user: why (needs the user, or the cross-brand review asked for changes, with its findings)
 * and the "Allow merge" / "Don't merge" buttons. Only this click allows such a change; the dispatcher cannot.
 */
const PendingDecision: React.FC<{ task: AutoTaskView }> = ({ task }) => {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<'allow' | 'decline' | null>(null);
  const [failure, setFailure] = useState('');
  const pending = task.pending;
  if (!pending) return null;
  const decide = (decision: 'allow' | 'decline'): void => {
    setBusy(decision);
    setFailure('');
    decideAutoTask(task.id, decision)
      .catch((error: unknown) => setFailure(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(null));
  };
  const reasons = pending.reasons
    .map((reason) => t(`conversation.autoTasks.reason.${REASON_KEY[reason] ?? reason}`))
    .join(', ');
  return (
    <div className='px-12px py-8px border-0 border-b border-solid border-3 text-13px' data-testid='auto-task-decision'>
      <div className='text-t-primary'>
        {pending.kind === 'needs_user'
          ? t('conversation.autoTasks.decision.needsUser', { title: task.title })
          : t('conversation.autoTasks.decision.reviewChanges', { title: task.title })}
      </div>
      {reasons && (
        <div className='text-12px text-t-secondary'>{t('conversation.autoTasks.decision.reasons', { reasons })}</div>
      )}
      {pending.findings && (
        <div className='mt-4px whitespace-pre-wrap break-words text-12px text-t-secondary max-h-120px overflow-y-auto'>
          {pending.findings}
        </div>
      )}
      <div className='flex items-center gap-8px mt-6px'>
        <Button
          type='primary'
          size='mini'
          loading={busy === 'allow'}
          disabled={busy !== null}
          onClick={() => decide('allow')}
        >
          {t('conversation.autoTasks.decision.allow')}
        </Button>
        <Button size='mini' loading={busy === 'decline'} disabled={busy !== null} onClick={() => decide('decline')}>
          {t('conversation.autoTasks.decision.decline')}
        </Button>
      </div>
      {failure && (
        <div className='mt-4px text-12px text-danger'>
          {t('conversation.autoTasks.decision.failed', { message: failure })}
        </div>
      )}
    </div>
  );
};

/**
 * Auto agent phase 2 progress card (design §2, §4.6): the worker tasks dispatched from this conversation — title,
 * brand · model, state and elapsed time, each row expandable to the worker's answer, and the "Allow merge" / "Don't
 * merge" decision of tasks waiting for the user. Open while tasks run or wait for the user; it folds itself once all
 * of them are finished. Renders nothing when the conversation dispatched no tasks.
 */
const AutoTaskCard: React.FC<{ rootId?: string }> = ({ rootId }) => {
  const { t } = useTranslation();
  const tasks = useAutoTasks(rootId);
  const active = useMemo(() => tasks.filter((task) => !isAutoTaskFinished(task)).length, [tasks]);
  const waiting = useMemo(() => tasks.filter(isAutoTaskWaitingForUser), [tasks]);
  const [open, setOpen] = useState(true);
  const wasActive = useRef<boolean | null>(null);
  const hasTasks = tasks.length > 0;
  // Open while something runs; fold once everything is finished (and start folded when it already is).
  useEffect(() => {
    if (!hasTasks) {
      wasActive.current = null;
      return;
    }
    const running = active > 0 || waiting.length > 0;
    if (wasActive.current !== running) setOpen(running);
    wasActive.current = running;
  }, [active, waiting.length, hasTasks]);
  const now = useNow(active > 0);

  if (!tasks.length) return null;
  const finished = tasks.length - active;
  return (
    <div className='shrink-0 px-20px pt-8px' data-testid='auto-task-card'>
      <div className='rd-8px border border-solid border-3 bg-1 overflow-hidden'>
        <div className='flex items-center gap-8px px-8px py-4px'>
          <Button
            type='text'
            size='mini'
            icon={open ? <Down size={14} /> : <Right size={14} />}
            aria-expanded={open}
            aria-label={open ? t('conversation.autoTasks.collapse') : t('conversation.autoTasks.expand')}
            onClick={() => setOpen((value) => !value)}
          />
          <span className='text-13px text-t-primary'>
            {active > 0
              ? t('conversation.autoTasks.inProgress', { count: active })
              : waiting.length > 0
                ? t('conversation.autoTasks.waitingDecision', { count: waiting.length })
                : t('conversation.autoTasks.finished', { count: tasks.length })}
          </span>
          <span className='text-12px text-t-secondary'>
            {t('conversation.autoTasks.doneCount', { done: finished, total: tasks.length })}
          </span>
        </div>
        {open && (
          <div className='overflow-y-auto overscroll-contain' style={{ maxHeight: 'min(32vh, 280px)' }}>
            {waiting.map((task) => (
              <PendingDecision key={task.id} task={task} />
            ))}
            <Collapse bordered={false} expandIconPosition='left'>
              {tasks.map((task) => (
                <Collapse.Item key={task.id} name={task.id} header={<TaskHeader task={task} now={now} />}>
                  <div className='whitespace-pre-wrap break-words text-13px text-t-secondary max-h-240px overflow-y-auto'>
                    {task.result || (task.error ? '' : t('conversation.autoTasks.noAnswer'))}
                    {task.error && (
                      <div className='text-danger'>{t('conversation.autoTasks.error', { message: task.error })}</div>
                    )}
                    {task.merge && FAILED_MERGES.has(task.merge.status) && task.state !== 'declined' && (
                      <div className='text-warning'>
                        {t('conversation.autoTasks.mergeFailed', { message: task.merge.message })}
                      </div>
                    )}
                  </div>
                </Collapse.Item>
              ))}
            </Collapse>
          </div>
        )}
      </div>
    </div>
  );
};

export default AutoTaskCard;
