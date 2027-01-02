import React, { useMemo } from 'react';
import { Button, Empty, Spin } from '@arco-design/web-react';
import { Plus } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import type { TChatConversation } from '@/common/config/storage';
import AcpModelSelector from '@/renderer/components/agent/AcpModelSelector';
import AcpChat from '@renderer/pages/conversation/platforms/acp/AcpChat';
import AutoTaskCard from '@renderer/pages/conversation/PlanBar/AutoTaskCard';
import { useActiveLease } from '@renderer/pages/conversation/hooks/useActiveLease';
import { getConversationOrNull } from '@renderer/pages/conversation/utils/conversationCache';
import { agentLabel } from '@renderer/pages/inbox/AssistantStart';
import AgentSwitch from '@/renderer/components/agentThread/AgentSwitch';
import AutoReasonTag from '@/renderer/components/agentThread/AutoReasonTag';
import { AUTO_AGENT_ID } from '@/renderer/components/agentThread/autoAgent';
import NextAgentSettings from '@/renderer/components/agentThread/NextAgentSettings';
import ThreadTimeline from '@/renderer/components/agentThread/ThreadTimeline';
import useAgentThread from '@/renderer/components/agentThread/useAgentThread';
import { ThreadRerunContext } from '@/renderer/components/agentThread/ThreadRerunContext';
import AccountFailover from '@/renderer/components/workspace/cliAccounts/AccountFailover';
import ConversationTeamButton from '@/renderer/components/workspace/projectMembers/ConversationTeamButton';
import { useConversationTeam } from '@renderer/pages/team/groupChat/conversationTeam';
import { TempChatContext } from '@renderer/pages/conversation/components/TempChatSwitch';
import { StrongSearchRootContext } from '@renderer/pages/conversation/components/StrongSearchSwitch';
import EmbeddedTeam from './EmbeddedTeam';
import styles from './EmbeddedChat.module.css';

type ConversationExtra = { workspace?: string; current_model_id?: string; backend?: string };

/** SWR key of one embedded conversation (shared, so a page and its header tools load it once). */
export const embeddedConversationKey = (id: string): [string, string] => ['workbarn.embedded.chat', id];

export type EmbeddedConversationProps = {
  id: string;
  /** Root test id; the agent name gets `<testId>-agent`. */
  testId: string;
  newLabel: string;
  missingLabel: string;
  onNew: () => void;
  /** Shown at the right of the header, before 「新对话」 (e.g. history, revert). */
  actions?: (conversation: TChatConversation) => React.ReactNode;
  /**
   * Lets the conversation gain teammates (「添加成员」) and continue here as a group chat, as in the chat window.
   * `context` is hidden text every member receives first, e.g. the page's working rules.
   */
  teamChat?: { context?: (conversation: TChatConversation) => string | undefined };
};

/** 「添加成员」 in the header of a conversation that can gain teammates. */
type AddMembers = { context?: string; onJoined: () => void };

