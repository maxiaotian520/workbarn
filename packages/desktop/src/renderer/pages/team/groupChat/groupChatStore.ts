import { useEffect, useState } from 'react';
import { ipcBridge } from '@/common';
import type { TMessage } from '@/common/chat/chatLib';
import type { ITeamRunAck } from '@/common/types/team/teamTypes';
import { messageText } from '@renderer/hooks/editResend/useEditResend';
import {
  GroupRoundError,
  type DeliverOptions,
  type GroupMember,
  type GroupRoundDeps,
  type GroupRoundProgress,
  type GroupRoundRecord,
  type GroupRoundStep,
} from './groupRound';
import { withHandoff } from './teamHandoff';
import { isQuotaNotice, matchesVisibleText } from './timelineItems';

const MAX_RECORDS = 400;
/** A member turn longer than this is treated as stuck, so the round reports instead of waiting forever. */
const TURN_TIMEOUT_MS = 45 * 60_000;
const CHANGED_EVENT = 'workbarn:group-chat-changed';

const modeKey = (teamId: string): string => `workbarn.groupChat.${teamId}`;
const recordsKey = (teamId: string): string => `workbarn.groupChat.${teamId}.rounds`;

const read = <T>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};
const write = (key: string, value: unknown): void => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Storage full or unavailable: the setting simply does not persist. */
  }
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
};

export const readGroupChatEnabled = (teamId: string): boolean =>
  read<{ enabled?: boolean }>(modeKey(teamId), {}).enabled === true;
const autoKey = (teamId: string): string => `workbarn.groupChat.${teamId}.auto`;
/** Auto with group chat off: Workbarn picks which member answers each message, with its model and effort. */
export const readTeamAuto = (teamId: string): boolean => read<{ on?: boolean }>(autoKey(teamId), {}).on === true;
export const setTeamAuto = (teamId: string, on: boolean): void => write(autoKey(teamId), { on });

/**
 * Turns group chat on or off. Group chat and Auto exclude each other (the members answer together, so Auto has no
 * one to pick): switching group chat on turns Auto off. Returns true when it did, so the caller can say so.
 */
export const setGroupChatEnabled = (teamId: string, enabled: boolean): boolean => {
  // Switching group chat off also stops a round in progress, so it cannot keep messaging members afterwards.
  if (!enabled) cancelGroupRound(teamId);
  const autoTurnedOff = enabled && readTeamAuto(teamId);
  if (autoTurnedOff) write(autoKey(teamId), { on: false });
  write(modeKey(teamId), { enabled });
  return autoTurnedOff;
};

const mutedKey = (teamId: string): string => `workbarn.groupChat.${teamId}.muted`;

/**
 * Members the user muted (e.g. out of quota until it resets): they get no group round steps, cannot be talked to and
 * are named to the member who answers, so it does not hand them work. Unmuting brings them back.
 */
export const readMutedSlots = (teamId: string): string[] => {
  const rows = read<unknown>(mutedKey(teamId), []);
  return Array.isArray(rows) ? rows.filter((row): row is string => typeof row === 'string') : [];
};
export const setMemberMuted = (teamId: string, slotId: string, muted: boolean): void => {
  const current = readMutedSlots(teamId).filter((row) => row !== slotId);
  // Unmuting also ends an automatic quota mute; the same notice does not mute the member again (it stays seen).
  if (!muted) {
    const quota = readQuota(teamId);
    writeQuota(teamId, { ...quota, slots: quota.slots.filter((row) => row !== slotId) });
  }
  write(mutedKey(teamId), muted ? [...current, slotId] : current);
};

const quotaKey = (teamId: string): string => `workbarn.groupChat.${teamId}.quota`;
/** Out-of-usage notices already acted on, kept at most this many. */
const MAX_SEEN_NOTICES = 200;
/** `slots`: members muted automatically because they ran out of usage; `seen`: notice ids already acted on. */
type QuotaState = { slots: string[]; seen: string[] };
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((row): row is string => typeof row === 'string') : [];
const readQuota = (teamId: string): QuotaState => {
  const raw = read<{ slots?: unknown; seen?: unknown }>(quotaKey(teamId), {});
  return { slots: strings(raw.slots), seen: strings(raw.seen) };
};
const writeQuota = (teamId: string, state: QuotaState): void =>
  write(quotaKey(teamId), { slots: state.slots, seen: state.seen.slice(-MAX_SEEN_NOTICES) });

