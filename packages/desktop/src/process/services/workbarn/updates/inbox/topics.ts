import type { InboxTopicDetail, InboxTopicEvent, InboxTopicSummary, ProjectMemoryEntry } from '@/common/platformTypes';
import { atomicWrite, hash, readJson, safePath } from '../../memory/io';
import { searchTerms } from '../../memory/intelligence/retrieval';
import { MAIL_SCOPE, type MemoryStore } from '../../memory/MemoryStore';
import type { MailFiling, MailRecord } from '../../memory/mailMemory';

const DAY_MS = 86_400_000;
/** Topics with mail this close to a new mail's date are offered to the model as candidates. */
export const TOPIC_WINDOW_DAYS = 60;
export const TOPIC_CANDIDATES = 15;
/** A topic record is deleted this long after its newest mail. */
export const TOPIC_RETENTION_DAYS = 365;
const TOPIC_KIND = 'mail-topic' as const;
const TEXT_LIMIT = 12_000;
const EVENT_CHARS = 600;
const OPEN_ITEMS = 60;
const PEOPLE = 30;
const CACHE_MS = 60_000;
/** Subject words that say nothing about the matter. */
const STOP_WORDS = new Set(['re', 'fw', 'fwd', 'the', 'and', 'for', 'your', 'you', 'our', 'from', 'with', 'of', 'to']);

/** What a topic entry stores next to its readable text; every field is assembled from the mails' own records. */
export type MailTopicData = {
  accountId: string;
  /** The mailbox owner's address. */
  account: string;
  title: string;
  /** Ids of the mail entries filed under this topic. */
  members: string[];
  mailCount: number;
  firstAt: string;
  lastAt: string;
  status: string;
  people: string[];
  timeline: InboxTopicEvent[];
  openItems: string[];
  /** Mails left out of the timeline because their record did not pass the fidelity checks. */
  unverified: string[];
};
export type TopicCandidate = { id: string; title: string; firstAt: string; lastAt: string };
type Row = { entry: ProjectMemoryEntry; data: MailTopicData };

