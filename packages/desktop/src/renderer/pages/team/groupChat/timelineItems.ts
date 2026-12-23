import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TMessage } from '@/common/chat/chatLib';
import { isQuotaReply } from '@/common/platformTypes';
import { messageText } from '@renderer/hooks/editResend/useEditResend';
import type { GroupMember, GroupRoundRecord } from './groupRound';
import type { MemberPager } from './MemberFeed';

export type GroupPhase = 'draft' | 'review' | 'final';

/** One row of the single group timeline. */
export type GroupItem =
  /** Something the user typed, and who it went to. */
  | { kind: 'user'; id: string; at: number; to: GroupMember; message: TMessage }
  /** A request Workbarn routed to a member during a group round (review / integrate). */
  | { kind: 'routed'; id: string; at: number; to: GroupMember; text: string; routed: 'review' | 'integrate' }
  /** What a member wrote (reply text, an error tip, a permission or question card). */
  | { kind: 'reply'; id: string; at: number; from: GroupMember; phase?: GroupPhase; message: TMessage }
  /** One member messaging another through the team tools. */
  | { kind: 'teammate'; id: string; at: number; fromName: string; to: GroupMember; text: string }
  /** A run of a scheduled task in a member's conversation, folded into one row: nobody in the chat asked for it. */
  | { kind: 'scheduled'; id: string; at: number; to: GroupMember; name: string; messages: TMessage[] };

// The first lines of the hidden message a scheduled task sends. Keep in step with core/crates/workbarn-cron/src/prompt.rs.
const SCHEDULED_RUN = /^\[Scheduled Task (?:Execution|Context)\]\s*\n\s*Task: *(.*)/;

/** The name of the scheduled task this row starts, when the row is such a message (and not the user quoting one). */
const scheduledTaskOf = (message: TMessage): string | undefined => {
  // Not messageText(): that leaves hidden rows out.
  if (message.type !== 'text' || !message.hidden || typeof message.content.content !== 'string') return undefined;
  return SCHEDULED_RUN.exec(message.content.content)?.[1].trim();
};

/** Rows a reader of the group chat needs; tool calls, thinking and status rows stay in the member's own view. */
// Keep in step with CHAT_ROWS in core/crates/workbarn-db/src/repository/sqlite_conversation.rs.
const VISIBLE_REPLY_TYPES = new Set<TMessage['type']>(['text', 'tips', 'acp_permission', 'permission', 'ask']);
/** A routed message is written by the backend shortly after Workbarn records it; the closest record wins. */
const MATCH_BEFORE_MS = 5_000;
const MATCH_AFTER_MS = 10 * 60_000;

const PHASE_OF: Record<GroupRoundRecord['kind'], GroupPhase> = {
  question: 'draft',
  review: 'review',
  integrate: 'final',
};

/** True when the bubble shows exactly the recorded text, optionally followed by a separate attachment note. */
export const matchesVisibleText = (bubble: string, recorded: string): boolean => {
  const text = recorded.trim();
  if (!text || !bubble.startsWith(text)) return false;
  // "请" must not match "请把…": a longer bubble only counts when the recorded text ends at a word break.
  return bubble.length === text.length || /\s/.test(bubble.charAt(text.length));
};

/** The record Workbarn kept for this right-side bubble, if Workbarn sent it: same text, closest in time. */
function matchRecord(message: TMessage, records: GroupRoundRecord[]): GroupRoundRecord | undefined {
  const text = messageText(message)?.trim();
  if (!text) return undefined;
  const at = message.created_at ?? 0;
  let best: GroupRoundRecord | undefined;
  for (const record of records) {
    if (at < record.at - MATCH_BEFORE_MS || at > record.at + MATCH_AFTER_MS || !matchesVisibleText(text, record.text))
      continue;
    if (!best || Math.abs(at - record.at) < Math.abs(at - best.at)) best = record;
  }
  return best;
}