/** Members muted automatically because they ran out of usage (shown with their own hint). */
export const readQuotaMutedSlots = (teamId: string): string[] => readQuota(teamId).slots;
/** Whether the out-of-usage notice with this id was already acted on. */
export const isQuotaNoticeSeen = (teamId: string, noticeId: string): boolean =>
  readQuota(teamId).seen.includes(noticeId);

/**
 * Mutes a member that ran out of usage (an out-of-usage notice, or a group round step that got one). Returns false
 * when it was already muted. `noticeId` marks the notice as handled, so unmuting later is not undone by it.
 */
export function muteForQuota(teamId: string, slotId: string, noticeId?: string): boolean {
  const state = readQuota(teamId);
  const seen = noticeId && !state.seen.includes(noticeId) ? [...state.seen, noticeId] : state.seen;
  const already = readMutedSlots(teamId).includes(slotId);
  writeQuota(teamId, { slots: already || state.slots.includes(slotId) ? state.slots : [...state.slots, slotId], seen });
  if (already) return false;
  write(mutedKey(teamId), [...readMutedSlots(teamId), slotId]);
  return true;
}

/** Hidden note for the member who answers: which teammates are muted and must not be given work or waited for. */
export const mutedNote = (names: string[]): string =>
  names.length
    ? `These teammates are muted by the user for now: ${names.join(', ')}. Do not send them messages or tasks, and ` +
      'do not wait for them; do their part yourself or with the other teammates.'
    : '';

export const readGroupRecords = (teamId: string): GroupRoundRecord[] => {
  const rows = read<unknown>(recordsKey(teamId), []);
  return Array.isArray(rows) ? (rows as GroupRoundRecord[]) : [];
};
export const addGroupRecord = (teamId: string, entry: GroupRoundRecord): void =>
  write(recordsKey(teamId), [...readGroupRecords(teamId), entry].slice(-MAX_RECORDS));

/**
 * The round in progress, saved step by step. A restart of Workbarn (an install, a crash) ends the round in this
 * window; what is saved here lets the group chat go on from where it stopped the next time it opens.
 */
export type SavedGroupRound = {
  hostSlotId: string;
  otherSlotIds: string[];
  question: string;
  startedAt: number;
  steps: GroupRoundProgress;
};
const savedRoundKey = (teamId: string): string => `workbarn.groupChat.${teamId}.active`;
export const readSavedGroupRound = (teamId: string): SavedGroupRound | null => {
  const saved = read<SavedGroupRound | null>(savedRoundKey(teamId), null);
  return saved && typeof saved === 'object' && typeof saved.hostSlotId === 'string' && saved.steps ? saved : null;
};
export const saveGroupRound = (teamId: string, round: SavedGroupRound): void => {
  try {
    localStorage.setItem(savedRoundKey(teamId), JSON.stringify(round));
  } catch {
    /* Storage full or unavailable: this round simply cannot be resumed. */
  }
};
export const saveGroupRoundStep = (teamId: string, key: string, step: GroupRoundStep): void => {
  const saved = readSavedGroupRound(teamId);
  if (saved) saveGroupRound(teamId, { ...saved, steps: { ...saved.steps, [key]: step } });
};
export const clearSavedGroupRound = (teamId: string): void => {
  try {
    localStorage.removeItem(savedRoundKey(teamId));
  } catch {
    /* Nothing saved. */
  }
};

/** The round in progress per team, shared by every view of that team. */
type RoundState = { phase: 'draft' | 'review' | 'integrate'; hostSlotId: string } | null;
const rounds = new Map<string, RoundState>();
const controllers = new Map<string, AbortController>();
export const readGroupRound = (teamId: string): RoundState => rounds.get(teamId) ?? null;
export const setGroupRound = (teamId: string, state: RoundState): void => {
  rounds.set(teamId, state);
  window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
};

/**
 * Claims the team for a new round. Returns `null` while another round still runs; otherwise the signal that stops
 * this round and the function that releases the team when it ends.
 */
export function beginGroupRound(
  teamId: string,
  hostSlotId: string
): { signal: AbortSignal; release: () => void } | null {
  if (controllers.has(teamId)) return null;
  const controller = new AbortController();
  controllers.set(teamId, controller);
  setGroupRound(teamId, { phase: 'draft', hostSlotId });
  return {
    signal: controller.signal,
    release: () => {
      if (controllers.get(teamId) !== controller) return;
      controllers.delete(teamId);
      setGroupRound(teamId, null);
    },
  };
}

/** Stops the team's running round: no further member is asked. A member already answering finishes its own turn. */
export function cancelGroupRound(teamId: string): void {
  controllers.get(teamId)?.abort();
}

