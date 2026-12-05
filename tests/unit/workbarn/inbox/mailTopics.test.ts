import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMemoryEntry } from '@/common/platformTypes';
import { mailEntryId, threadKey, type MailEvent } from '@/process/services/workbarn/memory/mailMemory';
import { topicIdOfThread, type MailTopicData } from '@/process/services/workbarn/updates/inbox/topics';
import { harness, OWNER } from './fixtures';

let h: ReturnType<typeof harness>;
afterEach(() => {
  delete process.env.WORKBARN_MAIL_PER_HOUR;
  h.close();
});

const topicOf = (subject: string): string => topicIdOfThread(threadKey(OWNER, subject));
const topics = (): ProjectMemoryEntry[] =>
  h.store.entries('mail', '', 0, 500).filter((row) => row.kind === 'mail-topic');
const data = (id: string): MailTopicData => h.store.readEntry('mail', id)?.mail as unknown as MailTopicData;

/** A mail record as the memory held it before topics existed. */
function legacy(id: string, subject: string, receivedAt: string, provider = 'gmail'): ProjectMemoryEntry {
  const key = `gmail-me:${id}`;
  return {
    id: mailEntryId(key),
    title: `Mail: ${subject}`,
    text: `[Gmail] ${subject}`,
    kind: 'mail',
    mail: {
      key,
      provider,
      account: OWNER,
      subject,
      from: 'Alice <alice@partner.example>',
      to: [OWNER],
      receivedAt,
      threadKey: threadKey(OWNER, subject),
      bodyHash: 'x',
      compression: {
        summary: `Summary ${id}.`,
        what_happened: `Event ${id}`,
        people: [],
        action_items: [],
        questions: [`Question ${id}?`],
      },
      keptVerbatim: [],
      metrics: { passed: true },
      compressedAt: receivedAt,
    },
    createdAt: receivedAt,
    updatedAt: receivedAt,
    revision: 1,
    pinned: false,
  };
}