/**
 * Merge every member's conversation into one time-ordered timeline. A member's replies carry the phase of the
 * request they answer (draft / review / final) when that request came from a group round. With `foldScheduled`
 * what a scheduled task writes becomes one row at the time it started, so it does not read as an answer in the chat;
 * cards that wait for the user (permissions, questions) stay rows of their own.
 */
export function buildGroupTimeline(
  feeds: Array<{ member: GroupMember; messages: TMessage[] }>,
  records: GroupRoundRecord[],
  options: { foldScheduled?: boolean } = {}
): GroupItem[] {
  const recordsByConversation = new Map<string, GroupRoundRecord[]>();
  for (const record of records) {
    const list = recordsByConversation.get(record.conversationId);
    if (list) list.push(record);
    else recordsByConversation.set(record.conversationId, [record]);
  }
  const items: GroupItem[] = [];
  for (const { member, messages } of feeds) {
    const memberRecords = recordsByConversation.get(member.conversationId) ?? [];
    let phase: GroupPhase | undefined;
    let run: Extract<GroupItem, { kind: 'scheduled' }> | undefined;
    const ordered = messages.toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
    for (const message of ordered) {
      const at = message.created_at ?? 0;
      const id = `${member.slotId}:${message.id}`;
      if (message.type === 'text' && message.position === 'right') {
        const task = options.foldScheduled ? scheduledTaskOf(message) : undefined;
        run = task === undefined ? undefined : { kind: 'scheduled', id, at, to: member, name: task, messages: [] };
        if (run) {
          phase = undefined;
          items.push(run);
          continue;
        }
        const record = matchRecord(message, memberRecords);
        phase = record ? PHASE_OF[record.kind] : undefined;
        if (record && record.kind !== 'question') {
          items.push({ kind: 'routed', id, at, to: member, text: record.text, routed: record.kind });
        } else {
          items.push({ kind: 'user', id, at, to: member, message });
        }
        continue;
      }
      const content = message.content as { teammateMessage?: boolean; senderName?: string };
      if (message.type === 'text' && content.teammateMessage === true) {
        // A teammate's message starts a turn of its own: what follows no longer belongs to the scheduled run.
        run = undefined;
        const text = messageText(message);
        if (text) items.push({ kind: 'teammate', id, at, fromName: content.senderName ?? '', to: member, text });
        continue;
      }
      if (!VISIBLE_REPLY_TYPES.has(message.type) || message.hidden) continue;
      if (message.type === 'text' && !messageText(message)) continue;
      if (run && (message.type === 'text' || message.type === 'tips')) {
        run.messages.push(message);
        continue;
      }
      items.push({ kind: 'reply', id, at, from: member, phase, message });
    }
  }
  return items.toSorted((a, b) => a.at - b.at);
}

/**
 * Where the merged timeline may start without a gap. Every feed that still has older pages is only known from its
 * oldest loaded message on, so rows older than the newest of those starts are held back: otherwise a feed loaded in
 * full (a short first part, a quiet member) shows its old rows at the top, and "load earlier" for the others drops
 * their older rows into the middle, out of sight, so the button seems to do nothing. 0: nothing to hold back.
 */
export function loadedWindowStart(feeds: Array<{ messages: TMessage[]; hasMoreBefore: boolean }>): number {
  let start = 0;
  for (const feed of feeds) {
    if (!feed.hasMoreBefore || feed.messages.length === 0) continue;
    let oldest = Number.POSITIVE_INFINITY;
    for (const message of feed.messages) oldest = Math.min(oldest, message.created_at ?? 0);
    start = Math.max(start, oldest);
  }
  return start;
}

/**
 * The feeds that hold the window back: they have older pages and their oldest loaded message is where it starts.
 * Loading more of the other feeds would show nothing new.
 */
export function feedsAtWindowStart<T extends { messages: TMessage[]; hasMoreBefore: boolean }>(feeds: T[]): T[] {
  const start = loadedWindowStart(feeds);
  return feeds.filter(
    (feed) =>
      feed.hasMoreBefore &&
      (feed.messages.length === 0 || feed.messages.every((message) => (message.created_at ?? 0) >= start))
  );
}

