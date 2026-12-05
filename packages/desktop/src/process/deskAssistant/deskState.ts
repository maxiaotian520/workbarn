import type { DeskTaskItem, InboxMessage, InboxReminder } from '@/common/platformTypes';
import { senderName } from '@/common/utils/senderName';
import type { TaskEntry, TaskState } from '@process/startup/taskLoop/rules';

/**
 * What the desk assistant shows, worked out from the task follow-up's ledger and the open reply reminders.
 * Pure (no Electron, no network), so the rules can be tested.
 */

/** A finished task stays listed this long unless the user opened or dismissed it. */
export const DONE_KEEP_MS = 24 * 60 * 60 * 1000;
/** A task waiting for the user stays listed this long unless it was answered or dismissed. */
export const WAITING_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** A task still marked as running but untouched for this long is a leftover, not a running task. */
export const RUNNING_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** Longest summary line of an item. */
export const SNIPPET_LENGTH = 140;
/** Reminders named in one notification; the rest are counted. */
export const NOTICE_LINES = 4;
/** Unread messages listed in the messages panel. */
export const UNREAD_SHOWN = 10;

/** What is known about a conversation besides its task state. */
export type DeskConversationMeta = {
  title: string;
  /** Project (workspace) name, or the page it lives on; empty when neither is known. */
  project: string;
  /** The end of the agent's last answer. */
  snippet: string;
  /** Not for the list: deleted, a team member, a health check, or the chat about one message. */
  hidden?: boolean;
};

/** Conversation id → the time the user dismissed (or opened) its item; a later change of the task shows it again. */
export type DeskDismissed = Record<string, number>;

/** Which panel state a task state belongs to; null for tasks the user stopped. */
export function deskTaskState(state: TaskState): DeskTaskItem['state'] | null {
  if (state === 'running' || state === 'waiting_restart' || state === 'waiting_later') return 'running';
  if (state === 'waiting_user') return 'waiting_user';
  if (state === 'done' || state === 'closed') return 'done';
  return null;
}

/** Whether a ledger entry is listed at all (before its title is known): its state, its age, and not dismissed. */
export function isListed(
  entry: TaskEntry,
  dismissed: DeskDismissed,
  now: number,
  openConversationId?: string | null
): boolean {
  const state = deskTaskState(entry.state);
  if (!state) return false;
  // The conversation shown in the conversation window stays listed while it is open there, seen or old as it may be.
  if (openConversationId && entry.conversationId === openConversationId) return true;
  const age = now - entry.updatedAt;
  if (state === 'running') return age <= RUNNING_KEEP_MS;
  if ((dismissed[entry.conversationId] ?? 0) >= entry.updatedAt) return false;
  return age <= (state === 'done' ? DONE_KEEP_MS : WAITING_KEEP_MS);
}

/** The end of an answer as one line: its last non-empty line, shortened. */
export function snippetOf(reply: string): string {
  const lines = String(reply || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const last = lines.at(-1) ?? '';
  return last.length > SNIPPET_LENGTH ? `${last.slice(0, SNIPPET_LENGTH - 1)}…` : last;
}

const ORDER: Record<DeskTaskItem['state'], number> = { waiting_user: 0, done: 1, running: 2 };

/**
 * The task items of the desk assistant: conversations waiting for the user, recently finished ones (until opened,
 * dismissed or DONE_KEEP_MS old) and running ones. Entries whose conversation is not known yet are left out; they
 * appear once `meta` has them. `openConversationId` is the conversation shown in the conversation window: it is
 * listed as long as it is open there.
 */
export function buildDeskTasks(
  entries: TaskEntry[],
  meta: (conversationId: string) => DeskConversationMeta | undefined,
  dismissed: DeskDismissed,
  now: number,
  openConversationId?: string | null
): DeskTaskItem[] {
  const items: DeskTaskItem[] = [];
  for (const entry of entries) {
    if (!isListed(entry, dismissed, now, openConversationId)) continue;
    const known = meta(entry.conversationId);
    if (!known || known.hidden) continue;
    const state = deskTaskState(entry.state)!;
    items.push({
      conversationId: entry.conversationId,
      title: known.title,
      project: known.project,
      state,
      since: state === 'running' ? entry.startedAt : entry.updatedAt,
      snippet: state === 'running' ? '' : known.snippet,
    });
  }
  // Waiting first, then finished, then running; the newest of each kind on top.
  return items.toSorted((a, b) => ORDER[a.state] - ORDER[b.state] || b.since - a.since);
}

/** Dismissals still worth keeping: of conversations that are in the ledger and not changed since. */
export function pruneDismissed(dismissed: DeskDismissed, entries: TaskEntry[]): DeskDismissed {
  const updated = new Map(entries.map((entry) => [entry.conversationId, entry.updatedAt]));
  return Object.fromEntries(
    Object.entries(dismissed).filter(([conversationId, at]) => (updated.get(conversationId) ?? Infinity) <= at)
  );
}

/**
 * The unread messages worth showing on the desk: not ads, not routine notices (orders, bills, system mail), newest
 * first, at most `limit`. `listed` are keys shown elsewhere already (messages with a reminder).
 */
export function recentUnread(
  messages: InboxMessage[],
  listed: ReadonlySet<string> = new Set(),
  limit: number = UNREAD_SHOWN
): InboxMessage[] {
  const time = (message: InboxMessage): number => Date.parse(message.receivedAt) || 0;
  return messages
    .filter(
      (message) =>
        message.unread &&
        !message.isAd &&
        message.category !== 'routine' &&
        message.category !== 'ad' &&
        !listed.has(message.key)
    )
    .toSorted((a, b) => time(b) - time(a))
    .slice(0, Math.max(0, limit));
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** One notification for all reminders that are due: how many, then who and what (the first NOTICE_LINES of them). */
export function reminderNotice(due: InboxReminder[], t: Translate): { title: string; body: string } | null {
  if (!due.length) return null;
  const lines = due
    .slice(0, NOTICE_LINES)
    .map((reminder) => [senderName(reminder.from), reminder.subject.trim()].filter(Boolean).join(' · '));
  if (due.length > NOTICE_LINES) lines.push(t('desk.notify.more', { count: due.length - NOTICE_LINES }));
  return { title: t('desk.notify.remindersTitle', { count: due.length }), body: lines.join('\n') };
}
