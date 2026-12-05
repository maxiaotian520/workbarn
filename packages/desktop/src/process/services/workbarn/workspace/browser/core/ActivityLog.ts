/** The recent operations on tabs (who did what, how it ended), kept in memory for the browser chrome. */

import type { ActivityEntry, GroupId, RunMeta, TabId } from '../types';

export const DEFAULT_ACTIVITY_LIMIT = 500;

export class ActivityLog {
  private entries: ActivityEntry[] = [];
  private sequence = 0;

  constructor(
    private readonly limit = DEFAULT_ACTIVITY_LIMIT,
    private readonly now: () => number = Date.now
  ) {}

  start(tabId: TabId, groupId: GroupId, meta: RunMeta): ActivityEntry {
    const entry: ActivityEntry = {
      id: `a${++this.sequence}`,
      at: this.now(),
      tabId,
      groupId,
      actor: meta.actor,
      tool: meta.tool,
      summary: meta.summary,
      status: 'running',
    };
    this.entries.push(entry);
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
    return entry;
  }

  finish(entry: ActivityEntry, error?: unknown): ActivityEntry {
    entry.ms = this.now() - entry.at;
    entry.status = error === undefined ? 'ok' : 'failed';
    if (error !== undefined) entry.error = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    return entry;
  }

  /** Newest last. Entries follow their tabs when a group is adopted by another. */
  list(groupId?: GroupId, limit = 50): ActivityEntry[] {
    const matches = groupId === undefined ? this.entries : this.entries.filter((entry) => entry.groupId === groupId);
    return matches.slice(-Math.max(1, limit)).map((entry) => ({ ...entry }));
  }

  regroup(from: GroupId, to: GroupId): void {
    for (const entry of this.entries) if (entry.groupId === from) entry.groupId = to;
  }
}