/** The rows of `items` inside the loaded window (see loadedWindowStart). */
export const withinLoadedWindow = (items: GroupItem[], start: number): GroupItem[] =>
  start > 0 ? items.filter((item) => item.at >= start) : items;

/** Rows of the past a timeline draws when it opens, and how many more one "load earlier" shows. */
export const EARLIER_ROWS = 20;
/** Safety stop for one "load earlier". */
const MAX_EARLIER_STEPS = 60;

/**
 * "Load earlier" for a timeline merged from several conversations. A page of one of them often adds little to what
 * is shown (the window starts where the least loaded one does), so this keeps loading the conversations that hold
 * the window back until a screenful of new rows is there. Each step uses the feeds as they are after the last one.
 *
 * What is loaded can be far more than a screenful (a page of every member), and drawing it all makes opening slow.
 * So `items` holds only the latest rows of `loaded`; "load earlier" shows rows that are already here first. Rows
 * written after the timeline was opened are always in it: a new one never pushes out the row being read at the top.
 */
export function useLoadEarlier(
  conversationIds: string[],
  feeds: Record<string, TMessage[]>,
  pagers: Record<string, MemberPager>,
  loaded: GroupItem[]
): { items: GroupItem[]; loadEarlier: () => Promise<void>; loadingEarlier: boolean; canLoadEarlier: boolean } {
  const [openedAt] = useState(() => Date.now());
  const [limit, setLimit] = useState(EARLIER_ROWS);
  const pastCount = useMemo(() => loaded.filter((item) => item.at <= openedAt).length, [loaded, openedAt]);
  const hiddenCount = Math.max(0, pastCount - limit);
  // `loaded` is in time order, so the rows left out are the first ones.
  const items = useMemo(() => (hiddenCount > 0 ? loaded.slice(hiddenCount) : loaded), [hiddenCount, loaded]);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const job = useRef<{ target: number; steps: number; used: Set<MemberPager>; done: () => void } | null>(null);
  const limitRef = useRef(limit);
  limitRef.current = limit;
  const finish = useCallback((): void => {
    const current = job.current;
    job.current = null;
    setLoadingEarlier(false);
    current?.done();
  }, []);
  const loadEarlier = useCallback((): Promise<void> => {
    if (job.current) return Promise.resolve();
    return new Promise((done) => {
      const target = limitRef.current + EARLIER_ROWS;
      job.current = { target, steps: 0, used: new Set(), done };
      setLimit(target);
      setLoadingEarlier(true);
    });
  }, []);
  useEffect(() => {
    const current = job.current;
    if (!loadingEarlier || !current) return;
    const list = conversationIds.flatMap((id) =>
      pagers[id] ? [{ pager: pagers[id], messages: feeds[id] ?? [] }] : []
    );
    // A pager that was already used is replaced once its page has arrived; until then the last step is still running.
    if (list.some(({ pager }) => pager.isLoadingBefore || current.used.has(pager))) return;
    const next = feedsAtWindowStart(list.map((feed) => ({ ...feed, hasMoreBefore: feed.pager.hasMoreBefore })));
    if (pastCount >= current.target || next.length === 0 || current.steps >= MAX_EARLIER_STEPS) {
      finish();
      return;
    }
    current.steps += 1;
    for (const { pager } of next) current.used.add(pager);
    void Promise.all(next.map(({ pager }) => pager.loadOlder())).then((loaded) => {
      // A page that failed would be asked for again and again: stop, the button stays for another try.
      if (job.current === current && loaded.includes(false)) finish();
    });
  }, [conversationIds, feeds, finish, loadingEarlier, pagers, pastCount]);
  useEffect(
    () => () => {
      job.current?.done();
      job.current = null;
    },
    []
  );
  const canLoadEarlier = useMemo(
    () => hiddenCount > 0 || conversationIds.some((id) => pagers[id]?.hasMoreBefore),
    [conversationIds, hiddenCount, pagers]
  );
  return { items, loadEarlier, loadingEarlier, canLoadEarlier };
}