type GroupChatState = {
  enabled: boolean;
  /** Auto is on (only takes effect while group chat is off). */
  auto: boolean;
  records: GroupRoundRecord[];
  round: RoundState;
  muted: string[];
  /** The muted members that were muted automatically because they ran out of usage. */
  quotaMuted: string[];
};
const snapshotOf = (teamId: string): GroupChatState => ({
  enabled: readGroupChatEnabled(teamId),
  auto: readTeamAuto(teamId),
  records: readGroupRecords(teamId),
  round: readGroupRound(teamId),
  muted: readMutedSlots(teamId),
  quotaMuted: readQuotaMutedSlots(teamId),
});

/** Re-renders whenever the group chat switch, records, round progress or muted members change. */
export function useGroupChatState(teamId: string): GroupChatState {
  const [state, setState] = useState(() => snapshotOf(teamId));
  useEffect(() => {
    const refresh = (): void => setState(snapshotOf(teamId));
    refresh();
    window.addEventListener(CHANGED_EVENT, refresh);
    return () => window.removeEventListener(CHANGED_EVENT, refresh);
  }, [teamId]);
  return state;
}

/** Slack for clock rounding between the app and the backend on the same machine. */
const CLOCK_SLACK_MS = 1000;

/**
 * The member's rows for one step, oldest first. The step starts at the member's bubble showing `visible` that is
 * closest to `since` and ends at the next request bubble; without that bubble it starts at `since`.
 */
function stepRows(items: TMessage[], since: number, visible?: string): TMessage[] {
  let from = since - CLOCK_SLACK_MS;
  let until = Number.POSITIVE_INFINITY;
  let anchorId: string | undefined;
  if (visible) {
    let best: TMessage | undefined;
    for (const row of items) {
      if (row.type !== 'text' || row.position !== 'right') continue;
      const at = row.created_at ?? 0;
      if (at < from || !matchesVisibleText(messageText(row) ?? '', visible)) continue;
      if (!best || Math.abs(at - since) < Math.abs((best.created_at ?? 0) - since)) best = row;
    }
    if (best) {
      from = best.created_at ?? from;
      anchorId = best.id;
      // Whatever the member was asked next is a later step, not part of this reply.
      const next = items
        .filter((row) => row.id !== anchorId && row.type === 'text' && row.position === 'right')
        .map((row) => row.created_at ?? 0)
        .filter((at) => at >= from);
      if (next.length) until = Math.min(...next);
    }
  }
  return items
    .filter((row) => row.id !== anchorId && row.position !== 'right')
    .filter((row) => (row.created_at ?? 0) >= from && (row.created_at ?? 0) < until)
    .toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
}

/** Assistant reply text a member wrote for one step (see `stepRows`), oldest first. */
export function replyTextAfter(items: TMessage[], since: number, visible?: string): string {
  return stepRows(items, since, visible)
    .filter((row) => row.type === 'text' && row.position === 'left')
    .filter((row) => (row.content as { teammateMessage?: boolean }).teammateMessage !== true)
    .map((row) => messageText(row))
    .filter((text): text is string => Boolean(text?.trim()))
    .join('\n\n');
}

/**
 * True when the step ended in an error: the backend keeps text written before an error but marks it `error`, and
 * adds an error tip. Text written before the error is then a fragment, not an answer. Only the end counts: after a
 * restart cut a turn off, the backend's team queue may go on and finish the answer after the error.
 */
export function stepEndedInError(items: TMessage[], since: number, visible?: string): boolean {
  const last = stepRows(items, since, visible).findLast((row) => row.type === 'text' || isErrorTip(row));
  return Boolean(last && ((last.type === 'text' && last.status === 'error') || isErrorTip(last)));
}
const isErrorTip = (row: TMessage): boolean =>
  row.type === 'tips' && (row.content as { type?: string }).type === 'error';

/** Whether the member wrote an out-of-usage notice since `since` (its latest rows are enough). */
async function wroteQuotaNotice(member: GroupMember, since: number): Promise<boolean> {
  try {
    const result = await ipcBridge.database.getConversationMessages.invoke({
      conversation_id: member.conversationId,
      limit: 20,
    });
    return result.items.some((row) => (row.created_at ?? 0) >= since - CLOCK_SLACK_MS && isQuotaNotice(row));
  } catch {
    return false;
  }
}

/** Work states in which a member is busy with something, so a group step sent now would mix into it. */
const BUSY_STATES = new Set(['queued', 'starting', 'running']);

