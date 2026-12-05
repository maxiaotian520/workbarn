import React from 'react';
import { Tooltip } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import type { TaskStatus } from '@/common/platformTypes';

export const taskStatusKey = (conversationId: string): string => `workbarn.taskStatus.${conversationId}`;

const fetchStatus = async (conversationId: string): Promise<TaskStatus> =>
  window.workbarnAPI ? ((await window.workbarnAPI.request('taskStatus', { conversationId })) as TaskStatus) : null;

/** Tells the task follow-up that the user stopped this conversation: no automatic "continue" until they write again. */
export const stopTaskFollowUp = async (conversationId: string): Promise<void> => {
  await window.workbarnAPI?.request('taskStop', { conversationId });
};

/** The text shown for a task state, or null when nothing needs saying (finished, or a first reply under way). */
export function taskStatusText(status: TaskStatus, t: (key: string, options?: Record<string, unknown>) => string) {
  if (!status) return null;
  if (status.state === 'running' && status.closing) return t('conversation.taskLoop.closing');
  if (status.state === 'running' && status.autoContinues > 0)
    return t('conversation.taskLoop.following', { count: status.autoContinues, max: status.maxAutoContinues });
  if (status.state === 'waiting_user') return t('conversation.taskLoop.waitingUser');
  if (status.state === 'waiting_restart') return t('conversation.taskLoop.waitingRestart');
  if (status.state === 'waiting_later' && status.resumeAt)
    return t('conversation.taskLoop.waitingLater', {
      time: new Date(status.resumeAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    });
  if (status.state === 'closed') return t('conversation.taskLoop.closed', { max: status.maxAutoContinues });
  if (status.state === 'stopped') return t('conversation.taskLoop.stopped');
  return null;
}

/** 任务管家 state beside the send box: following up, waiting for the user / a restart / a time, or closed. */
const TaskStatusChip: React.FC<{ conversationId: string }> = ({ conversationId }) => {
  const { t } = useTranslation();
  const { data } = useSWR(taskStatusKey(conversationId), () => fetchStatus(conversationId), { refreshInterval: 4000 });
  const text = taskStatusText(data ?? null, t);
  if (!text) return null;
  return (
    <Tooltip content={t('conversation.taskLoop.hint')}>
      <span className='text-12px text-t-secondary whitespace-nowrap' data-testid='task-status'>
        {text}
      </span>
    </Tooltip>
  );
};

export default TaskStatusChip;
