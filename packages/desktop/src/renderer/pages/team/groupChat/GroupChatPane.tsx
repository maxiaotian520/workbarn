import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Message } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import type { TMessage } from '@/common/chat/chatLib';
import type { ChatFileRef } from '@/common/types/chatFile';
import type { TChatConversation } from '@/common/config/storage';
import type { TeamAssistant, TTeam } from '@/common/types/team/teamTypes';
import { moveSendBoxDraft } from '@/renderer/hooks/chat/useSendBoxDraft';
import { ipcBridge } from '@/common';
import {
  addEditedTurn,
  buildEditedInput,
  buildTranscriptHint,
  EDITED_TURNS_CHANGED_EVENT,
  GROUP_EDIT_HINT,
  GROUP_EDIT_RESET_INTRO,
  isInEditedTurn,
  readEditedTurns,
} from '@/renderer/hooks/editResend/editedTurns';
import { GroupEditContext, type GroupEditRequest } from '@/renderer/hooks/editResend/GroupEditContext';
import { emitter } from '@/renderer/utils/emitter';
import { messageText } from '@/renderer/hooks/editResend/useEditResend';
import { partOf, threadPartIds } from '@/renderer/components/agentThread/agentThread';
import {
  applyAutoSettings,
  autoRequestOf,
  noteLatestAutoDecision,
  requestAutoDecision,
} from '@/renderer/components/agentThread/autoAgent';
import { linkedTeamIdOf } from '@/renderer/pages/conversation/GroupedHistory/utils/linkedTeam';
import { getConversationOrNull } from '@/renderer/pages/conversation/utils/conversationCache';
import type { BackgroundStep } from '@/renderer/components/layout/Navigation/BackgroundActivity/activityStore';
import { useMembersBackgroundSteps } from '../utils/membersBackgroundSteps';
import { useTeamTabs } from '../hooks/TeamTabsContext';
import GroupTimeline from './GroupTimeline';
import MemberFeed, { type MemberPager } from './MemberFeed';
import {
  addGroupRecord,
  beginGroupRound,
  clearSavedGroupRound,
  firstBusyMember,
  isQuotaNoticeSeen,
  mutedNote,
  muteForQuota,
  readSavedGroupRound,
  saveGroupRound,
  saveGroupRoundStep,
  setGroupRound,
  teamRoundDeps,
  useGroupChatState,
} from './groupChatStore';
import { GroupRoundError, runGroupRound, type GroupMember, type GroupRoundDeps } from './groupRound';
import {
  buildGroupTimeline,
  latestQuotaNotice,
  loadedWindowStart,
  useLoadEarlier,
  withinLoadedWindow,
  withoutQuotaNotices,
  type GroupItem,
} from './timelineItems';
import { autoMember, catchUpContext, directMemberInput, withCatchUp, withHandoff } from './teamHandoff';
import { formerMembersOf, readTeamSource, rememberTeamSource, type TeamSource } from './teamSource';

export type GroupSend = (payload: { input: string; files: ChatFileRef[] }) => Promise<void>;
/** Renders the chosen member's chat (header with its model / effort, send box) around the group timeline. */
export type RenderMemberChat = (
  assistant: TeamAssistant,
  group: {
    messageSlot: React.ReactNode;
    sendOverride?: GroupSend;
    sendBlockedHint?: string;
    /** What the other members' agents still run in the background. */
    otherSteps?: BackgroundStep[];
    /** Rewrites a message sent straight to this member (group chat off). */
    inputDecorator?: (input: string) => string;
  }
) => React.ReactNode;

type SourcePart = { id: string; name?: string; backend?: string };

/** The parts recorded with the team, known at once (the conversation itself is read from the backend below). */
const recordedParts = (source: TeamSource): SourcePart[] =>
  [...new Set([source.conversationId, ...(source.parts ?? [])])].map((id) => ({ id }));

/**
 * Every part of the conversation a team continues, root first: a conversation whose agent was switched before it
 * gained members has one backend conversation per agent, and all of them are its history. The root lists its parts
 * (`workbarn_thread_parts`); parts recorded with the team are kept too. Each part is named after its own agent.
 */
