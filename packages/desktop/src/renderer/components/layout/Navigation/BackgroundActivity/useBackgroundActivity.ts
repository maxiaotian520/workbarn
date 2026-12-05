import { useMemo, useSyncExternalStore } from 'react';
import { useConversationRunningIds } from '@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';
import {
  getLocalActivitySnapshot,
  subscribeLocalActivity,
  type BackgroundStep,
  type HistoryLoad,
} from './activityStore';

/** Everything one conversation is doing in the background right now. */
export type ActivityRow = {
  conversationId: string;
  /** Its agent is answering. */
  generating: boolean;
  /** Its agent is waiting for the user to allow something. */
  waitingConfirmation: boolean;
  /** Sub-agents and background commands still running. */
  backgroundSteps: BackgroundStep[];
  /** Its message list is paging through history. */
  historyLoad?: HistoryLoad;
  /** When this conversation was first seen busy (ms). */
  since: number;
};

export type ActivityLevel = 'alert' | 'waiting' | 'running';

/** What a row needs from the user: a warning first, then a pending confirmation, then plain work. */
export const activityLevel = (row: ActivityRow): ActivityLevel =>
  row.historyLoad?.alert ? 'alert' : row.waitingConfirmation ? 'waiting' : 'running';

const LEVEL_ORDER: Record<ActivityLevel, number> = { alert: 0, waiting: 1, running: 2 };

export type ActivitySources = {
  generating: ReadonlySet<string>;
  waitingConfirmation: ReadonlySet<string>;
  backgroundSteps: ReadonlyMap<string, BackgroundStep[]>;
  historyLoad: ReadonlyMap<string, HistoryLoad>;
};

/**
 * One row per busy conversation, the ones that need attention first, then the longest running.
 * `firstSeen` remembers when each conversation became busy and is kept in step with the rows.
 */
export function buildActivityRows(
  sources: ActivitySources,
  firstSeen: Map<string, number>,
  now: number
): ActivityRow[] {
  const ids = new Set<string>([
    ...sources.generating,
    ...sources.waitingConfirmation,
    ...sources.backgroundSteps.keys(),
    ...sources.historyLoad.keys(),
  ]);
  for (const id of firstSeen.keys()) if (!ids.has(id)) firstSeen.delete(id);
  const rows: ActivityRow[] = [];
  for (const id of ids) {
    if (!firstSeen.has(id)) firstSeen.set(id, now);
    rows.push({
      conversationId: id,
      generating: sources.generating.has(id),
      waitingConfirmation: sources.waitingConfirmation.has(id),
      backgroundSteps: sources.backgroundSteps.get(id) ?? [],
      historyLoad: sources.historyLoad.get(id),
      since: firstSeen.get(id)!,
    });
  }
  return rows.toSorted((a, b) => LEVEL_ORDER[activityLevel(a)] - LEVEL_ORDER[activityLevel(b)] || a.since - b.since);
}

const firstSeenById = new Map<string, number>();

/** The conversations that are busy right now, for the tab bar's activity button and tab marks. */
export function useBackgroundActivity(): ActivityRow[] {
  const { generating, waitingConfirmation } = useConversationRunningIds();
  const local = useSyncExternalStore(subscribeLocalActivity, getLocalActivitySnapshot, getLocalActivitySnapshot);
  return useMemo(
    () =>
      buildActivityRows(
        {
          generating,
          waitingConfirmation,
          backgroundSteps: local.backgroundSteps,
          historyLoad: local.historyLoad,
        },
        firstSeenById,
        Date.now()
      ),
    [generating, waitingConfirmation, local]
  );
}
