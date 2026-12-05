import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InboxCategory, InboxMessage } from '@/common/platformTypes';
import type { MailEvent } from '@/process/services/workbarn/memory/mailMemory';
import { HISTORY_PAGE } from '@/process/services/workbarn/updates/MailInboxService';
import { MailBackfill } from '@/process/services/workbarn/updates/inbox/backfill';
import { harness } from './fixtures';

const DAY = 86_400_000;

describe('first mail scan (progress and order)', () => {
  let dir: string;
  let file: string;
  let now: Date;
  /** The fake mailboxes: account id -> rows. */
  let boxes: Record<string, InboxMessage[]>;
  let filed: Set<string>;
  let capacity: number;
  let queued: string[];
  let listed: Array<{ id: string; before: string }>;
  let listError: string | null;
  let audits: Array<Record<string, unknown>>;

  const row = (accountId: string, id: string, receivedAt: string, category: InboxCategory = 'main'): InboxMessage => ({
    key: `${accountId}:${id}`,
    accountId,
    provider: 'gmail',
    from: 'Alice <alice@partner.example>',
    subject: id,
    preview: '',
    receivedAt,
    unread: false,
    isAd: category === 'ad',
    link: null,
    category,
  });
  const daysAgo = (days: number): string => new Date(now.getTime() - days * DAY).toISOString();
  const scan = (startDelayMs = 0): MailBackfill =>
    new MailBackfill({
      file,
      now: () => now,
      startDelayMs,
      mailboxes: async () => Object.keys(boxes),
      list: async (id, range) => {
        if (listError) throw new Error(listError);
        listed.push({ id, before: range.before });
        const rows = boxes[id]
          .filter((item) => item.receivedAt >= range.after && item.receivedAt <= range.before)
          .toSorted((a, b) => b.receivedAt.localeCompare(a.receivedAt));
        return { rows: rows.slice(0, HISTORY_PAGE), more: rows.length >= HISTORY_PAGE };
      },
      filed: (key) => filed.has(key),
      capacity: () => capacity,
      enqueue: (key) => queued.push(key),
      audit: (entry) => audits.push(entry),
    });
  const event = (key: string, status: MailEvent['status']): MailEvent => ({ key, priority: 'low', status });
  /** Runs the scan with a model that files everything it is handed. */
  async function finish(backfill: MailBackfill, limit = 400): Promise<void> {
    for (let round = 0; round < limit; round++) {
      await backfill.tick();
      for (const key of queued.splice(0)) {
        filed.add(key);
        backfill.settle(event(key, 'filed'));
      }
      if (!backfill.view().running) break;
    }
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-backfill-'));
    file = path.join(dir, 'backfill.json');
    now = new Date('2026-11-20T12:00:00Z');
    boxes = { a: [], b: [] };
    filed = new Set();
    capacity = 30;
    queued = [];
    listed = [];
    listError = null;
    audits = [];
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('starts by itself after the delay, covers 183 days and hands over only main mail that is not filed yet', async () => {
    boxes.a = [
      row('a', 'new', daysAgo(1)),
      row('a', 'known', daysAgo(2)),
      row('a', 'notice', daysAgo(3), 'routine'),
      row('a', 'promo', daysAgo(4), 'ad'),
      row('a', 'half-year', daysAgo(182)),
      row('a', 'too-old', daysAgo(190)),
    ];
    filed.add('a:known');
    const backfill = scan(3 * 60_000);
    await backfill.tick();
    expect(backfill.view()).toMatchObject({ running: false, from: null, total: 0 });
    now = new Date(now.getTime() + 3 * 60_000);
    await backfill.tick();
    expect(backfill.view()).toMatchObject({
      running: true,
      paused: false,
      from: new Date(now.getTime() - 183 * DAY).toISOString(),
      total: 3,
      done: 1,
      error: null,
    });
    // Newest first.
    expect(queued).toEqual(['a:new', 'a:half-year']);
    await finish(backfill);
    expect(backfill.view()).toMatchObject({ running: false, total: 3, done: 3 });
  });

  it('pages back through large mailboxes, newest first across mailboxes, without counting a mail twice', async () => {
    for (let index = 0; index < 60; index++) boxes.a.push(row('a', `a${index}`, daysAgo(index + 0.5)));
    for (let index = 0; index < 30; index++) boxes.b.push(row('b', `b${index}`, daysAgo(index * 2 + 0.25)));
    // Twenty mails at the very same second, across a page boundary: listed again with the next page, counted once.
    for (let index = 0; index < 20; index++) boxes.a.push(row('a', `same${index}`, daysAgo(10.5)));
    const backfill = scan();
    capacity = 2;
    await backfill.tick();
    expect(queued).toEqual(['b:b0', 'a:a0']);
    capacity = 30;
    await finish(backfill);
    const view = backfill.view();
    expect(view).toMatchObject({ running: false, total: 110, done: 110, error: null });
    expect(filed.size).toBe(110);
    expect(new Set(listed.map((item) => item.id))).toEqual(new Set(['a', 'b']));
  });

  it('continues after a restart where it stopped and does not process filed mail again', async () => {
    for (let index = 0; index < 70; index++) boxes.a.push(row('a', `m${index}`, daysAgo(index + 0.5)));
    const first = scan();
    capacity = 2;
    await first.tick();
    const handed = queued.splice(0);
    expect(handed).toHaveLength(2);
    filed.add(handed[0]);
    first.settle(event(handed[0], 'filed'));
    const saved = first.view();
    expect(saved).toMatchObject({ running: true, done: 1 });
    expect(fs.existsSync(file)).toBe(true);

    // Workbarn restarts: the mail that was in flight is still waiting, the listed pages are not read again.
    const pagesBefore = listed.length;
    const second = scan(10 * DAY);
    expect(second.view()).toEqual(saved);
    capacity = 30;
    await finish(second);
    expect(second.view()).toMatchObject({ running: false, total: 70, done: 70 });
    expect(filed.size).toBe(70);
    expect(listed.length - pagesBefore).toBeLessThan(4);
    expect(new Set(listed.map((item) => item.id + item.before)).size).toBe(listed.length);
  });

  it('pauses and resumes, and the pause survives a restart', async () => {
    for (let index = 0; index < 10; index++) boxes.a.push(row('a', `m${index}`, daysAgo(index + 0.5)));
    const backfill = scan(10 * DAY);
    expect(backfill.start()).toMatchObject({ running: true, paused: false });
    expect(backfill.pause()).toMatchObject({ running: false, paused: true });
    await backfill.tick();
    expect(listed).toEqual([]);
    expect(queued).toEqual([]);
    const again = scan();
    expect(again.view()).toMatchObject({ running: false, paused: true });
    await again.tick();
    expect(queued).toEqual([]);
    expect(again.resume()).toMatchObject({ running: true, paused: false });
    await finish(again);
    expect(again.view()).toMatchObject({ running: false, paused: false, total: 10, done: 10 });
  });

  it('waits for the hourly rate, keeps a deferred mail and reports a listing error without stopping', async () => {
    for (let index = 0; index < 5; index++) boxes.a.push(row('a', `m${index}`, daysAgo(index + 0.5)));
    const backfill = scan();
    capacity = 0;
    await backfill.tick();
    expect(queued).toEqual([]);
    expect(backfill.view()).toMatchObject({ running: true, total: 5, done: 0 });
    capacity = 1;
    await backfill.tick();
    expect(queued.splice(0)).toEqual(['a:m0']);
    // The queue found the hourly limit used up by new mail: the mail stays first in line.
    backfill.settle(event('a:m0', 'deferred'));
    await backfill.tick();
    expect(queued.splice(0)).toEqual(['a:m0']);

    boxes.c = [row('c', 'late', daysAgo(1))];
    listError = 'Token expired';
    await backfill.tick();
    expect(backfill.view()).toMatchObject({ running: true, error: 'Token expired' });
    listError = null;
    capacity = 30;
    backfill.settle(event('a:m0', 'filed'));
    await finish(backfill);
    expect(backfill.view()).toMatchObject({ running: false, total: 6, done: 6, error: null });
  });

  it('gives a mail up after three failures among successes, but nothing while the model itself is down', async () => {
    for (let index = 0; index < 4; index++) boxes.a.push(row('a', `m${index}`, daysAgo(index + 0.5)));
    const backfill = scan();
    capacity = 1;
    // The model is down: every mail fails. After three failures in a row the scan waits an hour and keeps them all.
    for (let round = 0; round < 3; round++) {
      await backfill.tick();
      backfill.settle({ ...event(queued.splice(0)[0], 'error'), error: 'Codex exited with 1' });
    }
    expect(backfill.view()).toMatchObject({ running: true, total: 4, done: 0 });
    expect(backfill.view().error).toContain('trying again in an hour');
    // The pause is written to the audit log once; nothing switches to another model by itself.
    expect(audits).toEqual([
      expect.objectContaining({ action: 'mail-scan-hold', failures: 3, error: 'Codex exited with 1' }),
    ]);
    await backfill.tick();
    expect(queued).toEqual([]);
    now = new Date(now.getTime() + 61 * 60_000);
    // Back again; one mail keeps failing while the others are filed: only that one is left out.
    for (let round = 0; round < 20 && backfill.view().running; round++) {
      await backfill.tick();
      for (const key of queued.splice(0)) {
        if (key === 'a:m1') backfill.settle({ ...event(key, 'error'), error: 'bad mail' });
        else {
          filed.add(key);
          backfill.settle(event(key, 'filed'));
        }
      }
    }
    expect(backfill.view()).toMatchObject({ running: false, total: 4, done: 4 });
    expect(filed.has('a:m1')).toBe(false);
    expect(filed.size).toBe(3);
  });

  it('after the first scan, lists the last day again every 24 hours and counts only what is new', async () => {
    boxes.a = [row('a', 'first', daysAgo(5))];
    const backfill = scan();
    await finish(backfill);
    expect(backfill.view()).toMatchObject({ running: false, total: 1, done: 1 });
    const from = backfill.view().from;
    now = new Date(now.getTime() + 25 * 60 * 60_000);
    boxes.a.push(row('a', 'missed', new Date(now.getTime() - 2 * 60 * 60_000).toISOString()));
    await backfill.tick();
    expect(queued).toEqual(['a:missed']);
    await finish(backfill);
    expect(backfill.view()).toMatchObject({ running: false, total: 2, done: 2, from });
  });
});

describe('first mail scan (with the mailbox and the memory)', () => {
  let h: ReturnType<typeof harness>;
  afterEach(() => h.close());

  it('files the half year of main mail into topics, new mail first, and builds no stale reminders', async () => {
    h = harness({ now: '2026-11-20T12:00:00Z', startDelayMs: 0 });
    const day = (days: number): string => new Date(Date.parse('2026-11-20T12:00:00Z') - days * DAY).toISOString();
    for (let index = 0; index < 40; index++) {
      const subject = `Matter ${index % 8}`;
      h.mails.push({ id: `m${index}`, from: 'Alice <alice@partner.example>', subject, date: day(index * 4 + 1) });
      h.answers[subject] = { awaiting_reply: true, reply_reason: 'Please answer.' };
    }
    h.mails.push(
      { id: 'bill', from: 'Shop <orders@shop.example>', subject: 'Your order has shipped', date: day(3) },
      { id: 'beyond', from: 'Alice <alice@partner.example>', subject: 'Matter 0', date: day(200) }
    );
    await h.inbox.check();
    const order: string[] = [];
    h.mail.onEvent((event) => order.push(event.key));
    await h.insights.tick();
    // A new mail arrives while the scan's first old mails are waiting: it is filed before the rest of them.
    h.mails.push({
      id: 'fresh',
      from: 'Alice <alice@partner.example>',
      subject: 'Fresh matter',
      date: '2026-11-20T11:59:00Z',
    });
    await h.inbox.check();
    await h.settle();
    // At most the two old mails already handed over are ahead of it.
    expect(order.indexOf('gmail-me:fresh')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('gmail-me:fresh')).toBeLessThanOrEqual(2);
    for (let round = 0; round < 60 && h.insights.state().backfill.running; round++) {
      await h.insights.tick();
      await h.settle();
      // Keep the hourly rate out of the way: an hour passes between rounds.
      h.advance(60 * 60_000);
    }
    const state = h.insights.state();
    expect(state.backfill).toMatchObject({ running: false, paused: false, total: 40, done: 40, error: null });
    expect(state.backfill.from).toBe(day(183));
    // 40 old mails and the new one, each compressed once; the bill and the mail beyond half a year never were.
    expect(h.compress).toHaveBeenCalledTimes(41);
    expect(h.mail.has('gmail-me:bill')).toBe(false);
    expect(h.mail.has('gmail-me:beyond')).toBe(false);
    expect(state.topics.filter((topic) => topic.title.startsWith('Matter'))).toHaveLength(8);
    expect(state.topics.find((topic) => topic.title === 'Matter 0')?.mailCount).toBe(5);
    // Every old mail "awaits a reply", but only those of the last 14 days get a reminder.
    expect(state.reminders.map((item) => item.key).toSorted()).toEqual(
      ['gmail-me:m0', 'gmail-me:m1', 'gmail-me:m2', 'gmail-me:m3'].toSorted()
    );
    expect(fs.existsSync(path.join(h.mail.dir, 'backfill.json'))).toBe(true);
  });
});
