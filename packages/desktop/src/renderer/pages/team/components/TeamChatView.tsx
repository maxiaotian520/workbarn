import { ipcBridge } from '@/common';
import { directInput } from '@/common/chat/agentHandOff';
import type { ChatFileRef } from '@/common/types/chatFile';
import type { IConversationMcpStatus, TChatConversation } from '@/common/config/storage';
import { Message, Spin } from '@arco-design/web-react';
import React, { Suspense, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { isLegacyReadOnlyConversationType } from '@/renderer/pages/conversation/utils/conversationRuntime';
import type { ITeamRunAck } from '@/common/types/team/teamTypes';
import {
  buildTeamRetryStartHandler,
  buildTeamSendRuntime,
  buildTeamStopHandler,
  buildTeamWorkStatusText,
} from './teamSendRuntime';
import { stopTeamWork } from '@/renderer/pages/team/utils/stopTeamWork';
import type { BackgroundStep } from '@/renderer/components/layout/Navigation/BackgroundActivity/activityStore';
import type { TeamSendBoxRuntime } from './teamSendRuntime';
import type { TeamRunReconcileResult, TeamRunViewState } from '../hooks/useTeamRunView';
import TeamChatEmptyState from './TeamChatEmptyState';
import { useTeamTabs } from '@/renderer/pages/team/hooks/TeamTabsContext';
import { usePresetAssistantInfo } from '@/renderer/hooks/agent/usePresetAssistantInfo';
import { resolveConversationBackend } from '@/renderer/pages/conversation/utils/conversationAssistantIdentity';

const AcpChat = React.lazy(() => import('@/renderer/pages/conversation/platforms/acp/AcpChat'));
const LegacyReadOnlyConversation = React.lazy(
  () => import('@/renderer/pages/conversation/platforms/legacy/LegacyReadOnlyConversation')
);

type TeamSendOverride = (payload: { input: string; files: ChatFileRef[] }) => Promise<void>;
type TeamConversationCapabilitySnapshot = {
  skills?: string[];
  mcp_servers?: string[];
  mcp_statuses?: IConversationMcpStatus[];
};
const EMPTY_TEAM_RUN_VIEW: TeamRunViewState = {
  activeRun: undefined,
  childTurnsBySlot: {},
  slotWorkBySlot: {},
  sessionStopped: false,
};

const resolveAssistantDisplayName = (
  conversation: TChatConversation,
  presetAssistantName: string | null,
  explicitAssistantName?: string
): string | undefined => {
  if (presetAssistantName) return presetAssistantName;
  const trimmedExplicitAssistantName = explicitAssistantName?.trim();
  if (trimmedExplicitAssistantName) return trimmedExplicitAssistantName;
  const extraAgentName = (conversation.extra as { agent_name?: string } | undefined)?.agent_name;
  if (extraAgentName?.trim()) return extraAgentName.trim();
  return undefined;
};

type TeamChatViewProps = {
  conversation: TChatConversation;
  hideSendBox?: boolean;
  /** When set, shows the team greeting empty state */
  team_id?: string;
  slot_id?: string;
  assistant_name?: string;
  assistant_backend?: string;
  agent_icon?: string;
  isLeader?: boolean;
  teamRunView?: TeamRunViewState;
  onTeamRunAck?: (ack: ITeamRunAck) => void;
  onRunStateStale?: () => Promise<TeamRunReconcileResult>;
  onTeamSlotPaused?: (slot_id: string) => void;
  /** Group chat: shows every member's messages here instead of this member's list. */
  messageSlot?: React.ReactNode;
  /** Group chat: hands the typed message to the group round instead of sending it to this member. */
  sendOverride?: TeamSendOverride;
  /** Group chat: why sending is paused right now; the send box warns and keeps the draft. */
  sendBlockedHint?: string;
  /** Group chat: what the other members' agents still run in the background. */
  otherSteps?: BackgroundStep[];
  /** Group chat: rewrites a message sent straight to this member (e.g. answer directly, earlier conversation). */
  inputDecorator?: (input: string) => string;
};

/**
 * Routes to the correct platform chat component based on conversation type.
 * Does NOT wrap in ChatLayout — that is done by the parent TeamPage.
 */
const TeamChatView: React.FC<TeamChatViewProps> = ({
  conversation,
  hideSendBox,
  team_id,
  slot_id,
  assistant_name,
  assistant_backend,
  agent_icon,
  isLeader,
  teamRunView = EMPTY_TEAM_RUN_VIEW,
  onTeamRunAck,
  onRunStateStale,
  onTeamSlotPaused,
  messageSlot,
  sendOverride,
  sendBlockedHint,
  otherSteps,
  inputDecorator,
}) => {
  const { t } = useTranslation();
  const { activeSlotId, assistants, switchTab } = useTeamTabs();
  const { info: presetAssistantInfo } = usePresetAssistantInfo(conversation);
  const capabilitySnapshot = conversation.extra as TeamConversationCapabilitySnapshot | undefined;
  // Single source of truth for the team greeting. Each *Chat simply forwards
  // `emptySlot` to MessageList. The empty state can derive preset assistant
  // details from the shared SWR-cached conversation record, but it should
  // prefer the assistant identity already carried by the team runtime.
  const resolvedHideSendBox = hideSendBox || isLegacyReadOnlyConversationType(conversation.type);
  const emptySlot = team_id ? (
    <TeamChatEmptyState
      conversation_id={conversation.id}
      assistant_name={assistant_name}
      assistant_backend={assistant_backend}
      icon={agent_icon}
      isLeader={isLeader}
    />
  ) : undefined;
  const teamSendMessage = useCallback<TeamSendOverride>(
    async ({ input: typed, files }) => {
      if (!team_id) throw new Error('Missing team id for team send');
      const input = (inputDecorator ?? directInput)(typed);
      if (isLeader) {
        const ack = await ipcBridge.team.sendMessage.invoke({ team_id, input, files });
        onTeamRunAck?.(ack);
        return;
      }
      if (!slot_id) throw new Error('Missing slot id for team agent send');
      const ack = await ipcBridge.team.sendMessageToAgent.invoke({ team_id, slot_id, input, files });
      onTeamRunAck?.(ack);
    },
    [inputDecorator, isLeader, onTeamRunAck, slot_id, team_id]
  );
  const teamSendMessageOverride = sendOverride ?? (team_id ? teamSendMessage : undefined);
  const resolvedAssistantBackend =
    resolveConversationBackend(conversation, assistant_backend || presetAssistantInfo?.backend) || 'claude';
  const resolvedAssistantName = resolveAssistantDisplayName(
    conversation,
    presetAssistantInfo?.name ?? null,
    assistant_name
  );
  const slotWork = slot_id ? teamRunView.slotWorkBySlot[slot_id] : undefined;
  // Prefer the event-driven stopped flag so the prompt shows even when the stale
  // slot has no `blocked_reason`; fall back to slot-derived status text otherwise.
  const teamWorkStatusText = teamRunView.sessionStopped
    ? t('team.work.sessionStopped', { defaultValue: 'The team session has stopped.' })
    : buildTeamWorkStatusText(slotWork, {
        processing: () => t('conversation.chat.processing', { defaultValue: 'Processing…' }),
        processingWithQueued: (count) =>
          t('team.work.processingWithQueued', {
            count,
            defaultValue: `Processing… ${count} queued`,
          }),
        runtimeStarting: () => t('team.work.runtimeStarting', { defaultValue: 'Waiting for this assistant to start…' }),
        runtimeFailed: () => t('team.work.runtimeFailed', { defaultValue: 'This assistant failed to start.' }),
        removing: () => t('team.work.removing', { defaultValue: 'Removing this assistant…' }),
        sessionStopped: () => t('team.work.sessionStopped', { defaultValue: 'The team session has stopped.' }),
      });
  const isRuntimeFailed = slot_id ? slotWork?.blocked_reason === 'runtime_failed' : false;
  const interruptAndSend =
    team_id && slot_id && !isLeader && slotWork?.active_turn_id
      ? async ({ input, files }: Parameters<NonNullable<TeamSendBoxRuntime['onInterruptSend']>>[0]) => {
          try {
            await ipcBridge.team.interruptAgent.invoke({
              team_id,
              slot_id,
              input: (inputDecorator ?? directInput)(input),
              files,
              reason: 'leader_intervention',
              queued_policy: 'retain',
            });
          } catch (error) {
            console.error('[TeamChatView] interrupt agent failed', error);
            Message.error(t('team.interruptAgentFailed'));
            throw error;
          }
        }
      : undefined;
  // The group chat and the leader stand for the team: their stop button ends every member's work. A teammate's own
  // column ends that member only.
  const wholeTeam = Boolean(messageSlot) || Boolean(isLeader);
  const stopEverything = async (): Promise<void> => {
    if (!team_id || !slot_id) return;
    const members = wholeTeam ? assistants : assistants.filter((member) => member.slot_id === slot_id);
    try {
      await stopTeamWork(team_id, members, wholeTeam ? undefined : slot_id);
      if (!wholeTeam) onTeamSlotPaused?.(slot_id);
    } catch (error) {
      console.warn('[TeamChatView] stop failed', error);
      Message.warning(t('conversation.stopBackgroundFailed'));
    }
    void onRunStateStale?.();
  };
  const teamRuntime =
    team_id && slot_id
      ? {
          ...buildTeamSendRuntime({
            slot_id,
            runView: teamRunView,
            statusText: teamWorkStatusText,
            sessionStopped: teamRunView.sessionStopped,
            sendBlockedHint,
            wholeTeam,
            onStop: buildTeamStopHandler({
              team_id,
              slot_id,
              runView: teamRunView,
              pauseSlotWork: (params) => ipcBridge.team.pauseSlotWork.invoke(params),
              onStopSucceeded: () => onTeamSlotPaused?.(slot_id),
              onStopFailed: () => {
                Message.error(
                  t('team.stopAgentFailed', { defaultValue: 'Failed to stop this agent. Please try again.' })
                );
              },
              onRunStateStale,
            }),
          }),
          onStopEverything: stopEverything,
          otherSteps,
          // Only offer "retry start" when this slot's runtime failed; it triggers
          // a directed per-member attach (not warmupSession/ensure_session).
          onRetryStart: isRuntimeFailed ? buildTeamRetryStartHandler({ team_id, slot_id }) : undefined,
          onInterruptSend: interruptAndSend,
          // Focus coordination: the active tab owns its column's sendbox focus,
          // and focusing that sendbox syncs the active tab back.
          isActive: slot_id === activeSlotId,
          onFocus: () => switchTab(slot_id),
        }
      : undefined;
  const content = (() => {
    if (isLegacyReadOnlyConversationType(conversation.type)) {
      return <LegacyReadOnlyConversation key={conversation.id} conversation={conversation} emptySlot={emptySlot} />;
    }

    switch (conversation.type) {
      case 'acp':
      // Antigravity renders through the ACP chat surface here for the same
      // reason it does outside a team: same extra payload, same event stream,
      // same send box. Without this it falls to `default: null` and the
      // teammate shows neither a message list nor an input box.
      case 'antigravity':
        return (
          <AcpChat
            key={conversation.id}
            conversation_id={conversation.id}
            workspace={conversation.extra?.workspace}
            backend={resolvedAssistantBackend}
            session_mode={conversation.extra?.session_mode}
            agent_name={resolvedAssistantName}
            hideSendBox={resolvedHideSendBox}
            emptySlot={emptySlot}
            teamSendMessage={teamSendMessageOverride}
            teamRuntime={teamRuntime}
            loadedSkills={capabilitySnapshot?.skills}
            loadedMcpServers={capabilitySnapshot?.mcp_servers}
            loadedMcpStatuses={capabilitySnapshot?.mcp_statuses}
            messageSlot={messageSlot}
          />
        );
      default:
        return null;
    }
  })();

  return <Suspense fallback={<Spin loading className='flex flex-1 items-center justify-center' />}>{content}</Suspense>;
};

export default TeamChatView;
