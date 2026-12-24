import path from 'node:path';
import type {
  InboxBackfillState,
  InboxInsightsState,
  InboxMessage,
  InboxReminder,
  InboxTopicDetail,
} from '@/common/platformTypes';
import { mailEntryId, type MailEvent, type MailMemory } from '../../memory/mailMemory';
import { isChatProvider, subjectKey, type MailInboxService, type ReplyState } from '../MailInboxService';
import { MailBackfill } from './backfill';
import { InboxReminders, REMINDER_MAX_AGE_MS, reminderId } from './reminders';

/** Topics sent to the page in one state (the newest); any topic can still be opened by id. */
const TOPICS_SHOWN = 300;
/** Mail reminders whose reply state is asked per tick (each is one or two connector calls). */
const REPLY_CHECKS_PER_TICK = 5;
/** While someone looks at the reminders, a mail reminder not asked about for this long is asked again at once. */
const LOOK_RECHECK_MS = 60_000;
/** Mail reminders asked about in one such look. */
const LOOK_RECHECK_MAX = 10;
/** Mail of the old memory grouped into topics per tick. */
const MIGRATE_PER_TICK = 40;

type InboxPort = Pick<MailInboxService, 'read' | 'chatFact' | 'replyState' | 'listHistory' | 'mailboxIds'>;
type MemoryPort = Pick<
  MailMemory,
  'enqueue' | 'onEvent' | 'has' | 'capacity' | 'reserved' | 'topics' | 'dir' | 'store'
>;
type Deps = {
  inbox: InboxPort;
  mail: MemoryPort;
  /** Folder of `inbox.json`; the reminders are kept next to it. */
  stateRoot: string;
  now: () => Date;
  /** The first scan starts by itself this long after start-up (3 minutes unless set). */
  startDelayMs?: number;
};

/**
 * What Workbarn works out from the Messages list on its own: which mail is worth remembering (and files it under
 * topics), which messages wait for the user's reply, and the first scan of the last half year. It owns no connector
 * calls of its own beyond read-only listings, and it never notifies: listeners are told about changes and about
 * reminders that are due, and decide what to show.
 */
export class InboxInsights {
  readonly reminders: InboxReminders;
  readonly backfill: MailBackfill;
  private readonly changeListeners = new Set<(state: InboxInsightsState) => void>();
  private readonly dueListeners = new Set<(due: InboxReminder[]) => void>();
  private ticking = false;
  private rechecking = false;
  private migrated = false;

  constructor(private readonly deps: Deps) {
    this.reminders = new InboxReminders(path.join(deps.stateRoot, 'inbox-reminders.json'), deps.now);
    this.backfill = new MailBackfill({
      file: path.join(deps.mail.dir, 'backfill.json'),
      now: deps.now,
      startDelayMs: deps.startDelayMs ?? 180_000,
      mailboxes: () => deps.inbox.mailboxIds(),
      list: (accountId, range) => deps.inbox.listHistory(accountId, range),
      filed: (key) => deps.mail.has(key),
      // What new mail still needs of the hourly limit is not the scan's to use.
      capacity: () => Math.max(0, deps.mail.capacity() - deps.mail.reserved()),
      enqueue: (key) => deps.mail.enqueue(key, 'low'),
      audit: (event) => deps.mail.store.audit(event),
    });
    deps.mail.onEvent((event) => void this.filed(event));
  }

  /** Reminders, topics (newest first, with the list rows that belong to each) and the scan's progress. */
  state(): InboxInsightsState {
    const keys = new Map<string, string[]>();
    for (const row of this.deps.inbox.read().messages)
      if (row.topicId) keys.set(row.topicId, [...(keys.get(row.topicId) ?? []), row.key]);
    return {
      reminders: this.reminders.list(),
      topics: this.deps.mail.topics
        .summaries()
        .slice(0, TOPICS_SHOWN)
        .map((topic) => ({ ...topic, messageKeys: keys.get(topic.id) ?? [] })),
      backfill: this.backfill.view(),
    };
  }

  topic(id: string): InboxTopicDetail {
    const detail = this.deps.mail.topics.detail(id);
    const messageKeys = this.deps.inbox
      .read()
      .messages.filter((row) => row.topicId === id)
      .map((row) => row.key);
    return { ...detail, messageKeys };
  }

  /** Fills in a list row's topic and whether a reply reminder is open for it. */
  annotate(rows: InboxMessage[]): InboxMessage[] {
    try {
      const waiting = new Set(this.reminders.list().map((reminder) => reminder.key));
      const topics = this.deps.mail.topics.memberIndex();
      return rows.map((row) => {
        const awaitingReply = waiting.has(row.key);
        const topicId = isChatProvider(row.provider) ? undefined : topics.get(mailEntryId(row.key));
        if (!awaitingReply && !topicId) return row;
        return { ...row, ...(topicId ? { topicId } : {}), ...(awaitingReply ? { awaitingReply } : {}) };
      });
    } catch {
      // The list must show even when the memory store cannot be read.
      return rows;
    }
  }

