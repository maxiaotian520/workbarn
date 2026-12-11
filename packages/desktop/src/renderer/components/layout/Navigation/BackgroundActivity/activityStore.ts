import { ipcBridge } from '@/common';

/**
 * Work the app does without the user looking at it, reported by the pages that do it so the tab bar can show it:
 * sub-agents and background commands of open conversations, and message lists paging through their history.
 * (Whether an agent is answering comes from the conversation list store.)
 */

/** History pages a conversation asked for in the last minute, and whether that has gone on for too long. */
export type HistoryLoad = { perMinute: number; alert: boolean };

/** One sub-agent or command still running in a conversation, with enough to say what it is doing. */
export type BackgroundStep = {
  key: string;
  kind: 'subagent' | 'command' | 'step';
  title: string;
  /** In full: the sub-agent's task, or the command line. */
  text?: string;
  /** What a sub-agent is doing right now (its latest step). */
  latest?: string;
  /** A sub-agent's type and the model and effort its launch named (the rest comes from its parent's turn). */
  agentType?: string;
  model?: string;
  effort?: string;
  /** What the tool answered when it started, e.g. where a background command writes its output. */
  notice?: string;
  startedAt: number;
  /** Started to outlive the call that launched it, so it runs on while the agent does other things. */
  detached: boolean;
  /**
   * A background command that outlived the agent that started it (e.g. across an app restart): its stored row was
   * settled, but a process still writes this output file. Stopping it ends those processes, not the agent.
   */
  survivorPath?: string;
  /** A parallel agent (Auto worker) of the conversation: whether it runs or waits for its turn. */
  worker?: 'running' | 'queued';
};

export type LocalActivitySnapshot = {
  /** Conversation id → sub-agents and background commands still running. */
  backgroundSteps: ReadonlyMap<string, BackgroundStep[]>;
  /** Conversation id → history paging in progress. */
  historyLoad: ReadonlyMap<string, HistoryLoad>;
};

/** A conversation loading this many history pages a minute is shown as loading history. */
export const HISTORY_LOAD_BUSY_PER_MINUTE = 10;
/**
 * This many history pages within HISTORY_ALERT_WINDOW_MS is more than anyone scrolls: a list is reading its
 * conversation by itself. Shown as a warning and written to the log.
 */
export const HISTORY_LOAD_ALERT_COUNT = 90;
export const HISTORY_ALERT_WINDOW_MS = 180_000;
const MINUTE_MS = 60_000;
const REFRESH_MS = 5_000;

const listeners = new Set<() => void>();
let backgroundSteps = new Map<string, BackgroundStep[]>();
let historyLoad = new Map<string, HistoryLoad>();
let snapshot: LocalActivitySnapshot = { backgroundSteps, historyLoad };
const requestTimes = new Map<string, number[]>();
const alerted = new Set<string>();
let refreshTimer: ReturnType<typeof setInterval> | null = null;

const emit = (): void => {
  snapshot = { backgroundSteps, historyLoad };
  listeners.forEach((listener) => listener());
};

export const subscribeLocalActivity = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const getLocalActivitySnapshot = (): LocalActivitySnapshot => snapshot;

/** A conversation page reports which of its sub-agents and background commands still run (none: an empty list). */
export function publishBackgroundSteps(conversationId: string, steps: BackgroundStep[]): void {
  // The message list changes with every streamed word; only a real change is passed on to the tab bar.
  if (JSON.stringify(backgroundSteps.get(conversationId) ?? []) === JSON.stringify(steps)) return;
  backgroundSteps = new Map(backgroundSteps);
  if (steps.length) backgroundSteps.set(conversationId, steps);
  else backgroundSteps.delete(conversationId);
  emit();
}

const sameHistoryLoad = (a: Map<string, HistoryLoad>, b: Map<string, HistoryLoad>): boolean => {
  if (a.size !== b.size) return false;
  for (const [id, load] of a) {
    const other = b.get(id);
    if (!other || other.perMinute !== load.perMinute || other.alert !== load.alert) return false;
  }
  return true;
};

/** Drop requests that left the window and work out again which conversations are loading history. */
export function refreshHistoryLoad(now: number = Date.now()): void {
  const next = new Map<string, HistoryLoad>();
  for (const [id, times] of requestTimes) {
    const kept = times.filter((time) => now - time < HISTORY_ALERT_WINDOW_MS);
    if (!kept.length) {
      requestTimes.delete(id);
      alerted.delete(id);
      continue;
    }
    requestTimes.set(id, kept);
    const perMinute = kept.filter((time) => now - time < MINUTE_MS).length;
    const alert = kept.length >= HISTORY_LOAD_ALERT_COUNT;
    if (!alert) alerted.delete(id);
    if (alert && !alerted.has(id)) {
      alerted.add(id);
      // Leaves a trace for whoever looks into a slow app later: which conversation, how hard.
      void ipcBridge.application.writeRendererLog
        .invoke({
          level: 'warn',
          tag: 'backgroundActivity',
          message: 'history_load_alert',
          data: { conversation_id: id, per_minute: perMinute, in_window: kept.length },
        })
        .catch(() => {});
    }
    if (alert || perMinute >= HISTORY_LOAD_BUSY_PER_MINUTE) next.set(id, { perMinute, alert });
  }
  if (!requestTimes.size && refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  if (sameHistoryLoad(historyLoad, next)) return;
  historyLoad = next;
  emit();
}

/** A message list reports each history page it asks the backend for. */
export function noteHistoryPageRequest(conversationId: string, now: number = Date.now()): void {
  const times = requestTimes.get(conversationId);
  if (times) times.push(now);
  else requestTimes.set(conversationId, [now]);
  // Requests age out without a new one arriving, so keep checking while any are remembered.
  if (!refreshTimer) refreshTimer = setInterval(() => refreshHistoryLoad(), REFRESH_MS);
  refreshHistoryLoad(now);
}

/** Test hook: forget everything reported so far. */
export function resetLocalActivityForTest(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
  requestTimes.clear();
  alerted.clear();
  backgroundSteps = new Map();
  historyLoad = new Map();
  emit();
}
