import React, { useEffect } from 'react';
import { Spin } from '@arco-design/web-react';
import useSWR from 'swr';
import { ipcBridge } from '@/common';
import { linkConversationParts } from '@renderer/pages/conversation/Preview/browser/native/browserApi';
import TeamPage from '@renderer/pages/team/TeamPage';
import type { TeamEmbedding } from '@renderer/pages/team/TeamEmbeddedFrame';

/**
 * An embedded conversation that gained teammates ("add members"): the same group chat as in the chat window (members
 * on top, the chosen member answers, group chat switch), shown in place with the page's own header tools.
 */
export default function EmbeddedTeam({
  conversationId,
  teamId,
  embedding,
  fallback,
}: {
  /** The conversation the team continues; its browser tab group is shared with every member. */
  conversationId: string;
  teamId: string;
  embedding: TeamEmbedding;
  /** Shown when the team is gone (deleted elsewhere): the plain conversation. */
  fallback: React.ReactElement;
}): React.ReactElement {
  const { data: team, isLoading } = useSWR(`team/${teamId}`, () => ipcBridge.team.get.invoke({ id: teamId }));
  // A member's browser tools report its own conversation id; the page's browser shows the conversation's tab group.
  const memberIds = (team?.assistants ?? []).map((assistant) => assistant.conversation_id).filter(Boolean);
  const memberKey = memberIds.join(',');
  useEffect(() => {
    if (memberKey) linkConversationParts(conversationId, memberKey.split(','));
  }, [conversationId, memberKey]);
  if (isLoading) return <Spin className='w-full py-24px' />;
  if (!team) return fallback;
  return <TeamPage key={team.id} team={team} embedded={embedding} />;
}
