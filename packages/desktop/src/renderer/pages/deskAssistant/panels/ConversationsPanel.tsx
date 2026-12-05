import React from 'react';
import { useTranslation } from 'react-i18next';
import type { DeskOpenTarget, DeskTaskItem } from '@/common/platformTypes';
import { timeAgo } from '../deskFormat';
import { taskItemId, type DeskCommands } from '../hooks/useDeskCommands';
import type { DeskCompose } from '../hooks/useDeskCompose';
import DeskRow, { Instruction } from './DeskRow';
import { Empty, Group, PanelButton, Skeleton } from './parts';
import { commandStatusLine, panelTasks } from './statusText';
import styles from '../DeskAssistant.module.css';

type ConversationsPanelProps = {
  tasks: DeskTaskItem[];
  /** The state was read at least once. */
  loaded: boolean;
  commands: DeskCommands;
  compose: DeskCompose;
  now: number;
  onOpen: (target: DeskOpenTarget) => void;
  /** 「移除」: takes the conversation off the list until its task changes again. */
  onDismiss: (conversationId: string) => void;
  /** A single click on a row: show the conversation in the conversation window beside the panel. */
  onSelect: (conversationId: string) => void;
  /** The conversation shown in the conversation window; its row is marked. */
  openConversationId?: string;
};

/**
 * The conversations panel: those that wait for the user first, then those that just finished. 「继续」 opens an
 * input whose text becomes the user's next message there; a click shows the conversation in the conversation
 * window beside the panel, a double-click opens it in the main window.
 */
const ConversationsPanel: React.FC<ConversationsPanelProps> = ({
  tasks,
  loaded,
  commands,
  compose,
  now,
  onOpen,
  onDismiss,
  onSelect,
  openConversationId,
}) => {
  const { t } = useTranslation();
  if (!loaded) return <Skeleton />;
  const { working, waiting, done } = panelTasks(tasks, commands.statuses, openConversationId);

  const row = (task: DeskTaskItem): React.ReactElement => {
    const id = taskItemId(task.conversationId);
    const status = commands.statuses[id];
    const open = compose.openId === id;
    return (
      <DeskRow
        key={id}
        testId={`desk-item-${id}`}
        title={task.title || t('desk.task.untitled')}
        time={timeAgo(task.since, now, t)}
        sub={task.project}
        detail={task.snippet}
        onOpen={() => onOpen({ kind: 'conversation', conversationId: task.conversationId })}
        onSelect={() => onSelect(task.conversationId)}
        selected={task.conversationId === openConversationId}
        actions={
          <>
            <PanelButton
              variant={open ? 'main' : 'default'}
              aria-expanded={open}
              onClick={() => compose.toggle(id)}
              data-testid={`desk-compose-${id}`}
            >
              {t('desk.actions.continue')}
            </PanelButton>
            {task.state === 'running' ? null : (
              <PanelButton
                variant='ghost'
                // A finished conversation shows it at once; one that still waits only under the pointer.
                className={task.state === 'done' ? undefined : styles.reveal}
                onClick={() => onDismiss(task.conversationId)}
                data-testid={`desk-dismiss-${id}`}
              >
                {t('desk.actions.remove')}
              </PanelButton>
            )}
          </>
        }
      >
        <Instruction
          id={id}
          compose={compose}
          status={status}
          line={commandStatusLine(status, t, task)}
          onSend={(text) => commands.sendToTask(task.conversationId, text)}
          placeholder={t('desk.task.placeholder')}
          sendLabel={t('desk.send')}
        />
      </DeskRow>
    );
  };

  const group = (name: 'working' | 'waiting' | 'done', rows: DeskTaskItem[]): React.ReactNode =>
    rows.length ? (
      <React.Fragment key={name}>
        <Group title={t(`desk.groups.${name}`)} />
        <div role='list' data-testid={`desk-group-${name}`}>
          {rows.map(row)}
        </div>
      </React.Fragment>
    ) : null;

  if (!working.length && !waiting.length && !done.length) return <Empty text={t('desk.empty.projects')} />;
  return (
    <>
      {group('working', working)}
      {group('waiting', waiting)}
      {group('done', done)}
    </>
  );
};

export default ConversationsPanel;
