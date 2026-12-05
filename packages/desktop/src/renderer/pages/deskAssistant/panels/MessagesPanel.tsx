import React from 'react';
import { useTranslation } from 'react-i18next';
import type { DeskAssistantState, DeskOpenTarget, InboxMessage, InboxReminder } from '@/common/platformTypes';
import { senderName } from '@/common/utils/senderName';
import { timeAgo } from '../deskFormat';
import { readOp, type DeskActions } from '../hooks/useDeskActions';
import { reminderItemId, type DeskCommands } from '../hooks/useDeskCommands';
import type { DeskCompose } from '../hooks/useDeskCompose';
import DeskRow, { Instruction } from './DeskRow';
import { AsyncPanelButton, Empty, Group, PanelButton, Skeleton, Status, Summary } from './parts';
import { commandStatusLine, opStatusLine } from './statusText';
import styles from '../DeskAssistant.module.css';

/** Product names of the message sources; not translated. */
const PROVIDER_LABEL: Record<InboxReminder['provider'], string> = {
  gmail: 'Gmail',
  outlook: 'Outlook',
  teams: 'Teams',
  whatsapp: 'WhatsApp',
};

const source = (from: string, provider: InboxReminder['provider']): string =>
  [senderName(from), PROVIDER_LABEL[provider]].filter(Boolean).join(' · ');

type MessagesPanelProps = {
  state: DeskAssistantState;
  /** The state was read at least once. */
  loaded: boolean;
  commands: DeskCommands;
  actions: DeskActions;
  compose: DeskCompose;
  now: number;
  onOpen: (target: DeskOpenTarget) => void;
  /** 「不用回」: no reply is needed, so the reminder leaves the list and is not repeated. */
  onDismissReminder: (reminder: InboxReminder) => Promise<unknown>;
};

/**
 * The messages panel: the messages that await a reply (draft a reply through the message's assistant, or say that
 * none is needed), then the newest unread messages (mark as read). A double-click opens the message.
 */
const MessagesPanel: React.FC<MessagesPanelProps> = ({
  state,
  loaded,
  commands,
  actions,
  compose,
  now,
  onOpen,
  onDismissReminder,
}) => {
  const { t } = useTranslation();
  if (!loaded) return <Skeleton />;
  const unread = state.unread ?? [];

  const reminderRow = (reminder: InboxReminder): React.ReactElement => {
    const id = reminderItemId(reminder.key);
    const status = commands.statuses[id];
    const open = compose.openId === id;
    return (
      <DeskRow
        key={id}
        testId={`desk-item-${id}`}
        title={reminder.subject || senderName(reminder.from)}
        time={timeAgo(reminder.since, now, t)}
        sub={source(reminder.from, reminder.provider)}
        detail={reminder.reason}
        onOpen={() => onOpen({ kind: 'message', key: reminder.key })}
        actions={
          <>
            <PanelButton
              variant={open ? 'main' : 'default'}
              aria-expanded={open}
              onClick={() => compose.toggle(id)}
              data-testid={`desk-compose-${id}`}
            >
              {t('desk.actions.draft')}
            </PanelButton>
            <AsyncPanelButton
              variant='ghost'
              className={styles.reveal}
              onRun={() => onDismissReminder(reminder)}
              data-testid={`desk-dismiss-${id}`}
            >
              {t('desk.messages.noReply')}
            </AsyncPanelButton>
          </>
        }
      >
        <Instruction
          id={id}
          compose={compose}
          status={status}
          line={commandStatusLine(status, t)}
          onSend={(text) => commands.sendToReminder(reminder, text)}
          placeholder={t('desk.messages.placeholder')}
          sendLabel={t('desk.actions.sendToAi')}
        />
      </DeskRow>
    );
  };

  const unreadRow = (message: InboxMessage): React.ReactElement => {
    const op = actions.ops[readOp(message.key)];
    return (
      <DeskRow
        key={message.key}
        testId={`desk-unread-${message.key}`}
        title={message.subject || senderName(message.from)}
        time={timeAgo(message.receivedAt, now, t)}
        sub={source(message.from, message.provider)}
        onOpen={() => onOpen({ kind: 'message', key: message.key })}
        actions={
          <PanelButton
            variant='ghost'
            loading={op?.phase === 'running'}
            onClick={() => void actions.markRead(message.key)}
            data-testid={`desk-unread-read-${message.key}`}
          >
            {t('desk.unread.markRead')}
          </PanelButton>
        }
      >
        <Status
          line={op?.phase === 'failed' ? opStatusLine(op, t) : undefined}
          testId={`desk-op-${readOp(message.key)}`}
        />
      </DeskRow>
    );
  };

  return (
    <>
      <Summary
        left={t('desk.summary.toReply', { count: state.reminders.length })}
        right={t('desk.summary.unread', { count: state.unreadCount })}
        onOpen={() => onOpen({ kind: 'inbox' })}
      />
      <div role='list'>{state.reminders.map(reminderRow)}</div>
      {!state.reminders.length && !unread.length ? <Empty text={t('desk.empty.messages')} /> : null}
      {unread.length ? (
        <>
          <Group title={t('desk.groups.unread')} />
          <div role='list'>{unread.map(unreadRow)}</div>
        </>
      ) : null}
    </>
  );
};

export default MessagesPanel;