async function loadSourceParts(source: TeamSource): Promise<SourcePart[]> {
  const root = await getConversationOrNull(source.conversationId);
  const ids = [...new Set([...(root ? threadPartIds(root) : [source.conversationId]), ...(source.parts ?? [])])];
  const rows = await Promise.all(ids.map((id) => (id === root?.id ? root : getConversationOrNull(id))));
  return ids.map((id, index) => {
    const row = rows[index];
    const part = row ? partOf(row) : undefined;
    return { id, name: part?.name, backend: part?.backend };
  });
}

type FormerRow = { slotId: string; conversationId: string; name: string; backend: string };

/**
 * What the stored conversations say about the team. `former`: members removed from it; the backend keeps their
 * conversations (marked with the team), so what they said stays in the group's record, each named after its own agent.
 * `source`: the conversation the team continues, by the link stored on it. The app's own storage records that too, but
 * it can be empty (another computer, cleared storage, storage that could not be opened), so it is recorded again.
 */
async function loadTeamRecord(
  teamId: string,
  currentIds: ReadonlySet<string>
): Promise<{ former: FormerRow[]; source?: TeamSource }> {
  const result = await ipcBridge.database.getUserConversations.invoke({ limit: 10000 });
  const rows: TChatConversation[] = Array.isArray(result?.items) ? result.items : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const former = formerMembersOf(rows, teamId, currentIds).map((member) => {
    const part = partOf(byId.get(member.conversationId)!);
    return { slotId: member.slotId, conversationId: member.conversationId, name: part.name, backend: part.backend };
  });
  let source = readTeamSource(teamId);
  const root = source ? undefined : rows.find((row) => linkedTeamIdOf(row) === teamId && !currentIds.has(row.id));
  if (root) {
    source = { conversationId: root.id, name: root.name };
    rememberTeamSource(teamId, source);
  }
  return { former, source };
}

/** A failed automatic leader change is tried again after this long. */
const LEADER_RETRY_MS = 30_000;

/** A round older than this is not resumed after a restart; its question has been overtaken. */
const RESUME_MAX_AGE_MS = 12 * 60 * 60_000;

/** The member a timeline row belongs to: who it was sent to, or who wrote it. */
const memberOfItem = (item: GroupItem): GroupMember => (item.kind === 'reply' ? item.from : item.to);

/**
 * Rows replaced by "edit and re-run" (see GroupEditContext). The replaced range is stored on every member's own
 * conversation, so the member's own view hides it too; the backend history keeps everything.
 */
export function withoutEditedTurns(items: GroupItem[]): GroupItem[] {
  const turnsByConversation = new Map<string, ReturnType<typeof readEditedTurns>>();
  return items.filter((item) => {
    const conversationId = memberOfItem(item).conversationId;
    let turns = turnsByConversation.get(conversationId);
    if (!turns) {
      turns = readEditedTurns(conversationId);
      turnsByConversation.set(conversationId, turns);
    }
    return !isInEditedTurn(item.at, turns);
  });
}

/** The member's conversation with the user before `cutoff`, as transcript turns (replaced turns left out). */
export function memberTurnsBefore(
  messages: TMessage[],
  cutoff: number,
  replaced: ReturnType<typeof readEditedTurns>
): Array<{ role: 'user' | 'assistant'; text: string }> {
  return messages
    .filter((row) => (row.created_at ?? 0) < cutoff && !isInEditedTurn(row.created_at, replaced))
    .toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))
    .flatMap((row) => {
      const value = messageText(row);
      return value
        ? [{ role: row.position === 'right' ? ('user' as const) : ('assistant' as const), text: value }]
        : [];
    });
}

export const toGroupMember = (assistant: TeamAssistant): GroupMember => ({
  slotId: assistant.slot_id,
  conversationId: assistant.conversation_id,
  name: assistant.assistant_name,
  isLeader: assistant.role === 'leader',
});

