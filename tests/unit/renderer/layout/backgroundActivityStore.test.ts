import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { writeRendererLog } = vi.hoisted(() => ({ writeRendererLog: vi.fn(() => Promise.resolve()) }));

vi.mock('@/common', () => ({
  ipcBridge: { application: { writeRendererLog: { invoke: writeRendererLog } } },
}));

vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync', () => ({
  useConversationRunningIds: () => ({ generating: new Set<string>(), waitingConfirmation: new Set<string>() }),
}));

import {
  HISTORY_ALERT_WINDOW_MS,
  HISTORY_LOAD_ALERT_COUNT,
  HISTORY_LOAD_BUSY_PER_MINUTE,
  getLocalActivitySnapshot,
  noteHistoryPageRequest,
  publishBackgroundSteps,
  refreshHistoryLoad,
  resetLocalActivityForTest,
  subscribeLocalActivity,
  type BackgroundStep,
} from '@/renderer/components/layout/Navigation/BackgroundActivity/activityStore';
import {
  activityLevel,
  buildActivityRows,
  type ActivitySources,
} from '@/renderer/components/layout/Navigation/BackgroundActivity/useBackgroundActivity';

const START = 1_800_000_000_000;
const step = (key: string, latest?: string): BackgroundStep => ({
  key,
  kind: 'subagent',
  title: key,
  latest,
  startedAt: START,
  detached: true,
});

describe('background activity store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    writeRendererLog.mockClear();
    resetLocalActivityForTest();
  });

  afterEach(() => {
    resetLocalActivityForTest();
    vi.useRealTimers();
  });

  it('lists the sub-agents and background commands a conversation page reports, and drops them when none is left', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLocalActivity(listener);
    publishBackgroundSteps('c1', [step('a'), step('b')]);
    expect(getLocalActivitySnapshot().backgroundSteps.get('c1')).toHaveLength(2);
    // The same work reported again (a new list object per streamed word) does not redraw the tab bar; progress does.
    publishBackgroundSteps('c1', [step('a'), step('b')]);
    expect(listener).toHaveBeenCalledTimes(1);
    publishBackgroundSteps('c1', [step('a', 'Read a.ts'), step('b')]);
    expect(listener).toHaveBeenCalledTimes(2);
    publishBackgroundSteps('c1', []);
    expect(getLocalActivitySnapshot().backgroundSteps.has('c1')).toBe(false);
    unsubscribe();
  });

  it('ignores the few history pages of an ordinary open or scroll', () => {
    for (let page = 0; page < HISTORY_LOAD_BUSY_PER_MINUTE - 1; page += 1) noteHistoryPageRequest('c1', START + page);
    expect(getLocalActivitySnapshot().historyLoad.has('c1')).toBe(false);
  });

  it('shows a conversation as loading history once it pages fast, without a warning yet', () => {
    for (let page = 0; page < HISTORY_LOAD_BUSY_PER_MINUTE; page += 1) noteHistoryPageRequest('c1', START + page * 500);
    expect(getLocalActivitySnapshot().historyLoad.get('c1')).toEqual({
      perMinute: HISTORY_LOAD_BUSY_PER_MINUTE,
      alert: false,
    });
    expect(writeRendererLog).not.toHaveBeenCalled();
  });

  it('warns and logs once when a list keeps paging by itself, as a hidden tab once did', () => {
    // One page every 450 ms for a minute: what a background tab did when it read a whole long conversation.
    let now = START;
    for (let page = 0; page < HISTORY_LOAD_ALERT_COUNT + 40; page += 1) {
      noteHistoryPageRequest('c1', now);
      now += 450;
    }
    expect(getLocalActivitySnapshot().historyLoad.get('c1')?.alert).toBe(true);
    expect(writeRendererLog).toHaveBeenCalledTimes(1);
    expect(writeRendererLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'warn', tag: 'backgroundActivity', message: 'history_load_alert' })
    );
  });

  it('forgets the load once the requests stop', () => {
    for (let page = 0; page < HISTORY_LOAD_ALERT_COUNT; page += 1) noteHistoryPageRequest('c1', START + page * 100);
    expect(getLocalActivitySnapshot().historyLoad.get('c1')?.alert).toBe(true);
    refreshHistoryLoad(START + HISTORY_ALERT_WINDOW_MS + 60_000);
    expect(getLocalActivitySnapshot().historyLoad.size).toBe(0);
  });

  it('clears a finished load by itself, with no further request needed', () => {
    for (let page = 0; page < HISTORY_LOAD_BUSY_PER_MINUTE; page += 1) noteHistoryPageRequest('c1');
    expect(getLocalActivitySnapshot().historyLoad.has('c1')).toBe(true);
    vi.advanceTimersByTime(HISTORY_ALERT_WINDOW_MS + 10_000);
    expect(getLocalActivitySnapshot().historyLoad.size).toBe(0);
  });
});

const sources = (partial: Partial<ActivitySources>): ActivitySources => ({
  generating: new Set(),
  waitingConfirmation: new Set(),
  backgroundSteps: new Map(),
  historyLoad: new Map(),
  ...partial,
});

describe('buildActivityRows', () => {
  it('merges everything one conversation is doing into a single row', () => {
    const rows = buildActivityRows(
      sources({ generating: new Set(['c1']), backgroundSteps: new Map([['c1', [step('a')]]]) }),
      new Map(),
      START
    );
    expect(rows).toEqual([
      {
        conversationId: 'c1',
        generating: true,
        waitingConfirmation: false,
        backgroundSteps: [step('a')],
        historyLoad: undefined,
        since: START,
      },
    ]);
  });

  it('puts warnings first, then pending confirmations, then the longest running work', () => {
    const firstSeen = new Map([
      ['old', START - 60_000],
      ['new', START - 1_000],
    ]);
    const rows = buildActivityRows(
      sources({
        generating: new Set(['new', 'old', 'ask']),
        waitingConfirmation: new Set(['ask']),
        historyLoad: new Map([['loop', { perMinute: 130, alert: true }]]),
      }),
      firstSeen,
      START
    );
    expect(rows.map((row) => row.conversationId)).toEqual(['loop', 'ask', 'old', 'new']);
    expect(rows.map(activityLevel)).toEqual(['alert', 'waiting', 'running', 'running']);
  });

  it('keeps the time a conversation became busy and forgets it when the conversation is idle again', () => {
    const firstSeen = new Map<string, number>();
    buildActivityRows(sources({ generating: new Set(['c1']) }), firstSeen, START);
    const later = buildActivityRows(sources({ generating: new Set(['c1']) }), firstSeen, START + 30_000);
    expect(later[0].since).toBe(START);
    buildActivityRows(sources({}), firstSeen, START + 40_000);
    expect(firstSeen.size).toBe(0);
  });
});
