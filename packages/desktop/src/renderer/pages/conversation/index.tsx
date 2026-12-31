import { ipcBridge } from '@/common';
import { Message, Spin } from '@arco-design/web-react';
import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import useSWR from 'swr';
import ChatConversation from './components/ChatConversation';
import { usePreviewContext } from '@/renderer/pages/conversation/Preview';
import { useGroupChatBrowser } from '@/renderer/pages/conversation/Preview/browser/native/browserApi';
import { previewScopeKey } from '@/renderer/pages/conversation/Preview/context/previewScope';
import { setCurrentProject } from '@/renderer/pages/conversation/explorer/currentProjectStore';
import { setCurrentConversation } from '@/renderer/pages/conversation/explorer/currentConversationStore';
import { isThreadContinuation, threadRootOf } from '@/renderer/components/agentThread/agentThread';
import useAgentThread from '@/renderer/components/agentThread/useAgentThread';
import { useAutoTitle } from '@/renderer/hooks/chat/useAutoTitle';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';
import {
  conversationHomeOf,
  getSnapshotConversationProjectId,
} from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';
import { useAppTab } from '@/renderer/components/layout/Navigation/AppTabsContext';
import { replaceTabState } from '@/renderer/components/layout/Navigation/tabModel';
import { useConversationTeam } from '@/renderer/pages/team/groupChat/conversationTeam';
import TeamPage from '@/renderer/pages/team/TeamPage';

