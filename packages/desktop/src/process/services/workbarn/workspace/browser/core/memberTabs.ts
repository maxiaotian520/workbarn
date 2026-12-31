/**
 * Several agents in one tab group: the members of a group chat share the group of their conversation, so the user
 * sees all their pages in one panel. Each member still works on a tab of its own, and the panel shows one page at a
 * time; this keeps both apart. A conversation with one agent has no members, and nothing here applies to it.
 */

import type { GroupId, TabId, WorkerId } from '../types';

type MemberTab = {
  id: TabId;
  groupId: GroupId;
  closed: boolean;
  worker?: WorkerId;
  openerId?: TabId;
  lastUsedAt: number;
  pending: number;
  attention?: unknown;
};

/** The page on screen stays there this long after its agent's last step before another member's page may replace it. */
export const SCREEN_HOLD_MS = 15_000;

export class MemberTabs<T extends MemberTab> {
  private readonly current = new Map<WorkerId, TabId>();

  constructor(
    private readonly deps: {
      tab: (tabId: TabId) => T | undefined;
      onScreen: (groupId: GroupId) => T | undefined;
      now: () => number;
    }
  ) {}

  /** The tab the calls of `worker` work on; until it has one of its own, the page on screen. */
  of(groupId: GroupId, worker: WorkerId): T | undefined {
    const own = this.deps.tab(this.current.get(worker) ?? '');
    return own && !own.closed && own.groupId === groupId ? own : this.deps.onScreen(groupId);
  }

  use(tabId: TabId, worker: WorkerId): void {
    this.current.set(worker, tabId);
  }

  /** `worker` may open another address in the tab: it is its own, or nobody else works in it. */
  mayNavigate(tab: T, worker: WorkerId): boolean {
    if (tab.worker) return tab.worker === worker;
    return !tab.attention && ![...this.current].some(([other, id]) => other !== worker && id === tab.id);
  }

  /** `worker` may put its page on screen: not over a page that waits for the user, nor over one being worked in. */
  mayShow(groupId: GroupId, tabId: TabId, worker: WorkerId): boolean {
    const shown = this.deps.onScreen(groupId);
    if (!shown || shown.id === tabId) return true;
    if (shown.attention) return false;
    if (!shown.worker || shown.worker === worker) return true;
    return shown.pending === 0 && this.deps.now() - shown.lastUsedAt >= SCREEN_HOLD_MS;
  }

  /** Whoever worked in `from` goes on in `to` (a popup it opened). */
  follow(from: TabId, to: TabId): void {
    for (const [worker, id] of this.current) if (id === from) this.current.set(worker, to);
  }

  /** The tab closed: its members go back to the tab that opened it, else to another one of their own. */
  closed(tab: T, others: T[]): void {
    for (const [worker, id] of this.current) {
      if (id !== tab.id) continue;
      const next =
        others.find((other) => other.id === tab.openerId) ?? others.findLast((other) => other.worker === worker);
      if (next) this.current.set(worker, next.id);
      else this.current.delete(worker);
    }
  }
}
