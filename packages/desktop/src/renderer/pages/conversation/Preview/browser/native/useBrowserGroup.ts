import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { browserRequest, onBrowserEvent } from './browserApi';
import { FRAME_NOTICE } from './types';
import type { BrowserActivity, BrowserGroupState, BrowserNavigation, BrowserNoticeEvent, BrowserTab } from './types';

/** How many activity entries a frame keeps. */
export const ACTIVITY_KEPT = 30;
/** How long a notice stays. */
export const NOTICE_MS = 5000;

export type BrowserNotice = {
  key: number;
  level: 'info' | 'warn';
  /** A notice of the browser (i18n key suffix) … */
  code?: string;
  params?: Record<string, string>;
  /** … or a request that failed (its reason). */
  failure?: string;
};

export type BrowserGroup = {
  /** False until the first tab list arrived. */
  ready: boolean;
  tabs: BrowserTab[];
  activeTab: BrowserTab | undefined;
  /** The group is out in its own browser window. */
  poppedOut: boolean;
  /** Counts the times the group moved out to / back from its own window. */
  frameChanges: number;
  /** How many other groups have tabs. */
  otherGroups: number;
  /** Oldest first. */
  activity: BrowserActivity[];
  notice: BrowserNotice | null;
  dismissNotice: () => void;
  open: (url?: string) => void;
  close: (tabId: string) => void;
  activate: (tabId: string) => void;
  navigate: (tabId: string, action: BrowserNavigation, url?: string) => void;
  setMuted: (tabId: string, muted: boolean) => void;
  popOut: (tabId: string) => void;
  popIn: () => void;
  tabMenu: (tabId: string) => void;
  answer: (tab: BrowserTab, outcome: 'done' | 'cancelled') => void;
};

const mergeActivity = (list: BrowserActivity[], entry: BrowserActivity): BrowserActivity[] => {
  const next = list.filter((item) => item.id !== entry.id);
  next.push(entry);
  next.sort((a, b) => a.at - b.at);
  return next.slice(-ACTIVITY_KEPT);
};

/**
 * One tab group as a frame shows it: its tabs, what was done in it, and the commands of its chrome. The state comes
 * from the main process (a list at start, events afterwards), so a frame opened late still shows what agents did
 * while it was closed.
 */
export function useBrowserGroup(groupId: string): BrowserGroup {
  const [ready, setReady] = useState(false);
  const [tabs, setTabs] = useState<BrowserTab[]>([]);
  const [poppedOut, setPoppedOut] = useState(false);
  const [frameChanges, setFrameChanges] = useState(0);
  const [others, setOthers] = useState<Record<string, number>>({});
  const [activity, setActivity] = useState<BrowserActivity[]>([]);
  const [notice, setNotice] = useState<BrowserNotice | null>(null);
  const noticeKey = useRef(0);

  const show = useCallback((next: Omit<BrowserNotice, 'key'>) => {
    noticeKey.current += 1;
    setNotice({ ...next, key: noticeKey.current });
  }, []);
  const failed = useCallback(
    (error: unknown) => show({ level: 'warn', failure: error instanceof Error ? error.message : String(error) }),
    [show]
  );
  const send = useCallback(
    (op: string, payload: Record<string, unknown>): void => void browserRequest(op, payload).catch(failed),
    [failed]
  );

  useEffect(() => {
    let stale = false;
    setReady(false);
    setTabs([]);
    setPoppedOut(false);
    setOthers({});
    setActivity([]);
    setNotice(null);
    // Events may overtake the answers below; what they brought wins.
    let sawTabs = false;
    const off = onBrowserEvent((event) => {
      if (event.type === 'tabs') {
        if (event.groupId === groupId) {
          sawTabs = true;
          setTabs(event.tabs);
          setReady(true);
        } else setOthers((known) => ({ ...known, [event.groupId]: event.tabs.length }));
        return;
      }
      if (event.type === 'activity') {
        if (event.entry.groupId === groupId) setActivity((list) => mergeActivity(list, event.entry));
        return;
      }
      if (event.groupId !== groupId) return;
      if (event.code === FRAME_NOTICE) {
        setPoppedOut(event.params?.poppedOut === '1');
        setFrameChanges((count) => count + 1);
      } else show({ level: event.level, code: event.code, params: (event as BrowserNoticeEvent).params });
    });
    void browserRequest<BrowserGroupState>('tabs.list', { groupId })
      .then((state) => {
        if (stale) return;
        if (!sawTabs) setTabs(state.tabs ?? []);
        setPoppedOut(Boolean(state.poppedOut));
        // What events said since the question was asked is newer than the answer.
        setOthers((known) => ({ ...state.otherGroups, ...known }));
        setReady(true);
      })
      .catch((error: unknown) => {
        if (stale) return;
        setReady(true);
        failed(error);
      });
    void browserRequest<{ entries: BrowserActivity[] }>('activity.list', { groupId, limit: ACTIVITY_KEPT })
      .then((answer) => {
        if (stale) return;
        setActivity((list) => (answer.entries ?? []).reduce(mergeActivity, list));
      })
      .catch((): undefined => undefined);
    return () => {
      stale = true;
      off();
    };
  }, [groupId, show, failed]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = setTimeout(() => setNotice((current) => (current?.key === notice.key ? null : current)), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const otherGroups = useMemo(() => Object.values(others).filter((count) => count > 0).length, [others]);

  return {
    ready,
    tabs,
    activeTab: tabs.find((tab) => tab.active) ?? tabs[0],
    poppedOut,
    frameChanges,
    otherGroups,
    activity,
    notice,
    dismissNotice: useCallback(() => setNotice(null), []),
    open: useCallback((url) => send('tabs.open', { groupId, url }), [send, groupId]),
    close: useCallback((tabId) => send('tabs.close', { tabId }), [send]),
    activate: useCallback((tabId) => send('tabs.activate', { tabId }), [send]),
    navigate: useCallback((tabId, action, url) => send('nav', { tabId, action, url }), [send]),
    setMuted: useCallback((tabId, muted) => send('tabs.mute', { tabId, muted }), [send]),
    popOut: useCallback((tabId) => send('pop.out', { tabId }), [send]),
    popIn: useCallback(() => send('pop.in', { groupId }), [send, groupId]),
    tabMenu: useCallback((tabId) => send('tab.menu', { tabId }), [send]),
    answer: useCallback(
      (tab, outcome) => {
        if (tab.attention) send('ask.resolve', { tabId: tab.id, attentionId: tab.attention.id, outcome });
      },
      [send]
    ),
  };
}
