import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ipcBridge } from '@/common';
import type { TMessage } from '@/common/chat/chatLib';
import type { TurnSetting } from '@/common/platformTypes';
import { getLatestConfigOptions } from '@/renderer/hooks/agent/useAcpConfigOptions';
import {
  TURN_SLACK_MS,
  combineSettings,
  settingAt,
  settingFromExtra,
  settingFromOptions,
  takeAutoPick,
  trustedSetting,
} from './turnSettings';

/**
 * The model and effort each turn of a conversation started with, shared by every view of it. Whatever shows the
 * conversation records a turn when it starts (`useTurnRecorder`: the message list and the send box, so the multi-part
 * view is covered too); the message list, the multi-part timeline and the background step list read them
 * (`useTurnLookup`, `useLatestTurnSetting`). Kept in Workbarn's own store (`data\platform\turns`).
 */

type ConversationInfo = { rootId: string; backend?: string; extra: Record<string, unknown> };
type Entry = {
  turns: TurnSetting[];
  info?: ConversationInfo;
  loading: Promise<void>;
  /** When a recorder last claimed a turn start (set at once, before the record is written). */
  claimedAt?: number;
};

const NO_TURNS: TurnSetting[] = [];
const NO_STARTS: number[] = [];
/** A conversation opened while it answers is recorded then only when its last record is older than this. */
export const MID_TURN_GAP_MS = 30 * 60 * 1000;
/** Two recorders of one conversation (list and send box) see the same start: the second one within this is skipped. */
const SAME_START_MS = 5000;

const entries = new Map<string, Entry>();
const versions = new Map<string, number>();
const listeners = new Set<() => void>();