const ChatConversationIndex: React.FC = () => {
  const { id } = useParams();
  const { t } = useTranslation();
  const navigate = useNavigate();
  // Hidden tabs stay mounted; only the visible one publishes app-wide state (preview, explorer, target).
  const { active, close } = useAppTab();
  const { closePreviewIfScopeChanged } = usePreviewContext();
  const { syncTitleFromHistory } = useAutoTitle();
  const notFoundHandledIdRef = useRef<string | undefined>(undefined);
  const defaultConversationTitle = t('conversation.welcome.newConversation');

  const { data, isLoading, mutate } = useSWR(id ? `conversation/${id}` : null, () => {
    return getConversationOrNull(id!);
  });
  const team = useConversationTeam(data ?? undefined);
  // An app's 「项目对话」, a Messages chat or an improvement conversation is never shown here, only on its own page.
  const home = data ? conversationHomeOf(data) : undefined;
  const homeKey = home ? JSON.stringify(home) : '';
  // When this conversation opens as its team, the team page publishes the preview scope, project and target
  // conversation. Publishing this conversation's own scope as well makes the two fight over the preview scope
  // (each switch re-creates the callback and re-runs the other's effect) and locks up the window.
  const publishesScope = active && !team && !home;

  // Close preview only when the isolation scope changes, not on every
  // conversation switch. Same-scope conversations keep the preview open. The
  // scope is `previewScopeKey` = project (falling back to workspace until the
  // backend populates project_id). The ref lives in PreviewContext (app-root
  // level) so it survives remounts.
  useEffect(() => {
    if (!data || !publishesScope) return;
    const workspace = (data.extra as { workspace?: string } | undefined)?.workspace ?? null;
    closePreviewIfScopeChanged(previewScopeKey(data.project_id ?? null, workspace));
  }, [data, publishesScope, closePreviewIfScopeChanged]);

  // Publish the active project SYNCHRONOUSLY on conversation switch, from the
  // in-memory list snapshot (every row carries project_id) — before the async
  // `conversation.get` resolves. Without this the module store held the previous
  // conversation's project until the fetch landed (~120-280ms, seconds when the
  // conversation is cold / mid-backfill), so the Explorer painted the old
  // project's tree. A known conversation publishes its project id immediately
  // (covers never-opened rows — the snapshot is the full list); an unknown one
  // (brand-new / not yet in the snapshot) publishes null — an empty placeholder,
  // never a stale project. Runs before paint (layout effect) so no stale frame.
  useLayoutEffect(() => {
    if (!id || !publishesScope) return;
    setCurrentProject(getSnapshotConversationProjectId(id) ?? null);
  }, [id, publishesScope]);

  // Post-resolve authoritative correction: once `conversation.get` lands, publish
  // its project_id (also the backfill path — a workspace conversation's
  // project_id flips None→Some server-side and re-flows here via the refetch
  // below). `setCurrentProject` dedups, so when the sync effect already set the
  // right value this is a no-op.
  useEffect(() => {
    if (data && publishesScope) setCurrentProject(data.project_id ?? null);
  }, [data, publishesScope]);

  // Publish the active conversation id so the Layout-level Explorer's "add to
  // chat" can target this conversation's send box. Cleared when leaving the
  // conversation route (id falsy) so a stale target can't leak.
  // A conversation continued by another agent: the page is its root; the part answering now is the send target.
  const thread = useAgentThread(data && !team && !home && !isThreadContinuation(data) ? data : undefined);
  const answeringId = thread.last?.id ?? data?.id ?? null;
  useEffect(() => {
    if (publishesScope) setCurrentConversation(answeringId);
  }, [answeringId, publishesScope]);
  // A later part opened directly (old link, search result): show the whole conversation through its root.
  // Only from the visible tab: a hidden one refreshing its data must not pull the user away from another page.
  useEffect(() => {
    if (active && data && !homeKey && isThreadContinuation(data))
      navigate(`/conversation/${threadRootOf(data)}`, { replace: true });
  }, [active, data, homeKey, navigate]);
  // Such a conversation opened here (notification, tray, search, an old tab): it goes to its own page and is shown
  // there, and this tab becomes that page; a hidden tab of it just closes.
  const sentHomeRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!id || !homeKey || sentHomeRef.current === id) return;
    sentHomeRef.current = id;
    if (!active) {
      close();
      return;
    }
    const target = JSON.parse(homeKey) as { path: string; state: Record<string, string> };
    navigate(target.path, { replace: true, state: { ...replaceTabState(`/conversation/${id}`), ...target.state } });
  }, [id, homeKey, active, close, navigate]);

  // Refetch this conversation when the backend reports it changed. This is also
  // the project_id backfill path: opening a workspace conversation lazily
  // backfills its project_id server-side (project_id None→Some), and the first
  // GET can land on the pre-backfill row (project_id null). The backend emits a
  // `conversation.listChanged` (action 'updated') once when the backfill lands;
  // this listener refetches → the now-populated project_id flows to
  // `setCurrentProject` above → the Explorer host appears. Responsive, no poll.
  useEffect(() => {
    if (!id) return;

    return ipcBridge.conversation.listChanged.on((event) => {
      if (event.conversation_id !== id || (event.action !== 'updated' && event.action !== 'created')) {
        return;
      }

      void mutate();
    });
  }, [id, mutate]);

  useEffect(() => {
    if (!data || data.name !== defaultConversationTitle) {
      return;
    }

    void syncTitleFromHistory(data.id);
  }, [data, defaultConversationTitle, syncTitleFromHistory]);

  // 会话不存在（例如从历史栈回到已删除会话）时，提示并替换路由到首页，
  // 避免渲染空骨架。每个 id 只触发一次。
  // Conversation does not exist (e.g. navigating back to a deleted one via
  // browser history): show a toast and replace the route with home, so we
  // don't render an empty skeleton. Fire at most once per id.
  useEffect(() => {
    if (!id || isLoading || data || notFoundHandledIdRef.current === id) return;
    notFoundHandledIdRef.current = id;
    // A hidden tab whose conversation was deleted just closes itself.
    if (!active) {
      close();
      return;
    }
    Message.warning(t('conversation.notFound'));
    navigate('/', { replace: true });
  }, [id, isLoading, data, active, close, navigate, t]);

  if (isLoading || home) return <Spin loading></Spin>;
  // A conversation that gained teammates stays this conversation: the group chat opens right here, in its own tab.
  if (team)
    return (
      <ConversationTeamView
        conversationId={id!}
        teamId={team.id}
        fallback={<ChatConversation conversation={data ?? undefined} />}
      />
    );
  return <ChatConversation conversation={data ?? undefined} thread={thread}></ChatConversation>;
};

/** The conversation's team (members on top, chosen member answers, group chat switch), loaded fresh by id. */
const ConversationTeamView: React.FC<{ conversationId: string; teamId: string; fallback: React.ReactElement }> = ({
  conversationId,
  teamId,
  fallback,
}) => {
  const { data: team, isLoading } = useSWR(`team/${teamId}`, () => ipcBridge.team.get.invoke({ id: teamId }));
  useGroupChatBrowser(
    conversationId,
    (team?.assistants ?? []).map((member) => member.conversation_id)
  );
  if (isLoading) return <Spin loading />;
  // The team is gone (deleted elsewhere): back to the plain conversation.
  if (!team) return fallback;
  return <TeamPage key={team.id} team={team} />;
};

export default ChatConversationIndex;