  /** New messages of a check: `main` mail is queued for memory ahead of the scan's old mail; chats are looked at. */
  fresh(rows: InboxMessage[]): void {
    for (const row of rows)
      if (!isChatProvider(row.provider) && row.category === 'main') this.deps.mail.enqueue(row.key, 'high');
    if (rows.some((row) => isChatProvider(row.provider)) && this.syncChats()) this.emit();
  }

  /** Mail that was archived, deleted or moved needs no reply reminder any more. */
  left(keys: string[]): void {
    const gone = new Set(keys);
    if (this.reminders.remove((reminder) => gone.has(reminder.key))) this.emit();
  }

  /** The user answered this row from the Messages page: its reminder, and those of the same mail exchange, are done. */
  replied(key: string): void {
    const rows = this.deps.inbox.read().messages;
    const row = rows.find((item) => item.key === key);
    const reminder = this.reminders.list().find((item) => item.key === key);
    let changed = this.reminders.resolve(key, row && isChatProvider(row.provider) ? (row.version ?? '') : '');
    const subject = row?.subject ?? reminder?.subject;
    const accountId = row?.accountId ?? reminder?.accountId;
    if (subject !== undefined && accountId && !(row && isChatProvider(row.provider)))
      for (const other of this.reminders.list())
        if (
          !isChatProvider(other.provider) &&
          other.accountId === accountId &&
          subjectKey(other.subject) === subjectKey(subject)
        )
          changed = this.reminders.resolve(other.key) || changed;
    if (changed) this.emit();
  }

  /**
   * Someone is looking at the reminders (the Messages page or the desk assistant): mail reminders not asked about in
   * the last minute are asked again now, so a mail the user answered in another mail program leaves the list within
   * seconds instead of at the next regular check. Listeners hear about any reminder that ended.
   */
  async recheck(): Promise<void> {
    if (this.rechecking) return;
    this.rechecking = true;
    let ended = false;
    try {
      for (const reminder of this.reminders.needingCheck(LOOK_RECHECK_MAX, LOOK_RECHECK_MS))
        ended = (await this.checkReply(reminder)) || ended;
    } catch (error) {
      this.deps.mail.store.audit({
        action: 'inbox-insights-error',
        step: 'recheck',
        error: String(error).slice(0, 300),
      });
    } finally {
      this.rechecking = false;
    }
    if (ended) this.emit();
  }

  /** "No need to reply": the reminder goes and is not made again for this message. */
  dismiss(id: string): InboxInsightsState {
    const reminder = this.reminders.get(id);
    if (reminder) {
      const row = this.deps.inbox.read().messages.find((item) => item.key === reminder.key);
      this.reminders.resolve(reminder.key, isChatProvider(reminder.provider) ? (row?.version ?? '') : '');
      this.emit();
    }
    return this.state();
  }

  backfillOp(op: unknown): InboxBackfillState {
    if (op !== 'start' && op !== 'pause' && op !== 'resume') throw new Error('Unknown scan operation: ' + String(op));
    const state = this.backfill[op]();
    this.emit();
    return state;
  }

