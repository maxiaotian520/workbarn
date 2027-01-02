import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TMessage } from '@/common/chat/chatLib';
import { EDITED_TURNS_CHANGED_EVENT, isInEditedTurn, readEditedTurns } from '@/renderer/hooks/editResend/editedTurns';
import { isTempPart } from '@/common/chat/agentHandOff';
import type { TeamAssistant } from '@/common/types/team/teamTypes';
import GroupTimeline from '@renderer/pages/team/groupChat/GroupTimeline';
import MemberFeed, { type MemberPager } from '@renderer/pages/team/groupChat/MemberFeed';
import {
  buildGroupTimeline,
  loadedWindowStart,
  useLoadEarlier,
  withinLoadedWindow,
} from '@renderer/pages/team/groupChat/timelineItems';
import type { Part } from './agentThread';
import { autoNoteOf } from './autoAgent';
import { useTurnLookup } from '@renderer/pages/conversation/Messages/acp/useTurnSettings';

/** Every part of a conversation as one timeline, each reply labelled with the agent that wrote it. */
export default function ThreadTimeline({ parts }: { parts: Part[] }): React.ReactElement {
  const { t } = useTranslation();
  const [feeds, setFeeds] = useState<Record<string, TMessage[]>>({});
  const onMessages = useCallback((conversationId: string, messages: TMessage[]) => {
    setFeeds((previous) =>
      previous[conversationId] === messages ? previous : { ...previous, [conversationId]: messages }
    );
  }, []);
  const [pagers, setPagers] = useState<Record<string, MemberPager>>({});
  const onPager = useCallback((conversationId: string, pager: MemberPager) => {
    setPagers((previous) => ({ ...previous, [conversationId]: pager }));
  }, []);
  const members = useMemo(
    () => parts.map((part) => ({ slotId: part.id, conversationId: part.id, name: part.name, isLeader: false })),
    [parts]
  );
  // Turns replaced by "edit and re-run" are hidden in every part, as in a single conversation (the backend keeps them).
  const [editsVersion, setEditsVersion] = useState(0);
  useEffect(() => {
    const changed = (event: Event): void => {
      if (parts.some((part) => part.id === (event as CustomEvent<string>).detail)) setEditsVersion((n) => n + 1);
    };
    window.addEventListener(EDITED_TURNS_CHANGED_EVENT, changed);
    return () => window.removeEventListener(EDITED_TURNS_CHANGED_EVENT, changed);
  }, [parts]);
  const visible = useMemo(() => {
    void editsVersion;
    return Object.fromEntries(
      Object.entries(feeds).map(([conversationId, messages]) => {
        const hidden = readEditedTurns(conversationId);
        return [
          conversationId,
          hidden.length ? messages.filter((message) => !isInEditedTurn(message.created_at, hidden)) : messages,
        ];
      })
    );
  }, [feeds, editsVersion]);
  // The model and effort each part's turns ran with, shown next to the agent's name on its replies.
  const settingOf = useTurnLookup(visible);
  const items = useMemo(
    () =>
      buildGroupTimeline(
        members.map((member) => ({ member, messages: visible[member.conversationId] ?? [] })),
        []
      ),
    [visible, members]
  );
  // The timeline shows each agent by name and kind; these are not team members, only the parts of one conversation.
  // Parts Auto chose say so next to the agent's name (the reason is in the Auto tag beside the agent switcher), and
  // so do temporary ones, so it is clear which answers were given without the rest of the conversation.
  const assistants = useMemo(() => {
    const labelOf = (part: Part): string => {
      const name = autoNoteOf(part.conversation) ? t('conversation.auto.partLabel', { name: part.name }) : part.name;
      return isTempPart(part.conversation) ? t('conversation.tempChat.partLabel', { name }) : name;
    };
    return parts.map(
      (part) =>
        ({
          slot_id: part.id,
          conversation_id: part.id,
          role: 'teammate',
          assistant_backend: part.backend,
          assistant_name: labelOf(part),
          status: 'idle',
        }) as unknown as TeamAssistant
    );
  }, [parts, t]);
  // Show only the time every part has loaded, so older rows arrive at the top when "load earlier" is used.
  const loaded = useMemo(
    () =>
      withinLoadedWindow(
        items,
        loadedWindowStart(
          members.map((member) => ({
            messages: feeds[member.conversationId] ?? [],
            hasMoreBefore: pagers[member.conversationId]?.hasMoreBefore ?? false,
          }))
        )
      ),
    [items, members, feeds, pagers]
  );
  const partIds = useMemo(() => members.map((member) => member.conversationId), [members]);
  const { items: shown, loadEarlier, loadingEarlier, canLoadEarlier } = useLoadEarlier(partIds, feeds, pagers, loaded);
  return (
    <>
      {parts.map((part) => (
        <MemberFeed key={part.id} conversationId={part.id} onMessages={onMessages} onPager={onPager} />
      ))}
      <GroupTimeline
        items={shown}
        assistants={assistants}
        workingSlotIds={[]}
        colorOf={() => 'var(--color-text-2)'}
        canLoadEarlier={canLoadEarlier}
        loadingEarlier={loadingEarlier}
        onLoadEarlier={loadEarlier}
        settingOf={settingOf}
      />
    </>
  );
}
