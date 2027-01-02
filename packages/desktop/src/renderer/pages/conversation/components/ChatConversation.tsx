/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import type { IConversationMcpStatus, TChatConversation } from '@/common/config/storage';
import { uuid } from '@/common/utils';
import addChatIcon from '@/renderer/assets/icons/add-chat.svg';
import { CronJobManager } from '@/renderer/pages/cron';
import { resolveCronJobId } from '@/renderer/pages/cron/cronUtils';
import { useLayoutContext } from '@/renderer/hooks/context/LayoutContext';
import { usePresetAssistantInfo } from '@/renderer/hooks/agent/usePresetAssistantInfo';
import { iconColors } from '@/renderer/styles/colors';
import { Button, Dropdown, Menu, Message, Tooltip, Typography } from '@arco-design/web-react';
import { History } from '@icon-park/react';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import useSWR from 'swr';
import { emitter } from '../../../utils/emitter';
import AcpChat from '../platforms/acp/AcpChat';
import ChatLayout from './ChatLayout';
import ChatSlider from './ChatSlider.tsx';
import AcpModelSelector from '@/renderer/components/agent/AcpModelSelector';
import AcpRuntimeRestartButton from '@/renderer/components/agent/AcpRuntimeRestartButton';
import ConversationTeamButton from '@/renderer/components/workspace/projectMembers/ConversationTeamButton';
import AccountFailover from '@/renderer/components/workspace/cliAccounts/AccountFailover';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';
import { getConversationCreateErrorMessage } from '@/renderer/pages/conversation/utils/conversationCreateError';
import GoogleModelSelector from '../platforms/gemini/GoogleModelSelector';
import { isAgentConversationType, isLegacyReadOnlyConversationType } from '../utils/conversationRuntime';
import { resolveConversationBackend } from '../utils/conversationAssistantIdentity';
import LegacyReadOnlyConversation from '../platforms/legacy/LegacyReadOnlyConversation';
import SingleChatEmptyState from './SingleChatEmptyState';
import { useActiveLease } from '../hooks/useActiveLease';
import AgentSwitch from '@/renderer/components/agentThread/AgentSwitch';
import NextAgentSettings from '@/renderer/components/agentThread/NextAgentSettings';
import ThreadTimeline from '@/renderer/components/agentThread/ThreadTimeline';
import { ThreadRerunContext } from '@/renderer/components/agentThread/ThreadRerunContext';
import type { AgentThread } from '@/renderer/components/agentThread/useAgentThread';
import AutoTaskCard from '../PlanBar/AutoTaskCard';
import AutoReasonTag from '@/renderer/components/agentThread/AutoReasonTag';
import { TempChatContext } from './TempChatSwitch';
import { StrongSearchRootContext } from './StrongSearchSwitch';
import { AUTO_AGENT_ID } from '@/renderer/components/agentThread/autoAgent';
// import SkillRuleGenerator from './components/SkillRuleGenerator'; // Temporarily hidden

const _AssociatedConversation: React.FC<{ conversation_id: string }> = ({ conversation_id }) => {
  const { data } = useSWR(['getAssociateConversation', conversation_id], () =>
    ipcBridge.conversation.getAssociateConversation.invoke({ conversation_id })
  );
  const navigate = useNavigate();
  const list = useMemo(() => {
    if (!data?.length) return [];
    return data.filter((conversation) => conversation.id !== conversation_id);
  }, [data]);
  if (!list.length) return null;
  return (
    <Dropdown
      droplist={
        <Menu
          onClickMenuItem={(key) => {
            Promise.resolve(navigate(`/conversation/${key}`)).catch((error) => {
              console.error('Navigation failed:', error);
            });
          }}
        >
          {list.map((conversation) => {
            return (
              <Menu.Item key={conversation.id}>
                <Typography.Ellipsis className={'max-w-300px'}>{conversation.name}</Typography.Ellipsis>
              </Menu.Item>
            );
          })}
        </Menu>
      }
      trigger={['click']}
    >
      <Button
        size='mini'
        icon={
          <History
            theme='filled'
            size='14'
            fill={iconColors.primary}
            strokeWidth={2}
            strokeLinejoin='miter'
            strokeLinecap='square'
          />
        }
      ></Button>
    </Dropdown>
  );
};

