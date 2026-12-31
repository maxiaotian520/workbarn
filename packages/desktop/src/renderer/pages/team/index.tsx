import { ipcBridge } from '@/common';
import { isBackendHttpError } from '@/common/adapter/httpBridge';
import { Spin } from '@arco-design/web-react';
import React, { useCallback, useEffect, useRef } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import useSWR from 'swr';
import { useAppTab, useIsInAppTab } from '@/renderer/components/layout/Navigation/AppTabsContext';
import {
  noteViewedConversation,
  useGroupChatBrowser,
} from '@/renderer/pages/conversation/Preview/browser/native/browserApi';
import TeamPage from './TeamPage';
import { readTeamSource } from './groupChat/teamSource';
import { onTeamRemoved } from './utils/teamRemovedSignal';

const TeamIndex: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { active, close } = useAppTab();
  const inTab = useIsInAppTab();
  const leftIdRef = useRef<string | undefined>(undefined);

  const {
    data: team,
    error,
    isLoading,
    mutate,
  } = useSWR(id ? `team/${id}` : null, () => ipcBridge.team.get.invoke({ id: id! }));

  // A deleted team must not leave its page behind, or reopening the tab would show the cached,
  // already-removed team. Leave at most once per team: removal can be reported several ways.
  const leave = useCallback(() => {
    if (!id || leftIdRef.current === id) return;
    leftIdRef.current = id;
    if (inTab) close();
    else if (active) void navigate('/guid', { replace: true });
  }, [id, inTab, active, close, navigate]);

  // Removal from this window (DELETE succeeded) or from another client (backend broadcast).
  useEffect(() => {
    if (!id) return;
    return onTeamRemoved((teamId) => {
      if (teamId === id) leave();
    });
  }, [id, leave]);

  // A removal broadcast while the socket was down is not replayed, so re-check on reconnect.
  useEffect(() => ipcBridge.realtime.reconnected.on(() => void mutate()), [mutate]);

  // The team no longer exists (e.g. deleted while this window was offline).
  const missing = team === null || (isBackendHttpError(error) && error.status === 404);
  useEffect(() => {
    if (!isLoading && missing) leave();
  }, [isLoading, missing, leave]);

  // The browser beside the chat shows the members' pages: in the tab group of the conversation the team continues, else
  // in the leader's.
  const members = team?.assistants ?? [];
  const leader = members.find((member) => member.role === 'leader') ?? members[0];
  const browserGroup = useGroupChatBrowser(
    team ? (readTeamSource(team.id)?.conversationId ?? leader?.conversation_id) : undefined,
    members.map((member) => member.conversation_id)
  );
  useEffect(() => (active && browserGroup ? noteViewedConversation(browserGroup) : undefined), [active, browserGroup]);

  if (isLoading) return <Spin loading />;
  if (!team) return null;
  return <TeamPage key={team.id} team={team} />;
};

export default TeamIndex;