const notify = (conversationId: string): void => {
  versions.set(conversationId, (versions.get(conversationId) ?? 0) + 1);
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const readTurns = async (conversationId: string): Promise<TurnSetting[]> => {
  const rows = await window.workbarnAPI?.request('turnSettings', { conversationId }).catch((): undefined => undefined);
  // Older records could carry another agent's model (read from a sibling part of the thread): not shown.
  return Array.isArray(rows) ? (rows as TurnSetting[]).filter(trustedSetting) : [];
};

const readInfo = async (conversationId: string): Promise<ConversationInfo> => {
  try {
    const conversation = await ipcBridge.conversation.get.invoke({ id: conversationId });
    const extra = ((conversation as { extra?: unknown } | null)?.extra ?? {}) as Record<string, unknown>;
    const thread = extra.workbarn_thread;
    const backend = typeof extra.backend === 'string' && extra.backend ? extra.backend : undefined;
    return { rootId: typeof thread === 'string' && thread ? thread : conversationId, backend, extra };
  } catch {
    return { rootId: conversationId, extra: {} };
  }
};

const sorted = (rows: TurnSetting[]): TurnSetting[] => rows.toSorted((a, b) => a.at - b.at);

/** Starts loading a conversation's recorded turns and details once; later calls return the same entry. */
function ensureLoaded(conversationId: string): Entry {
  const known = entries.get(conversationId);
  if (known) return known;
  const entry: Entry = { turns: NO_TURNS, loading: Promise.resolve() };
  entries.set(conversationId, entry);
  entry.loading = Promise.all([readTurns(conversationId), readInfo(conversationId)]).then(([rows, info]) => {
    entry.info = info;
    // Nothing to show changes when the conversation has no recorded turns: no re-render (lists are costly).
    if (!rows.length) return;
    const atKnown = new Set(entry.turns.map((row) => row.at));
    entry.turns = sorted([...entry.turns, ...rows.filter((row) => !atKnown.has(row.at))]);
    notify(conversationId);
  });
  return entry;
}

const turnsOf = (conversationId: string): TurnSetting[] => entries.get(conversationId)?.turns ?? NO_TURNS;

/**
 * The settings the conversation has now: what its agent reports, the stored ones filling the gaps. `includePending`
 * false leaves out values accepted for the next turn (when looking back at the turn that runs now).
 */
export function currentTurnSetting(
  conversationId: string,
  at: number,
  { includePending = true }: { includePending?: boolean } = {}
): TurnSetting | null {
  const info = entries.get(conversationId)?.info;
  return combineSettings(
    settingFromOptions(getLatestConfigOptions(conversationId, { includePending }), at, info?.backend),
    settingFromExtra(info?.extra, at)
  );
}

/**
 * A turn that started before its agent reported its settings was recorded from the stored ones, which can be stale
 * (they are not kept up to date by every switch). Once the agent has reported them, the record takes those instead.
 */
function confirmStoredTurn(conversationId: string, startedAt: number): void {
  const last = turnsOf(conversationId).at(-1);
  // Only the record of the turn that just ended (an older one may have run with other settings).
  if (!last || last.at < startedAt || last.source !== 'stored') return;
  const live = currentTurnSetting(conversationId, last.at, { includePending: false });
  if (live?.source !== 'agent') return;
  recordTurn(conversationId, last.auto ? { ...live, auto: last.auto } : live);
}

function recordTurn(conversationId: string, entry: TurnSetting): void {
  if (!trustedSetting(entry)) return;
  const known = ensureLoaded(conversationId);
  known.turns = sorted([...known.turns.filter((row) => row.at !== entry.at), entry]);
  notify(conversationId);
  void window.workbarnAPI
    ?.request('turnSettingsNote', { conversationId, entry: entry as unknown as Record<string, unknown> })
    .catch((): undefined => undefined);
}

/** Test helper: forgets everything loaded. */
export function resetTurnStore(): void {
  entries.clear();
  versions.clear();
}

/**
 * Records the model and effort (and what Auto chose) when a turn of the conversation starts. A conversation opened
 * while it answers is recorded at once unless it has a recent record. Safe to mount more than once per conversation.
 */
export function useTurnRecorder(conversationId: string | undefined, isProcessing: boolean): void {
  const processing = useRef(isProcessing);
  processing.current = isProcessing;
  const was = useRef<boolean | null>(null);

  const observe = useCallback(() => {
    if (!conversationId) return;
    const entry = entries.get(conversationId);
    if (!entry?.info) return;
    const now = processing.current;
    const previous = was.current;
    if (previous === now) return;
    was.current = now;
    if (!now) {
      if (previous && entry.claimedAt) confirmStoredTurn(conversationId, entry.claimedAt);
      return;
    }
    const at = Date.now();
    const lastAt = Math.max(turnsOf(conversationId).at(-1)?.at ?? 0, entry.claimedAt ?? 0);
    if (at - lastAt < (previous === null ? MID_TURN_GAP_MS : SAME_START_MS)) return;
    // Claimed at once, so a second recorder of the conversation skips this start while the details are re-read.
    entry.claimedAt = at;
    // The stored settings may have changed since they were loaded (a switch, a worker that changed brand).
    void readInfo(conversationId).then((info) => {
      entry.info = info;
      const setting = currentTurnSetting(conversationId, at);
      if (!setting) return;
      const pick = takeAutoPick(conversationId, info.rootId, info.backend, at);
      recordTurn(
        conversationId,
        pick
          ? { ...setting, auto: { backend: pick.backend, model: pick.model, effort: pick.effort, reason: pick.reason } }
          : setting
      );
    });
  }, [conversationId]);

  useEffect(() => {
    was.current = null;
    if (!conversationId) return undefined;
    let live = true;
    void ensureLoaded(conversationId).loading.then(() => {
      if (live) observe();
    });
    return () => {
      live = false;
    };
  }, [conversationId, observe]);

  useEffect(() => {
    observe();
  }, [isProcessing, observe]);
}

/** When each user message was created (the start of each turn), oldest first. */
const userMessageTimes = (list: TMessage[]): number[] =>
  list
    .filter((message) => message.position === 'right' && message.type === 'text')
    .map((message) => message.created_at ?? 0)
    .filter((at) => at > 0)
    .toSorted((a, b) => a - b);

/** The settings of the turn a row created at `createdAt` belongs to, given the conversation's turn starts. */
export function settingForRow(
  conversationId: string,
  turnStarts: number[],
  createdAt: number
): TurnSetting | undefined {
  const newest = turnStarts.at(-1) ?? 0;
  const turnStart = turnStarts.findLast((at) => at <= createdAt + TURN_SLACK_MS) ?? 0;
  const recorded = settingAt(turnsOf(conversationId), createdAt);
  // A record made before this row's turn started belongs to an earlier turn.
  if (recorded && recorded.at >= turnStart - TURN_SLACK_MS) return recorded;
  return turnStart >= newest ? (currentTurnSetting(conversationId, createdAt) ?? undefined) : undefined;
}

export type TurnLookup = (conversationId: string, createdAt: number) => TurnSetting | undefined;

/**
 * Finds the settings of the turn a row belongs to, for the conversations whose messages are given (conversation id →
 * its loaded messages). Re-renders when one of them gets a turn recorded.
 */
export function useTurnLookup(lists: Record<string, TMessage[]>): TurnLookup {
  const ids = useMemo(() => Object.keys(lists).toSorted(), [lists]);
  useEffect(() => {
    // Loads each conversation once; later calls only look it up.
    for (const id of ids) ensureLoaded(id);
  }, [ids]);
  const snapshot = useCallback(() => ids.map((id) => versions.get(id) ?? 0).join(','), [ids]);
  const version = useSyncExternalStore(subscribe, snapshot, snapshot);
  const starts = useMemo(
    () => Object.fromEntries(Object.entries(lists).map(([id, list]) => [id, userMessageTimes(list)])),
    [lists]
  );
  return useCallback(
    (conversationId: string, createdAt: number) => {
      void version;
      return settingForRow(conversationId, starts[conversationId] ?? NO_STARTS, createdAt);
    },
    [starts, version]
  );
}

export type TurnSettingsView = {
  /** The settings of the turn a row created at `createdAt` belongs to. */
  settingFor: (createdAt: number) => TurnSetting | undefined;
};

/** Records the turns of one conversation and finds the settings of the turn each of its rows belongs to. */
export function useTurnSettings(
  conversationId: string | undefined,
  isProcessing: boolean,
  list: TMessage[]
): TurnSettingsView {
  useTurnRecorder(conversationId, isProcessing);
  const lists = useMemo(() => (conversationId ? { [conversationId]: list } : {}), [conversationId, list]);
  const lookup = useTurnLookup(lists);
  const settingFor = useCallback(
    (createdAt: number) => (conversationId ? lookup(conversationId, createdAt) : undefined),
    [conversationId, lookup]
  );
  return useMemo(() => ({ settingFor }), [settingFor]);
}

/** The settings of a conversation's newest turn (for what runs now, e.g. its background sub-agents). */
export function useLatestTurnSetting(conversationId: string | undefined): TurnSetting | undefined {
  // Re-reads once the conversation's details are loaded (the store notifies only when it has recorded turns).
  const [loaded, setLoaded] = useState('');
  useEffect(() => {
    if (!conversationId) return undefined;
    let live = true;
    void ensureLoaded(conversationId).loading.then(() => {
      if (live) setLoaded(conversationId);
    });
    return () => {
      live = false;
    };
  }, [conversationId]);
  const snapshot = useCallback(() => (conversationId ? (versions.get(conversationId) ?? 0) : -1), [conversationId]);
  const version = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => {
    void version;
    void loaded;
    if (!conversationId) return undefined;
    return turnsOf(conversationId).at(-1) ?? currentTurnSetting(conversationId, Date.now()) ?? undefined;
  }, [conversationId, loaded, version]);
}