const _AddNewConversation: React.FC<{ conversation: TChatConversation }> = ({ conversation }) => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const isCreatingRef = useRef(false);
  if (!conversation.extra?.workspace) return null;
  return (
    <Tooltip content={t('conversation.workspace.createNewConversation')}>
      <Button
        size='mini'
        icon={<img src={addChatIcon} alt='Add chat' className='w-14px h-14px block m-auto' />}
        onClick={async () => {
          if (isCreatingRef.current) return;
          isCreatingRef.current = true;
          try {
            const id = uuid();
            // Fetch latest conversation from DB to ensure session_mode is current
            const latest = await getConversationOrNull(conversation.id);
            const source = latest || conversation;
            await ipcBridge.conversation.createWithConversation.invoke({
              conversation: {
                ...source,
                id,
                created_at: Date.now(),
                modified_at: Date.now(),
                // Clear ACP session fields to prevent new conversation from inheriting old session context
                extra:
                  // Antigravity stores its resume anchor in the same fields, so
                  // it must be cleared too — otherwise the clone resumes the
                  // source conversation's agy session instead of starting clean.
                  source.type === 'acp' || source.type === 'antigravity'
                    ? { ...source.extra, acp_session_id: undefined, acp_session_updated_at: undefined }
                    : source.extra,
              } as TChatConversation,
            });
            void navigate(`/conversation/${id}`);
            emitter.emit('chat.history.refresh');
          } catch (error) {
            console.error('Failed to create conversation:', error);
            Message.error(getConversationCreateErrorMessage(error, t));
          } finally {
            isCreatingRef.current = false;
          }
        }}
      />
    </Tooltip>
  );
};