/**
 * Out-of-usage notices of team members ("You've hit your weekly limit · resets …"). A member that ran out is muted
 * automatically, and its notices (the reply line and the error card) are left out of the group timeline: the muted
 * tab says why instead.
 */

type TipContent = { type?: string; content?: unknown; error?: { message?: unknown; detail?: unknown } };

/** Whether a member's row is an out-of-usage notice: a short reply saying so, or an error card about it. */
export function isQuotaNotice(message: TMessage): boolean {
  if (message.position === 'right' || message.hidden) return false;
  if (message.type === 'text') {
    if ((message.content as { teammateMessage?: boolean }).teammateMessage === true) return false;
    return isQuotaReply(messageText(message) ?? '');
  }
  if (message.type !== 'tips') return false;
  const tip = message.content as TipContent;
  if (tip.type !== 'error') return false;
  return [tip.error?.message, tip.error?.detail, tip.content].some(
    (value) => typeof value === 'string' && isQuotaReply(value)
  );
}

/** A row that ends a member's turn: its reply text or an error card. */
const endsTurn = (message: TMessage): boolean =>
  message.position !== 'right' &&
  !message.hidden &&
  ((message.type === 'text' &&
    (message.content as { teammateMessage?: boolean }).teammateMessage !== true &&
    Boolean(messageText(message))) ||
    (message.type === 'tips' && (message.content as TipContent).type === 'error'));

/** The member's latest out-of-usage notice when it is still the last thing the member wrote (no answer since). */
export function latestQuotaNotice(messages: TMessage[]): TMessage | undefined {
  let latest: TMessage | undefined;
  for (const message of messages) {
    if (!endsTurn(message)) continue;
    if (!latest || (message.created_at ?? 0) >= (latest.created_at ?? 0)) latest = message;
  }
  return latest && isQuotaNotice(latest) ? latest : undefined;
}

/** A message the user sent again to another member within this time counts as passed on (see below). */
const RESENT_WITHIN_MS = 10 * 60_000;

const conversationOf = (item: GroupItem): string => (item.kind === 'reply' ? item.from : item.to).conversationId;
const sentText = (item: GroupItem): string =>
  item.kind === 'user' ? (messageText(item.message) ?? '') : item.kind === 'routed' ? item.text : '';

/**
 * The timeline without out-of-usage notices. A request Workbarn routed to a member that only got such a notice
 * back is left out too, and so is a question of the user that went to it and was then passed on to another member
 * (the group round asks the next member when the first one is out of usage).
 */
export function withoutQuotaNotices(items: GroupItem[]): GroupItem[] {
  const hidden = new Set<string>();
  const byConversation = new Map<string, GroupItem[]>();
  for (const item of items) {
    if (item.kind === 'teammate') continue;
    const id = conversationOf(item);
    const list = byConversation.get(id);
    if (list) list.push(item);
    else byConversation.set(id, [item]);
  }
  const passedOn = (request: GroupItem): boolean => {
    const text = sentText(request).trim();
    return items.some(
      (other) =>
        other.kind === 'user' &&
        other.at > request.at &&
        other.at - request.at <= RESENT_WITHIN_MS &&
        conversationOf(other) !== conversationOf(request) &&
        sentText(other).trim() === text
    );
  };
  for (const list of byConversation.values()) {
    let request: GroupItem | undefined;
    let notices = 0;
    let answers = 0;
    const closeRequest = (): void => {
      if (request && notices > 0 && answers === 0 && (request.kind === 'routed' || passedOn(request)))
        hidden.add(request.id);
    };
    for (const item of list) {
      if (item.kind === 'reply') {
        if (isQuotaNotice(item.message)) {
          hidden.add(item.id);
          notices += 1;
        } else answers += 1;
        continue;
      }
      closeRequest();
      request = item;
      notices = 0;
      answers = 0;
    }
    closeRequest();
  }
  return hidden.size ? items.filter((item) => !hidden.has(item.id)) : items;
}
