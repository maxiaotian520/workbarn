import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { InboxProvider, InboxReminder } from '@/common/platformTypes';

/** An open reminder is announced again this often until the user replies or dismisses it. */
export const REMIND_EVERY_MS = 4 * 60 * 60_000;
/** Messages older than this never start a reminder (so a first scan does not raise a pile of stale ones). */
export const REMINDER_MAX_AGE_MS = 14 * 86_400_000;
/**
 * How often the mail service is asked whether the user has answered one mail: as often as the mailboxes are checked,
 * so a mail answered in another mail program leaves "awaiting reply" within minutes.
 */
export const REPLY_CHECK_EVERY_MS = 5 * 60_000;

export type ReminderInput = {
  key: string;
  provider: InboxProvider;
  accountId: string;
  from: string;
  subject: string;
  reason: string;
  topicId?: string;
  since: string;
  /** Chats: id of the newest message, so "no need to reply" covers that message and not the ones after it. */
  version?: string;
};

type Stored = {
  reminders: InboxReminder[];
  /** Rows the user dismissed, by key: '' for a mail, the dismissed message's id for a chat. */
  dismissed: Record<string, string>;
  /** When the mail service was last asked about a reminder, by reminder id. */
  checked: Record<string, string>;
};

export const reminderId = (key: string): string => 'rem_' + createHash('sha256').update(key).digest('hex').slice(0, 20);

/**
 * Messages that wait for the user's reply, kept in `inbox-reminders.json` next to `inbox.json` so they survive a
 * restart. One reminder per list row; it counts from the moment it is added and comes due every four hours.
 */
export class InboxReminders {
  private cache: Stored | null = null;

  constructor(
    private readonly file: string,
    private readonly now: () => Date
  ) {}

  private load(): Stored {
    if (this.cache) return this.cache;
    let stored: Stored = { reminders: [], dismissed: {}, checked: {} };
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<Stored>;
      stored = {
        reminders: Array.isArray(data.reminders) ? data.reminders : [],
        dismissed: data.dismissed && typeof data.dismissed === 'object' ? data.dismissed : {},
        checked: data.checked && typeof data.checked === 'object' ? data.checked : {},
      };
    } catch {
      /* No file yet, or an unreadable one: start empty. */
    }
    this.cache = stored;
    return stored;
  }

  private save(stored: Stored): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = this.file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(stored));
    fs.renameSync(temp, this.file);
    this.cache = stored;
  }

  /** Open reminders, the longest-waiting first. */
  list(): InboxReminder[] {
    return this.load()
      .reminders.map((reminder) => ({ ...reminder }))
      .toSorted((a, b) => a.since.localeCompare(b.since));
  }

  has(key: string): boolean {
    return this.load().reminders.some((reminder) => reminder.key === key);
  }

  /** The user said this row needs no reply (for a chat: this message of it). */
  isDismissed(key: string, version = ''): boolean {
    const dismissed = this.load().dismissed[key];
    return dismissed !== undefined && dismissed === version;
  }

  /**
   * Adds a reminder unless the row already has one, was dismissed, or the message is older than 14 days. The first
   * repeat is four hours after the message arrived or after now, whichever is later. Returns whether one was added.
   */
  add(input: ReminderInput): boolean {
    const stored = this.load();
    const now = this.now().getTime();
    const since = Date.parse(input.since);
    if (Number.isNaN(since) || now - since > REMINDER_MAX_AGE_MS) return false;
    if (this.isDismissed(input.key, input.version ?? '')) return false;
    if (stored.reminders.some((reminder) => reminder.key === input.key)) return false;
    stored.reminders.push({
      id: reminderId(input.key),
      key: input.key,
      provider: input.provider,
      accountId: input.accountId,
      from: input.from,
      subject: input.subject,
      reason: input.reason,
      ...(input.topicId ? { topicId: input.topicId } : {}),
      since: new Date(since).toISOString(),
      lastRemindedAt: null,
      nextRemindAt: new Date(Math.max(since, now) + REMIND_EVERY_MS).toISOString(),
    });
    // A chat dismissed for an earlier message is open again with the new one.
    delete stored.dismissed[input.key];
    this.save(stored);
    return true;
  }

  /** Removes the reminders `match` selects (replied, archived, deleted, gone); returns how many. */
  remove(match: (reminder: InboxReminder) => boolean): number {
    const stored = this.load();
    const kept = stored.reminders.filter((reminder) => !match(reminder));
    const removed = stored.reminders.length - kept.length;
    if (!removed) return 0;
    for (const reminder of stored.reminders) if (match(reminder)) delete stored.checked[reminder.id];
    stored.reminders = kept;
    this.save(stored);
    return removed;
  }

  /**
   * Settles a row for good: its reminder (if any) goes and is not made again for this message. Used when the user
   * answered it or said it needs no reply. `version`: a chat's newest message. Returns whether a reminder was removed.
   */
  resolve(key: string, version = ''): boolean {
    const stored = this.load();
    const reminder = stored.reminders.find((item) => item.key === key);
    if (!reminder && stored.dismissed[key] === version) return false;
    stored.reminders = stored.reminders.filter((item) => item.key !== key);
    stored.dismissed[key] = version;
    if (reminder) delete stored.checked[reminder.id];
    this.save(stored);
    return Boolean(reminder);
  }

  /** The reminder with this id, if it is still open. */
  get(id: string): InboxReminder | undefined {
    const reminder = this.load().reminders.find((item) => item.id === id);
    return reminder ? { ...reminder } : undefined;
  }

  /** Reminders whose time has come, without changing them. */
  due(): InboxReminder[] {
    const now = this.now().getTime();
    return this.list().filter((reminder) => Date.parse(reminder.nextRemindAt) <= now);
  }

  /**
   * Reminders whose time has come. Each is stamped as reminded now and scheduled again in four hours, so the caller
   * announces what this returns exactly once.
   */
  takeDue(): InboxReminder[] {
    const stored = this.load();
    const now = this.now();
    const due = stored.reminders.filter((reminder) => Date.parse(reminder.nextRemindAt) <= now.getTime());
    if (!due.length) return [];
    for (const reminder of due) {
      reminder.lastRemindedAt = now.toISOString();
      reminder.nextRemindAt = new Date(now.getTime() + REMIND_EVERY_MS).toISOString();
    }
    this.save(stored);
    return due.map((reminder) => ({ ...reminder }));
  }

  /** Mail reminders whose reply state has not been asked for `everyMs` (five minutes), the longest-unasked first. */
  needingCheck(limit: number, everyMs: number = REPLY_CHECK_EVERY_MS): InboxReminder[] {
    const stored = this.load();
    const now = this.now().getTime();
    const last = (reminder: InboxReminder): number => Date.parse(stored.checked[reminder.id] ?? '') || 0;
    return stored.reminders
      .filter((reminder) => reminder.provider === 'gmail' || reminder.provider === 'outlook')
      .filter((reminder) => now - last(reminder) >= everyMs)
      .toSorted((a, b) => last(a) - last(b))
      .slice(0, limit);
  }

  markChecked(id: string): void {
    const stored = this.load();
    stored.checked[id] = this.now().toISOString();
    this.save(stored);
  }
}