/** The first of `members` that is still working on something, if any; unknown state counts as free. */
export async function firstBusyMember(teamId: string, members: GroupMember[]): Promise<GroupMember | undefined> {
  try {
    const state = await ipcBridge.team.getRunState.invoke({ team_id: teamId });
    const busy = new Set(
      (state.slot_work ?? []).filter((slot) => BUSY_STATES.has(slot.state)).map((slot) => slot.slot_id)
    );
    return members.find((member) => busy.has(member.slotId));
  } catch {
    return undefined;
  }
}

/** How often the member's work state is re-read while waiting, in case an event was missed. */
const WORK_POLL_MS = 10_000;
/** Events often come in bursts; the work state is read once they settle. */
const CHECK_DEBOUNCE_MS = 200;
/** Older history than this many pages is never part of a reply that has just finished. */
const REPLY_MAX_PAGES = 5;
/** An empty reply is read once more after this, in case the last text was still being saved. */
const EMPTY_REPLY_RETRY_MS = 1500;

/**
 * Sends one message and waits until the member has handled it. Turn-end events cannot say which message a turn
 * consumed (an older turn of the same member in the same team run looks the same), and none of the events or the
 * work state say reliably whether this message's turn succeeded. So events only prompt a read of the backend's
 * authoritative work state: once the member has nothing queued or running after the send was accepted, this
 * message has been handled. Whether it produced an answer is judged from the reply itself (see `runGroupRound`).
 * A paused member counts as stopped and a member whose runtime failed as failed. Cancelling while the send is
 * still on its way waits for the backend's answer, so an accepted message is never reported as unsent.
 */
export function deliverAndWait(
  teamId: string,
  member: GroupMember,
  send: () => Promise<ITeamRunAck>,
  { signal, onAccepted }: DeliverOptions,
  timeoutMs = TURN_TIMEOUT_MS,
  pollMs = WORK_POLL_MS
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new GroupRoundError('cancelled', member.name));
      return;
    }
    let runId: string | null = null;
    let settled = false;
    let cancelRequested = false;
    let checking = false;
    let checkAgain = false;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const offs: Array<() => void> = [];

    const onAbort = (): void => {
      // Still sending: the backend may accept it, so wait for its answer before letting go of the round.
      if (runId === null) cancelRequested = true;
      else finish(new GroupRoundError('cancelled', member.name));
    };
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      for (const off of offs) off();
      clearTimeout(timer);
      clearTimeout(debounce);
      clearInterval(poll);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve();
    };
    const check = async (): Promise<void> => {
      if (settled || runId === null) return;
      if (checking) {
        checkAgain = true;
        return;
      }
      checking = true;
      try {
        // Read after the send was accepted, so the state already includes this message.
        const state = await ipcBridge.team.getRunState.invoke({ team_id: teamId });
        const work = state.slot_work?.find((slot) => slot.slot_id === member.slotId);
        if (work?.state === 'paused') finish(new GroupRoundError('stopped', member.name));
        else if (work?.state === 'blocked' && work.blocked_reason !== 'runtime_starting') {
          finish(new GroupRoundError('failed', member.name));
        } else if (work?.state === 'idle') finish();
      } catch {
        // Unreadable right now: the next event or poll reads it again.
      } finally {
        checking = false;
      }
      if (checkAgain && !settled) {
        checkAgain = false;
        void check();
      }
    };
    const soon = (): void => {
      clearTimeout(debounce);
      debounce = setTimeout(() => void check(), CHECK_DEBOUNCE_MS);
    };
    const onMemberEvent = (event: { team_id: string; slot_id: string }): void => {
      if (event.team_id === teamId && event.slot_id === member.slotId) soon();
    };
    offs.push(
      ipcBridge.team.childTurnCompleted.on(onMemberEvent),
      ipcBridge.team.childTurnCancelled.on(onMemberEvent),
      // A turn that fails to start reports no turn end, only this member's status.
      ipcBridge.team.agentStatusChanged.on(onMemberEvent),
      ipcBridge.team.slotWorkChanged.on((event) => {
        if (event.team_id === teamId && event.slot_work.slot_id === member.slotId) soon();
      })
    );
    signal.addEventListener('abort', onAbort);
    const timer = setTimeout(() => finish(new GroupRoundError('timeout', member.name)), timeoutMs);
    const poll = setInterval(() => void check(), pollMs);
    send().then(
      (ack) => {
        if (settled) return;
        runId = ack.run.team_run_id;
        onAccepted?.();
        if (cancelRequested) {
          finish(new GroupRoundError('cancelled', member.name));
          return;
        }
        void check();
      },
      (error: unknown) => finish(error instanceof Error ? error : new Error(String(error)))
    );
  });
}