describe('mail topics', () => {
  it('joins the offered topic the model names, opens a new one for a new title or an id that does not exist', async () => {
    h = harness({ now: '2026-11-20T12:00:00Z' });
    h.mails.push(
      { id: 'm1', from: 'Alice <alice@partner.example>', subject: 'Quote for clinic A', date: '2026-11-10T10:00:00Z' },
      { id: 'm2', from: 'Alice <alice@partner.example>', subject: 'Pricing follow-up', date: '2026-11-12T10:00:00Z' },
      { id: 'm3', from: 'Bob <bob@lab.example>', subject: 'Lab schedule', date: '2026-11-13T10:00:00Z' },
      { id: 'm4', from: 'Bob <bob@lab.example>', subject: 'Re: Lab schedule', date: '2026-11-14T10:00:00Z' }
    );
    const first = topicOf('Quote for clinic A');
    h.answers['Quote for clinic A'] = { topic_title: 'Clinic A quote' };
    h.answers['Pricing follow-up'] = { topic_id: first, topic_title: 'Clinic A quote' };
    h.answers['Lab schedule'] = { topic_id: 'topic_madeup', topic_title: 'Lab schedule plan' };

    expect((await h.mail.ingest('gmail-me:m1'))?.topicId).toBe(first);
    // A different subject, same matter: the model was shown the existing topic and chose it.
    const second = await h.mail.ingest('gmail-me:m2');
    expect(h.inputs.at(-1)).toContain(`${first} | Clinic A quote | 2026-11-10..2026-11-10`);
    expect(h.inputs.at(-1)).toContain(`<mailbox-owner>${OWNER}</mailbox-owner>`);
    expect(second?.topicId).toBe(first);
    // An id the model made up is not followed: the mail opens its own topic.
    const third = await h.mail.ingest('gmail-me:m3');
    expect(third?.topicId).toBe(topicOf('Lab schedule'));
    // A reply in the same thread follows its thread without the model saying so.
    expect((await h.mail.ingest('gmail-me:m4'))?.topicId).toBe(topicOf('Lab schedule'));

    expect(
      topics()
        .map((row) => [data(row.id).title, data(row.id).mailCount])
        .toSorted()
    ).toEqual([
      ['Clinic A quote', 2],
      ['Lab schedule plan', 2],
    ]);
    // The topic is ordinary mail memory: found by search, and the thread records are untouched.
    expect(h.store.entries('mail', 'Clinic A quote').some((row) => row.kind === 'mail-topic')).toBe(true);
    expect(h.store.entries('mail', '', 0, 500).filter((row) => row.kind === 'mail-thread')).toHaveLength(3);
  });

  it('builds the record from the mails: events oldest first, only what happened, open items as written', async () => {
    h = harness({ now: '2026-11-20T12:00:00Z' });
    h.mails.push(
      { id: 'late', from: 'Alice <alice@partner.example>', subject: 'Re: Quote', date: '2026-11-12T10:00:00Z' },
      { id: 'early', from: 'Bob Stone <bob@partner.example>', subject: 'Quote', date: '2026-11-10T10:00:00Z' }
    );
    h.answers['Re: Quote'] = {
      what_happened: 'Alice sent the revised quote.',
      summary: 'The revised quote is in. Alice waits for a decision.',
      questions: ['Is the discount final?'],
    };
    h.answers.Quote = {
      what_happened: 'Bob asked for a quote.',
      summary: 'SECRET SUMMARY of the first mail.',
      action_items: [{ who: 'me', what: 'send the price list', due: 'Friday' }],
    };
    // Filed newest first, as the first scan does.
    await h.mail.ingest('gmail-me:late');
    await h.mail.ingest('gmail-me:early');

    const detail = h.insights.topic(topicOf('Quote'));
    expect(detail.timeline).toEqual([
      {
        at: '2026-11-10T10:00:00.000Z',
        who: 'Bob Stone',
        what: 'Bob asked for a quote.',
        sourceId: mailEntryId('gmail-me:early'),
      },
      {
        at: '2026-11-12T10:00:00.000Z',
        who: 'Alice',
        what: 'Alice sent the revised quote.',
        sourceId: mailEntryId('gmail-me:late'),
      },
    ]);
    expect(JSON.stringify(detail.timeline)).not.toContain('SECRET SUMMARY');
    expect(detail.status).toBe('The revised quote is in.');
    expect(detail.openItems).toEqual([
      '[2026-11-10 Bob Stone] me: send the price list (due Friday)',
      '[2026-11-12 Alice] Is the discount final?',
    ]);
    expect(detail.people).toContain('Bob Stone <bob@partner.example>');
    expect(detail).toMatchObject({
      mailCount: 2,
      firstAt: '2026-11-10T10:00:00.000Z',
      lastAt: '2026-11-12T10:00:00.000Z',
      expiresAt: '2027-11-12T10:00:00.000Z',
    });
    const text = h.store.readEntry('mail', detail.id)!.text;
    expect(text).toContain('主题：Quote');
    expect(text.indexOf('Bob asked for a quote.')).toBeLessThan(text.indexOf('Alice sent the revised quote.'));
    expect(text).toContain('未决事项：');
  });

  it('never expects a reply to the owner’s own mail or to mail the owner only got a copy of', async () => {
    h = harness({ now: '2026-11-20T12:00:00Z' });
    h.mails.push(
      { id: 'ask', from: 'Alice <alice@partner.example>', subject: 'Can you confirm?', date: '2026-11-19T10:00:00Z' },
      {
        id: 'own',
        from: `Me <${OWNER}>`,
        to: 'alice@partner.example',
        subject: 'My question',
        date: '2026-11-19T11:00:00Z',
      },
      {
        id: 'copy',
        from: 'Alice <alice@partner.example>',
        to: 'bob@partner.example',
        cc: OWNER,
        subject: 'For Bob',
        date: '2026-11-19T12:00:00Z',
      }
    );
    for (const subject of ['Can you confirm?', 'My question', 'For Bob'])
      h.answers[subject] = { awaiting_reply: true, reply_reason: 'Please confirm by Friday.' };
    expect((await h.mail.ingest('gmail-me:ask'))?.filing).toMatchObject({
      awaitingReply: true,
      replyReason: 'Please confirm by Friday.',
    });
    expect((await h.mail.ingest('gmail-me:own'))?.filing).toMatchObject({ awaitingReply: false, replyReason: '' });
    expect((await h.mail.ingest('gmail-me:copy'))?.filing).toMatchObject({ awaitingReply: false, replyReason: '' });
  });

  it('groups mail of the old memory by thread, a batch at a time, and adds nothing when run again', () => {
    h = harness({ now: '2026-11-20T12:00:00Z' });
    for (const entry of [
      legacy('a1', 'Order 77 delayed', '2026-09-02T10:00:00.000Z'),
      legacy('a2', 'Re: Order 77 delayed', '2026-09-01T10:00:00.000Z'),
      legacy('b1', 'Trade show', '2026-08-01T10:00:00.000Z'),
      legacy('c1', 'Chat with Dan', '2026-08-02T10:00:00.000Z', 'whatsapp'),
    ])
      h.store.saveEntry('mail', entry);
    const topicsApi = h.mail.topics;
    let rounds = 0;
    while (!topicsApi.migrate(2).done) rounds++;
    expect(rounds).toBeGreaterThan(0);
    const order = data(topicOf('Order 77 delayed'));
    expect(order.timeline.map((event) => event.what)).toEqual(['Event a2', 'Event a1']);
    expect(order).toMatchObject({ title: 'Order 77 delayed', mailCount: 2, accountId: 'gmail-me' });
    expect(topics()).toHaveLength(2);
    // No model was asked, and the old thread and mail records were not rewritten.
    expect(h.compress).not.toHaveBeenCalled();
    expect(h.store.readEntry('mail', mailEntryId('gmail-me:a1'))?.revision).toBe(1);

    const revisions = topics().map((row) => [row.id, row.revision]);
    expect(topicsApi.migrate(2)).toEqual({ filed: 0, done: true });
    // Even from scratch (the marker lost), the same mails end up in the same topics once.
    fs.rmSync(path.join(h.mail.dir, 'topics-migration.json'));
    while (!topicsApi.migrate(2).done);
    expect(topics().map((row) => [row.id, row.revision])).toEqual(revisions);
  });

  it('deletes only topic records whose newest mail is over a year old, once a day, and logs the ids', async () => {
    h = harness({ now: '2026-11-20T12:00:00Z' });
    h.store.saveEntry('mail', legacy('old', 'Old matter', '2025-11-01T10:00:00.000Z'));
    h.store.saveEntry('mail', legacy('edge', 'Recent enough', '2025-11-25T10:00:00.000Z'));
    while (!h.mail.topics.migrate().done);
    const before = h.store.entries('mail', '', 0, 500).filter((row) => row.kind !== 'mail-topic').length;

    expect(await h.mail.topics.expire()).toEqual([topicOf('Old matter')]);
    expect(topics().map((row) => row.id)).toEqual([topicOf('Recent enough')]);
    expect(h.store.readEntry('mail', topicOf('Old matter'))?.deleted).toBe(true);
    // The mails themselves (and everything else) stay.
    expect(h.store.entries('mail', '', 0, 500).filter((row) => row.kind !== 'mail-topic')).toHaveLength(before);
    expect(h.store.readEntry('mail', mailEntryId('gmail-me:old'))?.deleted).toBeFalsy();
    const audit = fs
      .readdirSync(path.join(h.root, 'data', 'audit'))
      .map((file) => fs.readFileSync(path.join(h.root, 'data', 'audit', file), 'utf8'))
      .join('');
    expect(audit).toContain('"action":"mail-topic-expire"');
    expect(audit).toContain(topicOf('Old matter'));
    expect(audit).not.toContain('Old matter');

    // Checked once a day: ten days later the second topic is past a year, but not within the same day.
    h.setNow('2026-11-20T20:00:00Z');
    expect(await h.mail.topics.expire()).toEqual([]);
    h.setNow('2026-11-30T12:00:00Z');
    expect(await h.mail.topics.expire()).toEqual([topicOf('Recent enough')]);
  });
});

