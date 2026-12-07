/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IConversationMcpStatus } from '@/common/config/storage';
import type { ChatFileRef } from '@/common/types/chatFile';
import { ConversationProvider } from '@/renderer/hooks/context/ConversationContext';
import { usePlanRecovery } from '@renderer/pages/conversation/PlanBar/usePlanRecovery';
import { CHAT_SURFACE_CONTAINER_CLASS } from '@/renderer/pages/conversation/utils/chatSurfaceWidth';
import { useTeamPermission } from '@/renderer/pages/team/hooks/TeamPermissionContext';
import type { TeamSendBoxRuntime } from '@/renderer/pages/team/components/teamSendRuntime';
import FlexFullContainer from '@renderer/components/layout/FlexFullContainer';
import MessageList from '@renderer/pages/conversation/Messages/MessageList';
import { ConversationArtifactProvider } from '@renderer/pages/conversation/Messages/artifacts';
import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useMessageLstCache,
} from '@renderer/pages/conversation/Messages/hooks';
import { usePendingConfirmationsRecovery } from '@renderer/pages/conversation/Messages/usePendingConfirmationsRecovery';
import HOC from '@renderer/utils/ui/HOC';
import React, { useRef } from 'react';
import { useDeskOnScreen } from '@renderer/pages/conversation/platforms/useDeskOnScreen';
import AcpE2EStreamInjector from './AcpE2EStreamInjector';
import AcpSendBox from './AcpSendBox';
import { useAcpMessage } from './useAcpMessage';

const AcpChat: React.FC<{
  conversation_id: string;
  workspace?: string;
  backend: string;
  session_mode?: string;
  agent_name?: string;
  cron_job_id?: string;
  hideSendBox?: boolean;
  emptySlot?: React.ReactNode;
  loadedSkills?: string[];
  loadedMcpServers?: string[];
  loadedMcpStatuses?: IConversationMcpStatus[];
  teamSendMessage?: (payload: { input: string; files: ChatFileRef[] }) => Promise<void>;
  /** Runs before a message is sent here (e.g. Auto picking the agent); resolving true means it was sent elsewhere. */
  beforeSend?: (payload: { input: string; files: ChatFileRef[] }) => Promise<boolean | string>;
  /** Gets every change of the send box draft (e.g. Auto preparing its decision while the user types). */
  onDraftChange?: (draft: string) => void;
  teamRuntime?: TeamSendBoxRuntime;
  assistantId?: string;
  forkCapability?: { at_turn: boolean };
  promptCapability?: { image: boolean; audio: boolean };
  /** Replaces the message list (the team group chat shows every member's messages in one timeline). */
  messageSlot?: React.ReactNode;
  /** Extra controls beside the send button, given the current input (e.g. the Messages page's "send as email"). */
  sendBoxExtra?: (input: string, clear: () => void) => React.ReactNode;
}> = ({
  conversation_id,
  workspace,
  backend,
  session_mode,
  agent_name,
  cron_job_id,
  hideSendBox,
  emptySlot,
  loadedSkills,
  loadedMcpServers,
  loadedMcpStatuses,
  teamSendMessage,
  beforeSend,
  onDraftChange,
  teamRuntime,
  assistantId,
  forkCapability,
  promptCapability,
  messageSlot,
  sendBoxExtra,
}) => {
  useMessageLstCache(conversation_id);
  usePendingConfirmationsRecovery(conversation_id);
  usePlanRecovery(conversation_id);
  // A finished conversation on screen here leaves the desk assistant's list.
  const surfaceRef = useRef<HTMLDivElement>(null);
  useDeskOnScreen(conversation_id, surfaceRef);
  const teamPermission = useTeamPermission();
  const messageState = useAcpMessage(conversation_id, {
    skipWarmup: Boolean(teamPermission),
    prepareRuntime: teamPermission?.warmupSession,
  });

  return (
    <ConversationProvider
      value={{
        conversation_id: conversation_id,
        workspace,
        type: 'acp',
        cron_job_id,
        hideSendBox,
        loadedSkills,
        loadedMcpServers,
        loadedMcpStatuses,
        assistantId,
        forkCapability,
        promptCapability,
      }}
    >
      <ConversationArtifactProvider conversation_id={conversation_id}>
        <div
          ref={surfaceRef}
          className={`${CHAT_SURFACE_CONTAINER_CLASS} relative flex-1 flex flex-col px-20px min-h-0`}
        >
          <FlexFullContainer containerClassName='chat-plan-gutter'>
            {messageSlot ?? <MessageList className='flex-1' emptySlot={emptySlot} />}
          </FlexFullContainer>
          <AcpE2EStreamInjector conversationId={conversation_id} />
          {!hideSendBox && (
            <AcpSendBox
              conversation_id={conversation_id}
              backend={backend}
              session_mode={session_mode}
              agent_name={agent_name}
              messageState={messageState}
              teamSendMessage={teamSendMessage}
              beforeSend={beforeSend}
              onDraftChange={onDraftChange}
              teamRuntime={teamRuntime}
              sendBoxExtra={sendBoxExtra}
            ></AcpSendBox>
          )}
        </div>
      </ConversationArtifactProvider>
    </ConversationProvider>
  );
};

export default HOC.Wrapper(MessageListProvider, MessageListLoadingProvider, MessagePaginationProvider)(AcpChat);