/** Rejects with `cancelled` as soon as `signal` aborts; the work itself is left to finish on its own. */
function untilCancelled<T>(work: Promise<T>, signal: AbortSignal, member: GroupMember): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new GroupRoundError('cancelled', member.name));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** The real team transport behind a group round. */
export function teamRoundDeps(teamId: string): Omit<GroupRoundDeps, 'record' | 'onPhase' | 'onReviewFailed'> {
  return {
    now: () => Date.now(),
    deliver: (member, text, files, options) => {
      // A member that joined a conversation gets that conversation so far with its first message.
      const input = withHandoff(teamId, member.slotId, text);
      const sentAt = Date.now();
      return deliverAndWait(
        teamId,
        member,
        () =>
          member.isLeader
            ? ipcBridge.team.sendMessage.invoke({ team_id: teamId, input, files })
            : ipcBridge.team.sendMessageToAgent.invoke({ team_id: teamId, slot_id: member.slotId, input, files }),
        options
      ).catch(async (error: unknown) => {
        // A turn that failed because the member ran out of usage says so in its last rows.
        if (error instanceof GroupRoundError && error.code === 'failed' && (await wroteQuotaNotice(member, sentAt)))
          throw new GroupRoundError('quota', member.name);
        throw error;
      });
    },
    replyAfter: (member, since, { visible, signal }) => {
      const readReply = async (): Promise<string> => {
        const from = since - CLOCK_SLACK_MS;
        const items: TMessage[] = [];
        let before: string | undefined;
        // Page back until the history reaches the moment this step was sent, so a long turn is read in full.
        for (let page = 0; page < REPLY_MAX_PAGES && !signal.aborted; page += 1) {
          const result = await ipcBridge.database.getConversationMessages.invoke({
            conversation_id: member.conversationId,
            limit: 100,
            before,
          });
          items.push(...result.items);
          const reachedStart = result.items.some((row) => (row.created_at ?? 0) < from);
          if (reachedStart || !result.has_more_before || !result.oldest_cursor) break;
          before = result.oldest_cursor;
        }
        // Text written before an error is a fragment: the step failed, whatever it says.
        // An out-of-usage notice is its own failure: the member is muted and the round goes on without it.
        if (stepEndedInError(items, since, visible))
          throw new GroupRoundError(
            stepRows(items, since, visible).some(isQuotaNotice) ? 'quota' : 'failed',
            member.name
          );
        return replyTextAfter(items, since, visible);
      };
      const readWithRetry = async (): Promise<string> => {
        const first = await readReply();
        if (first.trim() || signal.aborted) return first;
        await new Promise((resolve) => setTimeout(resolve, EMPTY_REPLY_RETRY_MS));
        return readReply();
      };
      return untilCancelled(readWithRetry(), signal, member);
    },
    waitIdle: async (member, signal) => {
      for (let wait = 0; wait < RESUME_MAX_WAITS; wait += 1) {
        // Still on the step it was given before the restart: wait for that work to end, as after a send.
        if (await firstBusyMember(teamId, [member])) {
          await deliverAndWait(teamId, member, () => Promise.resolve(RESUMED_ACK), { signal });
        }
        // Right after a restart the team queue may not have picked the work up again yet: idle must last a while.
        await pause(RESUME_SETTLE_MS, signal, member);
        if (!(await firstBusyMember(teamId, [member]))) return;
      }
    },
    wasDelivered: async (member, step) => {
      try {
        const page = await ipcBridge.database.getConversationMessages.invoke({
          conversation_id: member.conversationId,
          limit: 100,
        });
        return page.items.some(
          (row) =>
            row.type === 'text' &&
            row.position === 'right' &&
            (row.created_at ?? 0) >= step.at - CLOCK_SLACK_MS &&
            matchesVisibleText(messageText(row) ?? '', step.visible)
        );
      } catch {
        // Unknown: better wait for an answer than send the step a second time.
        return true;
      }
    },
  };
}

/** A resumed step was accepted before the restart; waiting for it uses the same idle check as after a send. */
const RESUMED_ACK = { run: { team_run_id: 'resumed' } } as ITeamRunAck;
/** How long a member must stay idle after a restart before its reply counts as finished. */
const RESUME_SETTLE_MS = 20_000;
/** Times a resumed step waits for the member to become idle and stay so, before the reply is read anyway. */
const RESUME_MAX_WAITS = 4;

const pause = (ms: number, signal: AbortSignal, member: GroupMember): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new GroupRoundError('cancelled', member.name));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new GroupRoundError('cancelled', member.name));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