describe('mail memory queue', () => {
  it('compresses new mail before mail of the first scan and reports each outcome', async () => {
    h = harness({ now: '2026-11-20T12:00:00Z' });
    for (const id of ['old1', 'old2', 'new1'])
      h.mails.push({
        id,
        from: 'Alice <alice@partner.example>',
        subject: `Subject ${id}`,
        date: '2026-11-19T10:00:00Z',
      });
    const events: MailEvent[] = [];
    h.mail.onEvent((event) => events.push(event));
    h.mail.enqueue('gmail-me:old1', 'low');
    h.mail.enqueue('gmail-me:old2', 'low');
    h.mail.enqueue('gmail-me:new1');
    await h.mail.idle();
    // old1 was already being read when the new mail came; the new mail then goes ahead of old2.
    expect(events.map((event) => [event.key, event.priority, event.status])).toEqual([
      ['gmail-me:old1', 'low', 'filed'],
      ['gmail-me:new1', 'high', 'filed'],
      ['gmail-me:old2', 'low', 'filed'],
    ]);
    h.mail.enqueue('gmail-me:new1');
    await h.mail.idle();
    expect(events.at(-1)).toMatchObject({ key: 'gmail-me:new1', status: 'skipped' });
  });

  it('keeps to the hourly limit, which WORKBARN_MAIL_PER_HOUR changes', async () => {
    process.env.WORKBARN_MAIL_PER_HOUR = '1';
    h = harness({ now: '2026-11-20T12:00:00Z' });
    for (const id of ['r1', 'r2'])
      h.mails.push({
        id,
        from: 'Alice <alice@partner.example>',
        subject: `Subject ${id}`,
        date: '2026-11-19T10:00:00Z',
      });
    const events: MailEvent[] = [];
    h.mail.onEvent((event) => events.push(event));
    expect(h.mail.capacity()).toBe(1);
    h.mail.enqueue('gmail-me:r1', 'low');
    h.mail.enqueue('gmail-me:r2', 'low');
    await h.mail.idle();
    expect(events.map((event) => event.status)).toEqual(['filed', 'deferred']);
    expect(h.mail.capacity()).toBe(0);
    expect(h.mail.has('gmail-me:r2')).toBe(false);
    expect(h.mail.reserved()).toBe(0);
    // An hour later there is room again; new mail that had to wait has first claim on it.
    h.advance(61 * 60_000);
    expect(h.mail.capacity()).toBe(1);
    // (Fake timers: the retry of the put-off mail must not fire after the test.)
    vi.useFakeTimers();
    try {
      h.mail.enqueue('gmail-me:r2');
      await h.mail.idle();
      h.mails.push({
        id: 'r3',
        from: 'Alice <alice@partner.example>',
        subject: 'Subject r3',
        date: '2026-11-19T10:00:00Z',
      });
      h.mail.enqueue('gmail-me:r3');
      await h.mail.idle();
      expect(events.at(-1)).toMatchObject({ key: 'gmail-me:r3', priority: 'high', status: 'deferred' });
      expect(h.mail.reserved()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
