import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ipcBridge } from '@/common';
import type { TMessage } from '@/common/chat/chatLib';
import type { TurnSetting } from '@/common/platformTypes';
import { getLatestConfigOptions } from '@/renderer/hooks/agent/useAcpConfigOptions';
import { TURN_SLACK_MS, settingAt, settingFromExtra, settingFromOptions, takeAutoPick } from './turnSettings';

type ConversationInfo = { rootId: string; backend?: string; extra: Record<string, unknown> };

const readTurns = async (conversationId: string): Promise<TurnSetting[]> => {
  const rows = await window.workbarnAPI?.request('turnSettings', { conversationId }).catch((): undefined => undefined);
  return Array.isArray(rows) ? (rows as TurnSetting[]) : [];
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

/** When each user message was created (the start of each turn), oldest first. */
const userMessageTimes = (list: TMessage[]): number[] =>
  list
    .filter((message) => message.position === 'right' && message.type === 'text')
    .map((message) => message.created_at ?? 0)
    .filter((at) => at > 0)
    .toSorted((a, b) => a - b);

const NO_TURNS: TurnSetting[] = [];

export type TurnSettingsView = {
  /** The settings of the turn a row created at `createdAt` belongs to. */
  settingFor: (createdAt: number) => TurnSetting | undefined;
};

/**
 * Records the model and effort each turn of a conversation starts with (and what Auto chose for it) when the turn
 * starts while the conversation is on screen, and finds them again for the rows of that turn. Rows of the newest
 * turn without a record (a turn started elsewhere, or before this was recorded) show the current settings.
 */
export function useTurnSettings(
  conversationId: string | undefined,
  isProcessing: boolean,
  list: TMessage[]
): TurnSettingsView {
  // Turns are state (rows re-render when one is added); the conversation info lives in a ref. Nothing re-renders
  // while loading unless the conversation has recorded turns: the message list is expensive to regroup.
  const [stored, setStored] = useState<{ id: string; rows: TurnSetting[] }>({ id: '', rows: [] });
  const turns = useMemo(() => (stored.id === conversationId ? stored.rows : NO_TURNS), [conversationId, stored]);
  const info = useRef<{ id: string; value: ConversationInfo } | null>(null);
  const wasProcessing = useRef<boolean | null>(null);
  const turnStarts = useMemo(() => userMessageTimes(list), [list]);
  const newestTurnAt = turnStarts.at(-1) ?? 0;
  const latest = useRef({ isProcessing, turns, newestTurnAt });
  latest.current = { isProcessing, turns, newestTurnAt };

  const infoOf = useCallback((): ConversationInfo | undefined => {
    const row = info.current;
    return row && conversationId && row.id === conversationId ? row.value : undefined;
  }, [conversationId]);

  const current = useCallback(
    (at: number): TurnSetting | null =>
      conversationId
        ? (settingFromOptions(getLatestConfigOptions(conversationId), at, infoOf()?.backend) ??
          settingFromExtra(infoOf()?.extra, at))
        : null,
    [conversationId, infoOf]
  );

  /** Handles a change of the running state once the conversation is loaded: records a turn that starts. */
  const observe = useCallback(() => {
    const conversation = infoOf();
    if (!conversationId || !conversation) return;
    const { isProcessing: processing, turns: rows, newestTurnAt: newest } = latest.current;
    const previous = wasProcessing.current;
    wasProcessing.current = processing;
    if (!processing) return;
    // A turn starts now, or was already running when the conversation was opened and has no record yet.
    const startedNow = previous === false;
    const unrecorded = previous === null && !rows.some((turn) => turn.at >= newest - TURN_SLACK_MS);
    if (!startedNow && !unrecorded) return;
    const at = startedNow ? Date.now() : newest || Date.now();
    const setting = current(at);
    if (!setting) return;
    const pick = takeAutoPick(conversationId, conversation.rootId, conversation.backend, Date.now());
    const entry: TurnSetting = pick
      ? { ...setting, auto: { backend: pick.backend, model: pick.model, effort: pick.effort, reason: pick.reason } }
      : setting;
    setStored((state) => ({
      id: conversationId,
      rows: [...(state.id === conversationId ? state.rows : []).filter((row) => row.at !== entry.at), entry].toSorted(
        (a, b) => a.at - b.at
      ),
    }));
    void window.workbarnAPI
      ?.request('turnSettingsNote', { conversationId, entry: entry as unknown as Record<string, unknown> })
      .catch((): undefined => undefined);
  }, [conversationId, current, infoOf]);

  useEffect(() => {
    wasProcessing.current = null;
    if (!conversationId) return undefined;
    let live = true;
    void Promise.all([readTurns(conversationId), readInfo(conversationId)]).then(([rows, value]) => {
      if (!live) return;
      info.current = { id: conversationId, value };
      if (rows.length) {
        latest.current = { ...latest.current, turns: rows };
        setStored({ id: conversationId, rows });
      }
      observe();
    });
    return () => {
      live = false;
    };
  }, [conversationId, observe]);

  useEffect(() => {
    observe();
  }, [isProcessing, observe]);

  const settingFor = useCallback(
    (createdAt: number): TurnSetting | undefined => {
      const turnStart = turnStarts.findLast((at) => at <= createdAt + TURN_SLACK_MS) ?? 0;
      const recorded = settingAt(turns, createdAt);
      // A record made before this row's turn started belongs to an earlier turn.
      if (recorded && recorded.at >= turnStart - TURN_SLACK_MS) return recorded;
      return turnStart >= newestTurnAt ? (current(createdAt) ?? undefined) : undefined;
    },
    [current, newestTurnAt, turnStarts, turns]
  );

  return useMemo(() => ({ settingFor }), [settingFor]);
}