const ChatConversation: React.FC<{
  /** The conversation the page is about (the root when the agent was switched). */
  conversation?: TChatConversation;
  hideSendBox?: boolean;
  /** Agent switching: its parts, the agent for the next message and the hand-off. */
  thread?: AgentThread;
}> = ({ conversation: root, hideSendBox, thread }) => {
  // After an agent switch the conversation continues in its newest part: that one answers, the root names it.
  const conversation = thread?.last?.conversation ?? root;
  const parts = thread?.parts ?? [];
  const [runtimeReadyConversationId, setRuntimeReadyConversationId] = useState<string | null>(null);
  const { t } = useTranslation();
  // Stable identity: the selector reports readiness from an effect keyed on this
  // callback, so an inline arrow would re-run it on every render.
  const handleRuntimeReadyChange = useCallback(
    (ready: boolean) => setRuntimeReadyConversationId(ready ? (conversation?.id ?? null) : null),
    [conversation?.id]
  );
  useActiveLease({ type: 'conversation', id: conversation?.id });
  const workspaceEnabled = Boolean(conversation?.extra?.workspace) && !conversation?.project_id;
  const cronJobId = resolveCronJobId(conversation?.extra);
  const layout = useLayoutContext();
  const isMobile = Boolean(layout?.isMobile);

  const isLegacyReadOnlyConversation = isLegacyReadOnlyConversationType(conversation?.type);
  const resolvedHideSendBox = hideSendBox || isLegacyReadOnlyConversationType(conversation?.type);

  // 使用统一的 Hook 获取预设助手信息（ACP/Codex 会话）
  // Use unified hook for preset assistant info (ACP/Codex conversations)
  const { info: presetAssistantInfo, isLoading: isLoadingPreset } = usePresetAssistantInfo(conversation);
  const acpAssistantId = presetAssistantInfo?.assistantId;
  const resolvedConversationBackend = resolveConversationBackend(conversation, presetAssistantInfo?.backend);

  const conversationAgentName = (conversation?.extra as { agent_name?: string } | undefined)?.agent_name;
  const assistantDisplayName = presetAssistantInfo?.name || conversationAgentName;

  const conversationNode = useMemo(() => {
    if (!conversation) return null;
    // Greeting shown while the conversation has no messages yet (freshly created
    // or cloned window). Each *Chat forwards it to MessageList's empty slot.
    const emptySlot = (
      <SingleChatEmptyState
        conversation_id={conversation.id}
        assistant_name={assistantDisplayName}
        assistant_backend={resolvedConversationBackend}
      />
    );
    if (isLegacyReadOnlyConversation) {
      return <LegacyReadOnlyConversation key={conversation.id} conversation={conversation} emptySlot={emptySlot} />;
    }
    switch (conversation.type) {
      case 'acp':
      // Antigravity reports its own conversation type but renders through the
      // ACP chat surface: same extra payload, same event stream, same send box.
      // Without this case it falls to `default: null` — the chat area renders
      // empty, no send box mounts, and the queued initial message in
      // `acp_initial_message_<id>` is never delivered, so the turn never starts.
      case 'antigravity':
        return (
          <AcpChat
            key={conversation.id}
            messageSlot={parts.length > 1 ? <ThreadTimeline parts={parts} /> : undefined}
            teamSendMessage={thread?.handsOff ? thread.handOff : undefined}
            beforeSend={thread?.auto ? thread.autoSend : undefined}
            onDraftChange={thread?.auto ? thread.prepareAuto : undefined}
            conversation_id={conversation.id}
            workspace={conversation.extra?.workspace}
            backend={resolvedConversationBackend || 'claude'}
            session_mode={conversation.extra?.session_mode}
            agent_name={assistantDisplayName}
            cron_job_id={cronJobId}
            hideSendBox={resolvedHideSendBox}
            emptySlot={emptySlot}
            loadedSkills={(conversation.extra as { skills?: string[] } | undefined)?.skills}
            loadedMcpServers={(conversation.extra as { mcp_servers?: string[] } | undefined)?.mcp_servers}
            loadedMcpStatuses={
              (conversation.extra as { mcp_statuses?: IConversationMcpStatus[] } | undefined)?.mcp_statuses
            }
            assistantId={acpAssistantId}
            forkCapability={conversation.fork_capability}
            promptCapability={conversation.prompt_capability}
          ></AcpChat>
        );
      default:
        return null;
    }
  }, [
    conversation,
    isLegacyReadOnlyConversation,
    resolvedConversationBackend,
    assistantDisplayName,
    cronJobId,
    resolvedHideSendBox,
    acpAssistantId,
    parts,
    thread?.handsOff,
    thread?.handOff,
    thread?.auto,
    thread?.autoSend,
    thread?.prepareAuto,
  ]);

  const sliderTitle = useMemo(() => {
    return (
      <div className='flex items-center justify-between'>
        <span className='text-16px font-bold text-t-primary'>{t('conversation.workspace.title')}</span>
      </div>
    );
  }, [t]);

  // For ACP/Codex conversations, use AcpModelSelector that can show/switch models.
  // For other conversations, show disabled model selector.
  // Mobile: model selection moves into the sendbox `+` action sheet, so the
  // header selector is suppressed to free up vertical space.
  const modelSelector = useMemo(() => {
    if (!conversation) return undefined;
    if (isMobile) return undefined;
    if (isLegacyReadOnlyConversation) return undefined;
    // Antigravity included: the backend discovers agy's model list and writes it
    // into the same catalog the ACP picker reads, so it must not fall through to
    // the disabled selector below.
    if (conversation.type === 'acp' || conversation.type === 'antigravity') {
      const extra = conversation.extra as { current_model_id?: string };
      // Another agent picked: it answers from the next message on, with its own model.
      if (thread?.next)
        return (
          <span className='flex max-w-420px' data-testid='agent-switch-next'>
            <NextAgentSettings
              key={thread.next.id}
              assistant={thread.next}
              value={thread.nextSettings}
              onChange={thread.setNextSettings}
              hint={t('conversation.agentSwitch.next', { name: thread.next.name })}
            />
          </span>
        );
      return (
        <AcpModelSelector
          conversation_id={conversation.id}
          backend={resolvedConversationBackend}
          initialModelId={extra.current_model_id}
          onRuntimeReadyChange={handleRuntimeReadyChange}
          waitForWarmup
        />
      );
    }
    return <GoogleModelSelector disabled={true} />;
  }, [
    conversation,
    isMobile,
    isLegacyReadOnlyConversation,
    resolvedConversationBackend,
    thread?.next,
    thread?.nextSettings,
    thread?.setNextSettings,
    t,
  ]);
  const canSwitchAgent =
    Boolean(thread && thread.agents.length > 1 && thread.parts) &&
    isAgentConversationType(conversation?.type) &&
    !isMobile &&
    !isLegacyReadOnlyConversation &&
    !resolvedHideSendBox;

  // 如果有预设助手信息，使用预设助手的 logo 和名称；加载中时不进入 fallback；否则使用 backend 的 logo
  // If preset assistant info exists, use preset logo/name; while loading, avoid fallback; otherwise use backend logo
  const chatLayoutProps = presetAssistantInfo
    ? {
        presetAssistant: { ...presetAssistantInfo, id: acpAssistantId },
      }
    : isLoadingPreset
      ? {} // Still loading custom agents — avoid showing backend logo prematurely
      : {
          backend: resolvedConversationBackend,
          agent_name: conversationAgentName,
        };

  const strongSearchTarget = root ?? conversation;
  const strongSearchSlot = useMemo(
    () => (strongSearchTarget && !isMobile && !isLegacyReadOnlyConversation ? { root: strongSearchTarget } : null),
    [strongSearchTarget, isMobile, isLegacyReadOnlyConversation]
  );

  // 「临时聊天」 continues with the same agent in a clean session, so it needs an agent that can go on.
  const temp = thread?.current ? thread.temp : undefined;
  const tempChatSlot = useMemo(
    () => (temp && !isMobile && !isLegacyReadOnlyConversation ? { on: temp.on, setOn: temp.setOn } : null),
    [temp?.on, temp?.setOn, isMobile, isLegacyReadOnlyConversation]
  );

  const headerExtraNode = (
    <div className='flex items-center gap-8px'>
      {conversation && (
        <div className='shrink-0'>
          <CronJobManager conversation_id={conversation.id} cron_job_id={cronJobId} />
        </div>
      )}
      {canSwitchAgent && thread && (
        <div className='shrink-0'>
          <AgentSwitch
            agents={thread.agents}
            value={thread.auto ? AUTO_AGENT_ID : (thread.next ?? thread.current)?.id}
            onChange={thread.choose}
            tooltip={t('conversation.agentSwitch.tooltip')}
          />
        </div>
      )}
      {canSwitchAgent && thread && <AutoReasonTag parts={parts} active={thread.auto} />}
      {modelSelector && <div className='shrink-0'>{modelSelector}</div>}
      {/* Desktop: add members to this conversation (two or more continue it as a team). */}
      {conversation &&
        isAgentConversationType(conversation.type) &&
        !isMobile &&
        !isLegacyReadOnlyConversation &&
        window.workbarnAPI && (
          <div className='shrink-0'>
            <ConversationTeamButton
              conversation={root ?? conversation}
              current={conversation}
              partIds={parts.map((part) => part.conversation.id)}
            />
            {/* Continues the conversation on another login of the same CLI when this one runs out of usage. */}
            {thread && <AccountFailover thread={thread} />}
          </div>
        )}
      {conversation && isAgentConversationType(conversation.type) && !isMobile && !isLegacyReadOnlyConversation && (
        <div className='shrink-0'>
          <AcpRuntimeRestartButton
            conversation_id={conversation.id}
            availability={runtimeReadyConversationId === conversation.id ? 'ready' : 'initializing'}
          />
        </div>
      )}
    </div>
  );

  return (
    <ChatLayout
      title={root?.name ?? conversation?.name}
      {...chatLayoutProps}
      headerExtra={headerExtraNode}
      siderTitle={sliderTitle}
      sider={<ChatSlider conversation={root ?? conversation} />}
      workspaceEnabled={workspaceEnabled}
      previewHosted={Boolean(conversation?.project_id)}
      workspacePath={conversation?.extra?.workspace}
      workspacePreferenceKey={conversation?.project_id}
      isTemporaryWorkspace={
        (conversation?.extra as { is_temporary_workspace?: boolean } | undefined)?.is_temporary_workspace
      }
      conversation_id={conversation?.id}
    >
      {/* Auto agent phase 2: the background worker tasks this conversation dispatched. */}
      <AutoTaskCard rootId={root?.id ?? conversation?.id} />
      <ThreadRerunContext.Provider value={thread?.parts ? thread.rerunFrom : undefined}>
        {/* 「强力搜索」: no-budget research for this conversation, stored on the root; the send box shows the switch. */}
        <StrongSearchRootContext.Provider value={strongSearchSlot}>
          <TempChatContext.Provider value={tempChatSlot}>{conversationNode}</TempChatContext.Provider>
        </StrongSearchRootContext.Provider>
      </ThreadRerunContext.Provider>
    </ChatLayout>
  );
};

export default ChatConversation;
