import { useEffect } from 'react';
import type { TMessage } from '@/common/chat/chatLib';
import {
  MessageListLoadingProvider,
  MessageListProvider,
  MessagePaginationProvider,
  useLoadPreviousMessagePage,
  useMessageList,
  useMessageLstCache,
  useMessagePaginationState,
} from '@renderer/pages/conversation/Messages/hooks';
import { useAcpMessage } from '@renderer/pages/conversation/platforms/acp/useAcpMessage';
import HOC from '@renderer/utils/ui/HOC';

/** One member's older history, as the group timeline needs it. */
export type MemberPager = { hasMoreBefore: boolean; isLoadingBefore: boolean; loadOlder: () => Promise<boolean> };

type Props = {
  conversationId: string;
  onMessages: (conversationId: string, messages: TMessage[]) => void;
  onPager: (conversationId: string, pager: MemberPager) => void;
};

/**
 * Keeps one member's message list live (history plus streaming) without rendering it, and hands the list and its
 * "load older" control to the group timeline. It never warms the runtime: the team page owns that.
 */
function MemberFeed({ conversationId, onMessages, onPager }: Props): null {
  // Only rows the timeline shows are loaded: a busy member's tool calls would otherwise fill its pages.
  useMessageLstCache(conversationId, 'chat');
  useAcpMessage(conversationId, { skipWarmup: true });
  const messages = useMessageList();
  const pagination = useMessagePaginationState();
  const loadOlder = useLoadPreviousMessagePage(conversationId, 'chat');
  useEffect(() => {
    onMessages(conversationId, messages);
  }, [conversationId, messages, onMessages]);
  useEffect(() => {
    onPager(conversationId, {
      hasMoreBefore: pagination.hasMoreBefore,
      isLoadingBefore: pagination.isLoadingBefore,
      loadOlder,
    });
  }, [conversationId, loadOlder, onPager, pagination.hasMoreBefore, pagination.isLoadingBefore]);
  return null;
}

export default HOC.Wrapper(MessageListProvider, MessageListLoadingProvider, MessagePaginationProvider)(MemberFeed);