function Loaded({
  conversation,
  testId,
  newLabel,
  onNew,
  actions,
  addMembers,
}: Omit<EmbeddedConversationProps, 'id' | 'missingLabel' | 'teamChat'> & {
  conversation: TChatConversation;
  addMembers?: AddMembers;
}): React.ReactElement {
  const { t } = useTranslation();
  // After an agent switch the conversation continues in its newest part; page tools keep working on the root.
  const thread = useAgentThread(conversation);
  const active = thread.last?.conversation ?? conversation;
  const parts = thread.parts ?? [];
  useActiveLease({ type: 'conversation', id: active.id });
  const extra = (active.extra ?? {}) as ConversationExtra;
  const backend = active.assistant?.backend || extra.backend || 'claude';
  const strongSearchSlot = useMemo(
    () => ({ root: conversation, testId: `${testId}-strong-search` }),
    [conversation, testId]
  );
  const { on: tempOn, setOn: setTempOn } = thread.temp;
  const canRestart = Boolean(thread.current);
  const tempChatSlot = useMemo(
    () => (canRestart ? { on: tempOn, setOn: setTempOn, testId: `${testId}-temp-chat` } : null),
    [canRestart, tempOn, setTempOn, testId]
  );
  return (
    <div className={styles.chat} data-testid={testId}>
      <div className={styles.chatHeader}>
        {thread.agents.length > 1 && thread.parts ? (
          <>
            <AgentSwitch
              agents={thread.agents}
              value={thread.auto ? AUTO_AGENT_ID : (thread.next ?? thread.current)?.id}
              onChange={thread.choose}
              tooltip={t('conversation.agentSwitch.tooltip')}
              testId={`${testId}-agent-switch`}
            />
            <AutoReasonTag parts={parts} active={thread.auto} testId={`${testId}-auto-tag`} />
          </>
        ) : (
          <span className={styles.agentName} data-testid={`${testId}-agent`}>
            {active.assistant?.name || agentLabel(backend)}
          </span>
        )}
        {thread.next ? (
          <NextAgentSettings
            key={thread.next.id}
            assistant={thread.next}
            value={thread.nextSettings}
            onChange={thread.setNextSettings}
            hint={t('conversation.agentSwitch.next', { name: thread.next.name })}
            testId={`${testId}-next-agent`}
          />
        ) : (
          // Keyed by the part: after the thread loads, the newest part's model must not inherit the root's state.
          <AcpModelSelector
            key={active.id}
            conversation_id={active.id}
            backend={backend}
            initialModelId={extra.current_model_id}
          />
        )}
        <span className='flex-1' />
        {addMembers && (
          <ConversationTeamButton
            labeled
            conversation={conversation}
            current={active}
            partIds={parts.map((part) => part.conversation.id)}
            context={addMembers.context}
            onJoined={addMembers.onJoined}
          />
        )}
        {actions?.(conversation)}
        <Button size='small' icon={<Plus theme='outline' size='12' />} onClick={onNew} data-testid={`${testId}-new`}>
          {newLabel}
        </Button>
      </div>
      {/* Continues on another login of the same CLI when this one runs out of usage. */}
      <AccountFailover thread={thread} />
      {/* Auto: the background worker tasks this conversation dispatched, as in the chat window. */}
      <AutoTaskCard rootId={conversation.id} />
      <div className={styles.chatBody}>
        {/* The outside chat itself: send/stop, permission, voice, attachments and the message list. */}
        <ThreadRerunContext.Provider value={thread.parts ? thread.rerunFrom : undefined}>
          {/* 「强力搜索」 and 「临时聊天」 sit in the send box, as in the chat window. */}
          <StrongSearchRootContext.Provider value={strongSearchSlot}>
            <TempChatContext.Provider value={tempChatSlot}>
              <AcpChat
                key={active.id}
                conversation_id={active.id}
                workspace={extra.workspace}
                backend={backend}
                messageSlot={parts.length > 1 ? <ThreadTimeline parts={parts} /> : undefined}
                teamSendMessage={thread.handsOff ? thread.handOff : undefined}
                beforeSend={thread.auto ? thread.autoSend : undefined}
                onDraftChange={thread.auto ? thread.prepareAuto : undefined}
              />
            </TempChatContext.Provider>
          </StrongSearchRootContext.Provider>
        </ThreadRerunContext.Provider>
      </div>
    </div>
  );
}

/** A conversation that can gain teammates: the plain chat with 「添加成员」, or its group chat once it has them. */
function TeamAware({
  conversation,
  teamChat,
  reload,
  ...rest
}: Omit<EmbeddedConversationProps, 'id' | 'missingLabel' | 'teamChat'> & {
  conversation: TChatConversation;
  teamChat: NonNullable<EmbeddedConversationProps['teamChat']>;
  reload: () => void;
}): React.ReactElement {
  const team = useConversationTeam(conversation);
  const plain = (
    <Loaded
      conversation={conversation}
      {...rest}
      addMembers={{ context: teamChat.context?.(conversation), onJoined: reload }}
    />
  );
  if (!team) return plain;
  return (
    <EmbeddedTeam
      conversationId={conversation.id}
      teamId={team.id}
      fallback={plain}
      embedding={{
        testId: `${rest.testId}-team`,
        actions: (
          <>
            {rest.actions?.(conversation)}
            <Button
              size='small'
              icon={<Plus theme='outline' size='12' />}
              onClick={rest.onNew}
              data-testid={`${rest.testId}-new`}
            >
              {rest.newLabel}
            </Button>
          </>
        ),
      }}
    />
  );
}

/**
 * An existing conversation shown inside a page: the agent, its model and effort, page-specific tools, and the same
 * `AcpChat` as the normal chat window. Used by the improvement workbench and by the apps' 「项目对话」 dock.
 */
export default function EmbeddedConversation({
  id,
  missingLabel,
  teamChat,
  ...rest
}: EmbeddedConversationProps): React.ReactElement {
  const {
    data: conversation,
    isLoading,
    mutate,
  } = useSWR(embeddedConversationKey(id), () => getConversationOrNull(id));
  if (isLoading) return <Spin className='w-full py-24px' />;
  if (!conversation)
    return (
      <div className={styles.chat}>
        <Empty description={missingLabel} />
        <Button className='self-center' onClick={rest.onNew}>
          {rest.newLabel}
        </Button>
      </div>
    );
  if (teamChat)
    return <TeamAware conversation={conversation} teamChat={teamChat} reload={() => void mutate()} {...rest} />;
  return <Loaded conversation={conversation} {...rest} />;
}