  /** Called when reminders, topics or the scan's progress changed; returns the unsubscribe function. */
  onChange(listener: (state: InboxInsightsState) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Called with the reminders that are due for another announcement; returns the unsubscribe function. */
  onDue(listener: (due: InboxReminder[]) => void): () => void {
    this.dueListeners.add(listener);
    return () => this.dueListeners.delete(listener);
  }

  private emit(): void {
    if (!this.changeListeners.size) return;
    let state: InboxInsightsState;
    try {
      state = this.state();
    } catch {
      return;
    }
    for (const listener of this.changeListeners) {
      try {
        listener(state);
      } catch {
        /* A listener's failure is its own. */
      }
    }
  }

  /** A queued mail was handled: the scan moves on, and a mail that awaits the user's reply gets its reminder. */
  private async filed(event: MailEvent): Promise<void> {
    try {
      this.backfill.settle(event);
      const record = event.status === 'filed' ? event.record : undefined;
      if (
        record?.filing?.awaitingReply &&
        this.deps.now().getTime() - Date.parse(record.receivedAt) <= REMINDER_MAX_AGE_MS &&
        !this.reminders.has(record.key) &&
        !this.reminders.isDismissed(record.key)
      ) {
        // Compression can lag behind the mailbox: the user may have answered already.
        let reply: ReplyState = 'open';
        try {
          reply = await this.deps.inbox.replyState({
            key: record.key,
            from: record.from,
            subject: record.subject,
            since: record.receivedAt,
          });
        } catch {
          /* Could not be asked now; the regular check asks again. */
        }
        if (reply === 'replied') this.reminders.resolve(record.key);
        else if (reply === 'open') {
          this.reminders.add({
            key: record.key,
            provider: record.provider,
            accountId: record.key.slice(0, Math.max(0, record.key.indexOf(':'))),
            from: record.from,
            subject: record.subject,
            reason: record.filing.replyReason,
            topicId: record.topicId,
            since: record.receivedAt,
          });
          this.reminders.markChecked(reminderId(record.key));
        }
      }
    } catch (error) {
      this.deps.mail.store.audit({ action: 'inbox-insights-error', step: 'filed', error: String(error).slice(0, 300) });
    }
    this.emit();
  }

  /**
   * Reminders for chats between two people whose newest message is the other person's and still unread: once the user
   * read it, in Teams, on the phone or here, the reminder ends (user, 2026-12-23). Only chats whose listing states who
   * wrote the message now shown are touched; a chat that left the list loses its reminder.
   */
  private syncChats(): boolean {
    const rows = this.deps.inbox.read().messages.filter((row) => isChatProvider(row.provider));
    const present = new Set(rows.map((row) => row.key));
    let changed = this.reminders.remove((item) => isChatProvider(item.provider) && !present.has(item.key)) > 0;
    for (const row of rows) {
      const fact = this.deps.inbox.chatFact(row.key);
      if (!fact || fact.version !== (row.version ?? '')) continue;
      if (fact.direct && !fact.fromMe && row.unread)
        changed =
          this.reminders.add({
            key: row.key,
            provider: row.provider,
            accountId: row.accountId,
            from: row.from,
            subject: row.subject,
            reason: '',
            since: row.receivedAt,
            version: fact.version,
          }) || changed;
      else changed = this.reminders.remove((item) => item.key === row.key) > 0 || changed;
    }
    return changed;
  }

  /** Asks the mail service whether the user has answered; `replied` and `gone` end the reminder. */
  private async checkReply(reminder: InboxReminder): Promise<boolean> {
    this.reminders.markChecked(reminder.id);
    let reply: ReplyState;
    try {
      reply = await this.deps.inbox.replyState(reminder);
    } catch {
      return false;
    }
    if (reply === 'replied') return this.reminders.resolve(reminder.key);
    if (reply === 'gone') return this.reminders.remove((item) => item.key === reminder.key) > 0;
    return false;
  }

  /**
   * The minute tick: chats, reply checks (each mail reminder every 5 minutes, and once more right before it
   * would be announced), due reminders, the one-time grouping of old mail into topics, the daily retention check and
   * a step of the scan. Every part is independent: one failing does not stop the others.
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    let changed = false;
    const step = async (name: string, work: () => boolean | Promise<boolean>): Promise<void> => {
      try {
        changed = (await work()) || changed;
      } catch (error) {
        this.deps.mail.store.audit({ action: 'inbox-insights-error', step: name, error: String(error).slice(0, 300) });
      }
    };
    try {
      await step('chats', () => this.syncChats());
      await step('expired', () => {
        const oldest = this.deps.now().getTime() - REMINDER_MAX_AGE_MS;
        return this.reminders.remove((reminder) => Date.parse(reminder.since) < oldest) > 0;
      });
      await step('replies', async () => {
        let ended = false;
        const asked = new Set<string>();
        for (const reminder of this.reminders.needingCheck(REPLY_CHECKS_PER_TICK)) {
          asked.add(reminder.id);
          ended = (await this.checkReply(reminder)) || ended;
        }
        // Nobody is reminded of a mail they answered in the meantime.
        for (const reminder of this.reminders.due())
          if (!isChatProvider(reminder.provider) && !asked.has(reminder.id))
            ended = (await this.checkReply(reminder)) || ended;
        return ended;
      });
      await step('due', () => {
        const due = this.reminders.takeDue();
        for (const listener of this.dueListeners) {
          if (!due.length) break;
          try {
            listener(due);
          } catch {
            /* A listener's failure is its own. */
          }
        }
        return due.length > 0;
      });
      await step('migrate', () => {
        if (this.migrated) return false;
        const result = this.deps.mail.topics.migrate(MIGRATE_PER_TICK);
        this.migrated = result.done;
        return result.filed > 0;
      });
      await step('retention', async () => (await this.deps.mail.topics.expire()).length > 0);
      await step('scan', () => this.backfill.tick());
    } finally {
      this.ticking = false;
    }
    if (changed) this.emit();
  }
}