/** The topic a mail thread gets when no existing topic fits (also how mail filed before topics existed is grouped). */
export const topicIdOfThread = (threadKey: string): string => 'topic_' + hash('thread:' + threadKey).slice(0, 24);
/** The address of "Name <address>", or the whole value, in lower case. */
export const addressOf = (value: string): string => (value.match(/<([^>]+)>/)?.[1] ?? value).trim().toLowerCase();
const nameOf = (value: string): string =>
  value
    .replace(/<[^>]*>/, '')
    .replace(/^["'\s]+|["'\s]+$/g, '')
    .trim();
/** The subject without reply / forward prefixes. */
export const plainSubject = (subject: string): string =>
  subject.replace(/^\s*((re|fw|fwd|aw|sv|答复|回复|转发)\s*[:：]\s*)+/gi, '').trim();
const day = (iso: string): string => iso.slice(0, 10);
const firstSentence = (text: string): string =>
  (text.split(/(?<=[。！？])|(?<=[.!?])\s+|\n+/)[0] ?? '').trim().slice(0, 300);
const isChat = (provider: string): boolean => provider === 'teams' || provider === 'whatsapp';
const keywords = (text: string): string[] => searchTerms(plainSubject(text)).filter((term) => !STOP_WORDS.has(term));

/** The topic as one readable document: what is searched, and what the page shows. */
export function renderTopic(data: MailTopicData): string {
  const head = [
    `主题：${data.title}`,
    `邮箱：${data.account}`,
    `起止：${day(data.firstAt)} 至 ${day(data.lastAt)}（共 ${data.mailCount} 封）`,
    data.people.length ? `参与的人：${data.people.join('; ')}` : '',
    data.status ? `现在的状态：${data.status}` : '',
  ].filter(Boolean);
  const tail = [
    ...(data.openItems.length ? ['未决事项：', ...data.openItems.map((item) => `- ${item}`)] : []),
    data.unverified.length ? `未列入时间线（记录未通过保真检查）：${data.unverified.join(', ')}` : '',
  ].filter(Boolean);
  const events = data.timeline.map((event) => `- ${day(event.at)} ${event.who}：${event.what} [${event.sourceId}]`);
  // A long topic keeps its newest events in the text; all of them stay in the structured timeline.
  let budget = TEXT_LIMIT - [...head, ...tail].join('\n').length - 80;
  const shown: string[] = [];
  for (const line of events.toReversed()) {
    budget -= line.length + 1;
    if (budget < 0) break;
    shown.unshift(line);
  }
  const hidden = events.length - shown.length;
  return [
    ...head,
    '时间线：',
    ...(hidden ? [`- （更早的 ${hidden} 条见主题详情）`] : []),
    ...(shown.length ? shown : hidden ? [] : ['- （没有可列出的记录）']),
    ...tail,
  ]
    .join('\n')
    .slice(0, TEXT_LIMIT);
}

/**
 * Topics of the mail memory: related mails of one mailbox under one record (`kind: 'mail-topic'` in the mail scope).
 * The model only says which topic a mail belongs to; the record itself (timeline, state, open items) is put together
 * here from the mails' stored records, so it contains nothing the mails do not say.
 */
export class MailTopics {
  private cache: { at: number; rows: Row[]; byMember: Map<string, string> } | null = null;

  constructor(
    private readonly store: MemoryStore,
    private readonly now: () => Date,
    /** Folder for the migration and retention markers (`data/knowledge/mail`). */
    private readonly stateDir: string
  ) {}

  private load(): { rows: Row[]; byMember: Map<string, string> } {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache;
    const rows = this.store.database
      .prepare("SELECT payload FROM entries WHERE scope=? AND deleted=0 AND json_extract(payload,'$.kind')=?")
      .all(MAIL_SCOPE, TOPIC_KIND)
      .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry)
      .map((entry) => ({ entry, data: entry.mail as unknown as MailTopicData }))
      .filter((row) => row.data && Array.isArray(row.data.members));
    const byMember = new Map<string, string>();
    for (const row of rows) for (const member of row.data.members) byMember.set(member, row.entry.id);
    this.cache = { at: Date.now(), rows, byMember };
    return this.cache;
  }

  /** Mail entry id -> topic id, for every filed mail. */
  memberIndex(): Map<string, string> {
    return this.load().byMember;
  }

  private live(id: string): ProjectMemoryEntry | undefined {
    const entry = this.store.readEntry(MAIL_SCOPE, id);
    return entry && !entry.deleted && entry.kind === TOPIC_KIND ? entry : undefined;
  }

  /** The topic of a thread: its own topic, or the one an earlier mail of the thread was filed under. */
  threadTopic(threadKey: string, threadId: string): string | undefined {
    const own = topicIdOfThread(threadKey);
    if (this.live(own)) return own;
    const members = (this.store.readEntry(MAIL_SCOPE, threadId)?.mail as { members?: string[] } | undefined)?.members;
    const index = this.memberIndex();
    for (const member of (members ?? []).toReversed()) {
      const topic = index.get(member);
      if (topic) return topic;
    }
    return undefined;
  }

  /**
   * Existing topics offered to the model for a new mail: same mailbox, active within 60 days of the mail, those that
   * share a contact or a subject word first, 15 at most. `prefer` (the mail's own thread) always leads.
   */
  candidates(mail: {
    accountId: string;
    receivedAt: string;
    subject: string;
    addresses: string[];
    prefer?: string;
  }): TopicCandidate[] {
    const at = Date.parse(mail.receivedAt);
    const span = TOPIC_WINDOW_DAYS * DAY_MS;
    const addresses = new Set(mail.addresses.map((address) => address.toLowerCase()).filter(Boolean));
    const words = new Set(keywords(mail.subject));
    return this.load()
      .rows.filter(
        ({ entry, data }) =>
          data.accountId === mail.accountId &&
          (entry.id === mail.prefer || (Date.parse(data.lastAt) >= at - span && Date.parse(data.firstAt) <= at + span))
      )
      .map(({ entry, data }) => ({
        row: { id: entry.id, title: data.title, firstAt: data.firstAt, lastAt: data.lastAt },
        score:
          (entry.id === mail.prefer ? 1000 : 0) +
          3 * data.people.filter((person) => addresses.has(addressOf(person))).length +
          2 * keywords(data.title).filter((word) => words.has(word)).length,
      }))
      .toSorted((a, b) => b.score - a.score || b.row.lastAt.localeCompare(a.row.lastAt))
      .slice(0, TOPIC_CANDIDATES)
      .map((item) => item.row);
  }

  /**
   * Where a mail goes: the topic it was already in, else the offered topic the model named, else its thread's topic,
   * else a new one. An id the model made up counts as "new topic".
   */
  resolve(mail: {
    threadKey: string;
    threadId: string;
    subject: string;
    filing: MailFiling;
    offered: string[];
    previous?: string;
  }): { id: string; title: string } {
    const titled = (id: string): { id: string; title: string } => ({
      id,
      title: (this.live(id)?.mail as MailTopicData | undefined)?.title ?? '',
    });
    if (mail.previous && this.live(mail.previous)) return titled(mail.previous);
    if (mail.filing.topicId && mail.offered.includes(mail.filing.topicId) && this.live(mail.filing.topicId))
      return titled(mail.filing.topicId);
    const thread = this.threadTopic(mail.threadKey, mail.threadId);
    if (thread) return titled(thread);
    return {
      id: topicIdOfThread(mail.threadKey),
      title: mail.filing.topicTitle || plainSubject(mail.subject) || '(no subject)',
    };
  }

  /** Files mails under a topic (created when missing) and rebuilds its record from the mails' stored records. */
  attach(topicId: string, mailIds: string[], seed: { accountId: string; account: string; title: string }): void {
    const previous = this.store.readEntry(MAIL_SCOPE, topicId);
    const alive = previous && !previous.deleted && previous.kind === TOPIC_KIND ? previous : undefined;
    const old = alive?.mail as MailTopicData | undefined;
    const members = [...new Set([...(old?.members ?? []), ...mailIds])];
    const records = members
      .map((member) => this.store.readEntry(MAIL_SCOPE, member))
      .filter((entry): entry is ProjectMemoryEntry => Boolean(entry && !entry.deleted && entry.kind === 'mail'))
      .map((entry) => ({ id: entry.id, record: entry.mail as unknown as MailRecord }))
      .filter(({ record }) => Boolean(record?.compression && record.receivedAt))
      .toSorted((a, b) => a.record.receivedAt.localeCompare(b.record.receivedAt));
    if (!records.length) return;
    const account = old?.account || seed.account;
    const owner = account.toLowerCase();
    const who = (from: string): string => nameOf(from) || addressOf(from) || '?';
    const people = new Map<string, string>();
    const person = (name: string, email: string): void => {
      const key = (email || name).toLowerCase();
      if (!key || email.toLowerCase() === owner || people.has(key)) return;
      people.set(key, name && email && name !== email ? `${name} <${email}>` : name || email);
    };
    const open = new Map<string, string>();
    for (const { record } of records) {
      const address = addressOf(record.from);
      person(nameOf(record.from), address.includes('@') ? address : '');
      for (const item of record.compression.people) person(item.name, item.email);
      const label = `[${day(record.receivedAt)} ${who(record.from)}]`;
      // Whether a later mail settled an item cannot be told from the records, so every item stays as written.
      for (const question of record.compression.questions) open.set(question, `${label} ${question}`);
      for (const item of record.compression.action_items) {
        const line = `${item.who || '?'}: ${item.what}${item.due ? ` (due ${item.due})` : ''}`;
        open.set(line, `${label} ${line}`);
      }
    }
    const verified = records.filter(({ record }) => record.metrics?.passed !== false);
    const newest = records.at(-1)!.record;
    const data: MailTopicData = {
      accountId: old?.accountId || seed.accountId,
      account,
      title: old?.title || seed.title || plainSubject(newest.subject) || '(no subject)',
      members,
      mailCount: records.length,
      firstAt: records[0].record.receivedAt,
      lastAt: newest.receivedAt,
      status: firstSentence(newest.compression.summary),
      people: [...people.values()].slice(0, PEOPLE),
      timeline: verified
        .filter(({ record }) => record.compression.what_happened)
        .map(({ id, record }) => ({
          at: record.receivedAt,
          who: who(record.from),
          what: record.compression.what_happened.slice(0, EVENT_CHARS),
          sourceId: id,
        })),
      openItems: [...open.values()].slice(-OPEN_ITEMS),
      unverified: records.filter(({ record }) => record.metrics?.passed === false).map(({ id }) => id),
    };
    const text = renderTopic(data);
    // Nothing new (a repeated migration, a mail filed twice): no new revision.
    if (alive && alive.text === text && JSON.stringify(alive.mail) === JSON.stringify(data)) return;
    const now = this.now().toISOString();
    this.store.saveEntry(MAIL_SCOPE, {
      id: topicId,
      title: `Mail topic: ${data.title} (${data.account})`.slice(0, 160),
      text,
      kind: TOPIC_KIND,
      mail: data,
      sourceIds: members.slice(-40),
      createdAt: alive?.createdAt || now,
      updatedAt: now,
      validFrom: data.lastAt,
      revision: (previous?.revision || 0) + 1,
      pinned: alive?.pinned || false,
      verification: 'reported',
    });
    this.cache = null;
  }

  private summary(row: Row): InboxTopicSummary {
    return {
      id: row.entry.id,
      accountId: row.data.accountId,
      title: row.data.title,
      status: row.data.status,
      mailCount: row.data.mailCount,
      firstAt: row.data.firstAt,
      lastAt: row.data.lastAt,
      expiresAt: new Date(Date.parse(row.data.lastAt) + TOPIC_RETENTION_DAYS * DAY_MS).toISOString(),
      messageKeys: [],
    };
  }

  /** All topics, newest activity first (`messageKeys` is filled by the caller, who knows the Messages list). */
  summaries(): InboxTopicSummary[] {
    return this.load()
      .rows.map((row) => this.summary(row))
      .toSorted((a, b) => b.lastAt.localeCompare(a.lastAt));
  }

  detail(id: string): InboxTopicDetail {
    const entry = this.live(id);
    const data = entry?.mail as MailTopicData | undefined;
    if (!entry || !data) throw new Error('This topic no longer exists.');
    return {
      ...this.summary({ entry, data }),
      timeline: data.timeline,
      openItems: data.openItems,
      people: data.people,
      updatedAt: entry.updatedAt,
    };
  }

  /**
   * Groups mail filed before topics existed: one topic per thread, built from the records already stored (no model
   * call). Works through the mail entries a batch at a time and remembers where it stopped; running it again adds
   * nothing that is already filed.
   */
  migrate(limit = 40): { filed: number; done: boolean } {
    const file = safePath(this.stateDir, 'topics-migration.json');
    const state = readJson<{ done: boolean; cursor: string }>(file, { done: false, cursor: '' });
    if (state.done) return { filed: 0, done: true };
    const entries = this.store.database
      .prepare(
        "SELECT payload FROM entries WHERE scope=? AND deleted=0 AND json_extract(payload,'$.kind')='mail' AND id>? ORDER BY id LIMIT ?"
      )
      .all(MAIL_SCOPE, state.cursor, limit)
      .map((row) => JSON.parse(String(row.payload)) as ProjectMemoryEntry);
    const filed = this.memberIndex();
    const groups = new Map<string, { ids: string[]; seed: { accountId: string; account: string; title: string } }>();
    for (const entry of entries) {
      const record = entry.mail as unknown as MailRecord | undefined;
      if (!record?.threadKey || !record.key || isChat(record.provider) || filed.has(entry.id)) continue;
      const topicId = topicIdOfThread(record.threadKey);
      const group = groups.get(topicId) ?? {
        ids: [],
        seed: {
          accountId: record.key.slice(0, Math.max(0, record.key.indexOf(':'))),
          account: record.account,
          title: plainSubject(record.subject) || '(no subject)',
        },
      };
      group.ids.push(entry.id);
      groups.set(topicId, group);
    }
    let count = 0;
    for (const [topicId, group] of groups) {
      this.attach(topicId, group.ids, group.seed);
      count += group.ids.length;
    }
    const done = entries.length < limit;
    atomicWrite(file, {
      done,
      cursor: entries.at(-1)?.id ?? state.cursor,
      ...(done ? { finishedAt: this.now().toISOString() } : {}),
    });
    return { filed: count, done };
  }

  /**
   * Once a day: deletes topic records whose newest mail is more than a year old. Only the topic record goes; the
   * mails, threads, contacts and originals stay. A topic the user pinned or edited is kept.
   */
  async expire(): Promise<string[]> {
    const file = safePath(this.stateDir, 'topics-retention.json');
    const now = this.now();
    const last = Date.parse(readJson<{ at: string }>(file, { at: '' }).at);
    if (!Number.isNaN(last) && now.getTime() - last < DAY_MS) return [];
    this.cache = null;
    const limit = now.getTime() - TOPIC_RETENTION_DAYS * DAY_MS;
    const removed: string[] = [];
    for (const { entry, data } of this.load().rows) {
      if (!(Date.parse(data.lastAt) < limit)) continue;
      try {
        await this.store.edit(MAIL_SCOPE, entry.id, entry.revision, { deleted: true }, false);
        removed.push(entry.id);
      } catch {
        /* Kept: the user maintains it, or it changed just now. */
      }
    }
    this.cache = null;
    if (removed.length) this.store.audit({ action: 'mail-topic-expire', count: removed.length, ids: removed });
    atomicWrite(file, { at: now.toISOString() });
    return removed;
  }
}