/**
 * One screen for the whole team. Everyone's messages share one timeline; the chosen member (the tab on top) is
 * who you talk to, with its own model and effort in the header. With group chat on, each message becomes a
 * group round: the chosen member answers, the others review and add, and it writes the final answer.
 */
export default function GroupChatPane({
  team,
  workspace,
  renderMemberChat,
  emptySlot,
}: {
  team: TTeam;
  workspace?: string;
  renderMemberChat: RenderMemberChat;
  emptySlot?: React.ReactNode;
}): React.ReactElement | null {
  const { t } = useTranslation();
  const { assistants, activeSlotId, statusMap, colorOf, switchTab, setLeader } = useTeamTabs();
  const { enabled, records, round, muted, auto } = useGroupChatState(team.id);
  const mutedSet = useMemo(() => new Set(muted), [muted]);
  const [feeds, setFeeds] = useState<Record<string, TMessage[]>>({});
  const feedsRef = useRef(feeds);
  feedsRef.current = feeds;
  const onMessages = useCallback((conversationId: string, messages: TMessage[]) => {
    setFeeds((previous) =>
      previous[conversationId] === messages ? previous : { ...previous, [conversationId]: messages }
    );
  }, []);
  const [pagers, setPagers] = useState<Record<string, MemberPager>>({});
  const onPager = useCallback((conversationId: string, pager: MemberPager) => {
    setPagers((previous) => ({ ...previous, [conversationId]: pager }));
  }, []);

  const members = useMemo(() => assistants.filter((a) => a.conversation_id).map(toGroupMember), [assistants]);
  // Members taking part: muted members (e.g. out of quota) are left out of rounds until they are unmuted.
  const speaking = useMemo(() => members.filter((member) => !mutedSet.has(member.slotId)), [members, mutedSet]);
  const mutedNames = useMemo(
    () => members.filter((member) => mutedSet.has(member.slotId)).map((member) => member.name),
    [members, mutedSet]
  );
  const memberIdsKey = members.map((member) => member.conversationId).join(',');
  const { data: record } = useSWR(['groupTeamRecord', team.id, memberIdsKey], () =>
    loadTeamRecord(team.id, new Set(memberIdsKey.split(',').filter(Boolean)))
  );
  const formerAssistants = useMemo(
    (): TeamAssistant[] =>
      (record?.former ?? []).map((row) => ({
        slot_id: row.slotId,
        conversation_id: row.conversationId,
        role: 'teammate',
        assistant_backend: row.backend,
        assistant_name: t('update.workbarn.groupFormerMember', { name: row.name }),
        status: 'idle',
        context_reset: { supported: false, availability: 'unsupported' },
      })),
    [record, t]
  );
  const formerMembers = useMemo(() => formerAssistants.map(toGroupMember), [formerAssistants]);
  const recordedSource = useMemo(() => readTeamSource(team.id), [team.id]);
  const source = recordedSource ?? record?.source;
  const { data: loadedParts } = useSWR(source ? ['groupSourceParts', team.id, source.conversationId] : null, () =>
    loadSourceParts(source!)
  );
  // Earlier parts can belong to another agent than today's leader: their replies carry that agent's name and icon.
  const timelineAssistants = useMemo((): TeamAssistant[] => {
    const own = new Set(assistants.map((assistant) => assistant.conversation_id));
    const parts = (loadedParts ?? []).flatMap((part): TeamAssistant[] =>
      part.name && !own.has(part.id)
        ? [
            {
              slot_id: `source:${part.id}`,
              conversation_id: part.id,
              role: 'teammate',
              assistant_backend: part.backend ?? '',
              assistant_name: part.name,
              status: 'idle',
              context_reset: { supported: false, availability: 'unsupported' },
            },
          ]
        : []
    );
    return [...assistants, ...formerAssistants, ...parts];
  }, [assistants, formerAssistants, loadedParts]);
  // A team that continues a conversation ("add members") shows that conversation's history first, in the same
  // timeline, so it reads as one conversation that gained members: every part of it, not only the first one.
  const sourceMembers = useMemo((): GroupMember[] => {
    const leader = assistants.find((assistant) => assistant.role === 'leader') ?? assistants[0];
    if (!source || !leader) return [];
    const own = new Set(members.map((member) => member.conversationId));
    return (loadedParts ?? recordedParts(source))
      .filter((part) => !own.has(part.id))
      .map(
        (part): GroupMember => ({
          slotId: leader.slot_id,
          conversationId: part.id,
          name: part.name ?? leader.assistant_name,
          isLeader: leader.role === 'leader',
        })
      );
  }, [assistants, loadedParts, members, source]);
  const sourceIds = useMemo(() => sourceMembers.map((member) => member.conversationId), [sourceMembers]);
  // Removed members' conversations stay part of the record (they were kept when the member was removed).
  const feedMembers = useMemo(
    () => [...sourceMembers, ...formerMembers, ...members],
    [formerMembers, members, sourceMembers]
  );
  // Bumped when an edit replaces turns, so the timeline drops them at once.
  const [editedVersion, setEditedVersion] = useState(0);
  useEffect(() => {
    const ids = new Set(feedMembers.map((member) => member.conversationId));
    const onEdited = (event: Event): void => {
      if (ids.has((event as CustomEvent<string>).detail)) setEditedVersion((value) => value + 1);
    };
    window.addEventListener(EDITED_TURNS_CHANGED_EVENT, onEdited);
    return () => window.removeEventListener(EDITED_TURNS_CHANGED_EVENT, onEdited);
  }, [feedMembers]);
  const items = useMemo(() => {
    void editedVersion; // re-read the replaced turns after an edit
    // Out-of-usage notices are left out: the member is muted instead and its tab says why.
    return withoutQuotaNotices(
      withoutEditedTurns(
        buildGroupTimeline(
          feedMembers.map((member) => ({ member, messages: feeds[member.conversationId] ?? [] })),
          records,
          { foldScheduled: true }
        )
      )
    );
  }, [feeds, feedMembers, records, editedVersion]);
  // Sends read the timeline as it is at send time (shared group record), not as it was at the last render.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const missedBy = useCallback(
    (member: GroupMember, before?: number): string =>
      catchUpContext(itemsRef.current, member, { sourceConversationIds: sourceIds, before }),
    [sourceIds]
  );
  // A muted member is not shown as working (an out-of-usage turn can stay "active" for a while).
  const workingSlotIds = assistants
    .filter((assistant) => !mutedSet.has(assistant.slot_id) && statusMap.get(assistant.slot_id)?.status === 'active')
    .map((assistant) => assistant.slot_id);
  const active =
    assistants.find((assistant) => assistant.slot_id === activeSlotId) ??
    assistants.find((assistant) => assistant.role === 'leader') ??
    assistants[0];

  const otherSteps = useMembersBackgroundSteps(members, active?.slot_id, feeds);

  // Each member is its own conversation, so switching who you talk to swaps the send box. The unsent draft is
  // the group's, not the member's: carry it over to the newly picked member.
  const activeConversationId = active?.conversation_id || undefined;
  const activeDraftType = 'acp' as const;
  const previousConversationId = useRef(activeConversationId);
  useEffect(() => {
    // A member that was just added can get its conversation a moment later: keep the last member that had one, so
    // the draft still moves once the new conversation exists.
    if (!activeConversationId) return;
    const previous = previousConversationId.current;
    previousConversationId.current = activeConversationId;
    if (previous && previous !== activeConversationId)
      moveSendBoxDraft(previous, activeConversationId, activeDraftType);
  }, [activeConversationId, activeDraftType]);
  // A conversation that just gained members ("add members"): what was typed there but not sent moves into this
  // send box. A part with no draft left is skipped, so this only acts once.
  useEffect(() => {
    if (!activeConversationId) return;
    for (const part of sourceIds) moveSendBoxDraft(part, activeConversationId, activeDraftType);
  }, [activeConversationId, activeDraftType, sourceIds]);

  // The timeline shows only the time every member has loaded (catch-up context above still reads all loaded rows),
  // so older rows arrive at the top when "load earlier" is used instead of in the middle.
  const loadedItems = useMemo(
    () =>
      withinLoadedWindow(
        items,
        loadedWindowStart(
          feedMembers.map((member) => ({
            messages: feeds[member.conversationId] ?? [],
            hasMoreBefore: pagers[member.conversationId]?.hasMoreBefore ?? false,
          }))
        )
      ),
    [items, feedMembers, feeds, pagers]
  );
  const feedIds = useMemo(() => feedMembers.map((member) => member.conversationId), [feedMembers]);
  const {
    items: shownItems,
    loadEarlier,
    loadingEarlier,
    canLoadEarlier,
  } = useLoadEarlier(feedIds, feeds, pagers, loadedItems);

  const roundErrorText = useCallback(
    (error: unknown): string =>
      error instanceof GroupRoundError
        ? t(`update.workbarn.groupError_${error.code}`, { name: error.memberName })
        : t('update.workbarn.groupRoundFailed', { error: error instanceof Error ? error.message : String(error) }),
    [t]
  );

  /** A member ran out of usage: it is muted (once) and the user is told why it went quiet. */
  const muteOutOfUsage = useCallback(
    (member: { slotId: string; name: string }, noticeId?: string): void => {
      if (muteForQuota(team.id, member.slotId, noticeId))
        Message.info(t('update.workbarn.groupQuotaMuted', { name: member.name }));
    },
    [t, team.id]
  );
  // Any out-of-usage notice a member wrote (in a round, a direct message, or work the leader handed it) mutes it.
  // Each notice counts once, so unmuting the member later is not undone by an old notice.
  useEffect(() => {
    for (const member of members) {
      const notice = latestQuotaNotice(feeds[member.conversationId] ?? []);
      if (notice && !isQuotaNoticeSeen(team.id, notice.id)) muteOutOfUsage(member, notice.id);
    }
  }, [feeds, members, muteOutOfUsage, team.id]);
  // A muted leader hands the crown to the next member that can still speak, in tab order. Not during a round: a
  // leader change restarts every member's session.
  const leaderTried = useRef<{ key: string; at: number } | null>(null);
  useEffect(() => {
    const leader = assistants.find((assistant) => assistant.role === 'leader');
    if (round || !setLeader || !leader || !mutedSet.has(leader.slot_id)) return;
    const next = assistants.find(
      (assistant) => assistant.role !== 'leader' && assistant.conversation_id && !mutedSet.has(assistant.slot_id)
    );
    if (!next) return;
    const key = `${leader.slot_id}>${next.slot_id}`;
    const tried = leaderTried.current;
    if (tried && tried.key === key && Date.now() - tried.at < LEADER_RETRY_MS) return;
    leaderTried.current = { key, at: Date.now() };
    setLeader(next.slot_id);
  }, [assistants, mutedSet, round, setLeader]);
  // The member you talk to was just muted: talk to the next one that can speak instead (the leader first). Picking a
  // muted member's tab yourself stays allowed, to read it.
  const mutedBefore = useRef(mutedSet);
  useEffect(() => {
    const before = mutedBefore.current;
    mutedBefore.current = mutedSet;
    if (!activeSlotId || before.has(activeSlotId) || !mutedSet.has(activeSlotId)) return;
    const next =
      speaking.find((member) => member.isLeader) ?? speaking.find((member) => member.slotId !== activeSlotId);
    if (next) switchTab(next.slotId);
  }, [activeSlotId, mutedSet, speaking, switchTab]);

  /** What a round needs from the team, for a new round and for one resumed after a restart alike. */
  const roundDeps = useCallback(
    (host: GroupMember, others: GroupMember[], roundStart: number, note = ''): GroupRoundDeps => {
      // Everyone starts the round knowing the group messages they missed; this round's own steps are left out.
      const missed = new Map([host, ...others].map((member) => [member.slotId, missedBy(member, roundStart)]));
      return {
        ...teamRoundDeps(team.id),
        context: (member) =>
          [note, mutedNote(mutedNames), missed.get(member.slotId) ?? ''].filter(Boolean).join('\n\n'),
        firstBusy: (list) => firstBusyMember(team.id, list),
        record: (entry) => addGroupRecord(team.id, entry),
        onStep: (key, step) => saveGroupRoundStep(team.id, key, step),
        onPhase: (phase, first) => setGroupRound(team.id, { phase, hostSlotId: first.slotId }),
        onReviewFailed: (member) => Message.warning(t('update.workbarn.groupReviewSkipped', { name: member.name })),
        onQuota: (member) => muteOutOfUsage(member),
      };
    },
    [missedBy, muteOutOfUsage, mutedNames, t, team.id]
  );
  const roundTexts = useMemo(
    () => ({
      reviewLabel: (name: string) => t('update.workbarn.groupReviewAsk', { name }),
      integrateLabel: (names: string) => t('update.workbarn.groupIntegrateAsk', { names }),
    }),
    [t]
  );
  /** A round that ran to its end (or failed or was stopped) is not resumed later. */
  const endRound = useCallback(
    (release: () => void) => (): void => {
      clearSavedGroupRound(team.id);
      release();
    },
    [team.id]
  );

  /** A group round led by `host`; `note` is hidden context every member gets first (e.g. an edit notice). */
  const runRoundFor = useCallback(
    (host: GroupMember, input: string, files: ChatFileRef[], note?: string): Promise<void> => {
      if (mutedSet.has(host.slotId))
        return Promise.reject(new Error(t('update.workbarn.groupMemberMuted', { name: host.name })));
      const claim = beginGroupRound(team.id, host.slotId);
      // Normally the send box is already paused while a round runs; this covers a send that raced the round start.
      if (!claim) return Promise.reject(new Error(t('update.workbarn.groupBusy')));
      const others = speaking.filter((member) => member.slotId !== host.slotId);
      const roundStart = Date.now();
      // Saved step by step, so a restart of Workbarn in the middle does not leave the round hanging.
      saveGroupRound(team.id, {
        hostSlotId: host.slotId,
        otherSlotIds: others.map((member) => member.slotId),
        question: input,
        startedAt: roundStart,
        steps: {},
      });
      // The send box waits only until the backend accepted the question; the round keeps going while you read.
      return new Promise<void>((handedOff, notSent) => {
        let accepted = false;
        runGroupRound(
          {
            host,
            others,
            question: input,
            files,
            signal: claim.signal,
            onHandedOff: () => {
              accepted = true;
              handedOff();
            },
          },
          roundDeps(host, others, roundStart, note),
          roundTexts
        )
          .then(handedOff, (error: unknown) => {
            // Not accepted by the backend: the send box reports it like any failed team send.
            if (!accepted) {
              notSent(new Error(roundErrorText(error)));
              return;
            }
            if (error instanceof GroupRoundError && error.code === 'cancelled') Message.info(roundErrorText(error));
            else Message.error(roundErrorText(error));
          })
          .finally(endRound(claim.release));
      });
    },
    [mutedSet, speaking, roundDeps, roundTexts, endRound, roundErrorText, t, team.id]
  );
  const startRound = useCallback<GroupSend>(
    ({ input, files }) => (active ? runRoundFor(toGroupMember(active), input, files) : Promise.resolve()),
    [active, runRoundFor]
  );

  /**
   * A message sent straight to one member (group chat off): the member also gets the group messages it has not seen
   * (one shared record), is told who is muted, and answers you itself instead of handing the work to teammates.
   */
  const directInputFor = useCallback(
    (assistant: TeamAssistant, input: string): string => {
      const direct = directMemberInput(team.id, assistant.slot_id, input);
      // Slash commands go out bare; otherwise the member is told who is muted, so it does not hand them work.
      const told =
        mutedNames.length && !input.trimStart().startsWith('/')
          ? buildEditedInput(direct, mutedNote(mutedNames))
          : direct;
      return withCatchUp(told, missedBy(toGroupMember(assistant)));
    },
    [missedBy, mutedNames, team.id]
  );

  /**
   * Auto with group chat off: Workbarn picks the brand, model and effort of the message (as in a one-agent
   * conversation), the member of that brand answers with that model and effort, and its tab is shown. Without a
   * decision, a member of that brand, or for a slash command, the member you talk to answers as it is.
   */
  const autoSend = useCallback<GroupSend>(
    async ({ input, files }) => {
      if (!active) return;
      const rootId = source?.conversationId ?? active.conversation_id;
      const conversation = input.trimStart().startsWith('/')
        ? null
        : await getConversationOrNull(active.conversation_id);
      const decision = conversation
        ? await requestAutoDecision(
            autoRequestOf(rootId, { ...partOf(conversation), backend: active.assistant_backend }, input, files)
          )
        : null;
      if (conversation)
        noteLatestAutoDecision(
          rootId,
          decision
            ? {
                backend: decision.backend,
                model: decision.model,
                effort: decision.effort,
                reason: decision.reason,
                ruleHit: decision.ruleHit,
                at: Date.now(),
              }
            : { backend: active.assistant_backend, reason: '', ruleHit: 'fallback', at: Date.now() }
        );
      const target = decision ? autoMember(decision.backend, active, assistants, mutedSet) : active;
      if (decision && target.assistant_backend === decision.backend)
        await applyAutoSettings(target.conversation_id, decision).catch((): undefined => undefined);
      const message = directInputFor(target, input);
      if (target.role === 'leader')
        await ipcBridge.team.sendMessage.invoke({ team_id: team.id, input: message, files });
      else
        await ipcBridge.team.sendMessageToAgent.invoke({
          team_id: team.id,
          slot_id: target.slot_id,
          input: message,
          files,
        });
      // Shown after the send box has let go of the sent text, so no draft moves along to the picked member.
      if (target.slot_id !== active.slot_id) setTimeout(() => switchTab(target.slot_id), 0);
    },
    [active, assistants, directInputFor, mutedSet, source, switchTab, team.id]
  );

  /**
   * "Edit and re-run" of a message the user sent in this group chat, latest or earlier: the message and everything
   * after it are hidden, and the edited text goes again to the member it went to, through the Team API. With group
   * chat on it starts a new round led by that member, as a new message would.
   */
  const editAndRerun = useCallback(
    async ({ message, text, files }: GroupEditRequest): Promise<void> => {
      const sent = itemsRef.current.find((item) => item.kind === 'user' && item.message.id === message.id);
      if (!sent || sent.kind !== 'user') throw new Error(t('messages.edit.groupNotFound'));
      if (round) throw new Error(t('update.workbarn.groupBusy'));
      const target = members.find((member) => member.slotId === sent.to.slotId) ?? sent.to;
      if (mutedSet.has(target.slotId)) throw new Error(t('update.workbarn.groupMemberMuted', { name: target.name }));
      if (statusMap.get(target.slotId)?.status === 'active')
        throw new Error(t('messages.edit.memberBusy', { name: target.name }));
      const from = message.created_at ?? sent.at;
      const until = Date.now();
      // What the member said with the user before the edited message, without turns replaced by earlier edits.
      const earlierTurns = memberTurnsBefore(
        feedsRef.current[target.conversationId] ?? [],
        from,
        readEditedTurns(target.conversationId)
      );
      for (const member of feedMembers) addEditedTurn(member.conversationId, { from, until });
      if (activeSlotId !== target.slotId) switchTab(target.slotId);
      if (enabled && speaking.length > 1) {
        await runRoundFor(target, text, files, GROUP_EDIT_HINT);
        return;
      }
      // A teammate's CLI session still holds the replaced turns; reset it (as "reset context" does) and hand it
      // only what came before, so it really answers the edited message. The leader cannot be reset: it is told.
      let note = GROUP_EDIT_HINT;
      const assistant = assistants.find((candidate) => candidate.slot_id === target.slotId);
      if (assistant && assistant.role !== 'leader' && assistant.context_reset?.supported) {
        try {
          const outcome = await ipcBridge.team.resetAgentContext.invoke({ team_id: team.id, slot_id: target.slotId });
          if (outcome.reset_status === 'completed')
            note = buildTranscriptHint(earlierTurns, undefined, GROUP_EDIT_RESET_INTRO);
        } catch (error) {
          console.warn('[GroupChatPane] context reset for an edit failed; re-sending with the notice only', error);
        }
      }
      // Same decoration as a message sent straight to this member, plus the edit notice.
      const direct = directMemberInput(team.id, target.slotId, text);
      const withMuted = mutedNames.length ? buildEditedInput(direct, mutedNote(mutedNames)) : direct;
      const input = withHandoff(
        team.id,
        target.slotId,
        withCatchUp(buildEditedInput(withMuted, note), missedBy(target))
      );
      if (target.isLeader) await ipcBridge.team.sendMessage.invoke({ team_id: team.id, input, files });
      else await ipcBridge.team.sendMessageToAgent.invoke({ team_id: team.id, slot_id: target.slotId, input, files });
      emitter.emit('chat.history.refresh');
    },
    [
      activeSlotId,
      assistants,
      enabled,
      feedMembers,
      members,
      missedBy,
      mutedNames,
      mutedSet,
      round,
      runRoundFor,
      speaking.length,
      statusMap,
      switchTab,
      t,
      team.id,
    ]
  );

  // A round cut off by a restart of Workbarn (an install, a crash) goes on from where it stopped: answered steps
  // are kept, a step already sent is waited for, the rest is asked as usual.
  const resumeChecked = useRef(false);
  useEffect(() => {
    if (resumeChecked.current || !members.length) return;
    resumeChecked.current = true;
    const saved = readSavedGroupRound(team.id);
    if (!saved) return;
    const host = members.find((member) => member.slotId === saved.hostSlotId);
    if (!enabled || !host || Date.now() - saved.startedAt > RESUME_MAX_AGE_MS) {
      clearSavedGroupRound(team.id);
      return;
    }
    // Already running in this window (another view of the team opened first).
    const claim = beginGroupRound(team.id, host.slotId);
    if (!claim) return;
    const others = speaking.filter((member) => saved.otherSlotIds.includes(member.slotId));
    Message.info(t('update.workbarn.groupResumed'));
    runGroupRound(
      { host, others, question: saved.question, signal: claim.signal, resume: saved.steps },
      roundDeps(host, others, saved.startedAt),
      roundTexts
    )
      .catch((error: unknown) => {
        if (error instanceof GroupRoundError && error.code === 'cancelled') Message.info(roundErrorText(error));
        else Message.error(roundErrorText(error));
      })
      .finally(endRound(claim.release));
  }, [members, speaking, enabled, roundDeps, roundTexts, endRound, roundErrorText, t, team.id]);

  if (!active) return null;
  const timeline = (
    <GroupTimeline
      items={shownItems}
      assistants={timelineAssistants}
      workingSlotIds={workingSlotIds}
      roundPhase={round?.phase}
      workspace={workspace}
      source={source}
      colorOf={colorOf}
      emptySlot={emptySlot}
      canLoadEarlier={canLoadEarlier}
      loadingEarlier={loadingEarlier}
      onLoadEarlier={loadEarlier}
    />
  );
  return (
    <GroupEditContext.Provider value={editAndRerun}>
      <div className='flex-1 h-full min-w-0' data-testid='group-chat-pane'>
        {feedMembers.map((member) => (
          <MemberFeed
            key={member.conversationId}
            conversationId={member.conversationId}
            onMessages={onMessages}
            onPager={onPager}
          />
        ))}
        {renderMemberChat(active, {
          messageSlot: timeline,
          sendOverride: enabled && speaking.length > 1 ? startRound : auto && !enabled ? autoSend : undefined,
          sendBlockedHint: round
            ? t('update.workbarn.groupBusy')
            : mutedSet.has(active.slot_id)
              ? t('update.workbarn.groupMemberMuted', { name: active.assistant_name })
              : undefined,
          otherSteps,
          inputDecorator: (input) => directInputFor(active, input),
        })}
      </div>
    </GroupEditContext.Provider>
  );
}
