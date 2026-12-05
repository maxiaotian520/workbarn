import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  InboxReminders,
  REMIND_EVERY_MS,
  type ReminderInput,
} from '@/process/services/workbarn/updates/inbox/reminders';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe('reply reminders store', () => {
  let dir: string;
  let now: Date;
  let reminders: InboxReminders;
  const mail = (id: string, since: string): ReminderInput => ({
    key: `gmail-me:${id}`,
    provider: 'gmail',
    accountId: 'gmail-me',
    from: 'Alice <alice@partner.example>',
    subject: `Subject ${id}`,
    reason: 'Please confirm.',
    since,
  });
  const at = (offset: number): string => new Date(now.getTime() + offset).toISOString();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-reminders-'));
    now = new Date('2026-11-20T12:00:00Z');
    reminders = new InboxReminders(path.join(dir, 'inbox-reminders.json'), () => now);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('starts a reminder only for a message of the last 14 days', () => {
    expect(reminders.add(mail('fresh', at(-14 * DAY + HOUR)))).toBe(true);
    expect(reminders.add(mail('stale', at(-14 * DAY - HOUR)))).toBe(false);
    expect(reminders.add(mail('fresh', at(-HOUR)))).toBe(false);
    expect(reminders.list().map((item) => item.key)).toEqual(['gmail-me:fresh']);
  });

  it('counts at once and comes due four hours after the later of arrival and now, then every four hours', () => {
    reminders.add(mail('m1', at(-10 * HOUR)));
    const [added] = reminders.list();
    expect(added).toMatchObject({ lastRemindedAt: null, nextRemindAt: at(REMIND_EVERY_MS) });
    now = new Date(now.getTime() + 4 * HOUR - 60_000);
    expect(reminders.takeDue()).toEqual([]);
    now = new Date(now.getTime() + 60_000);
    const due = reminders.takeDue();
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ lastRemindedAt: now.toISOString(), nextRemindAt: at(REMIND_EVERY_MS) });
    // Announced once: nothing more until the next four hours are over.
    expect(reminders.takeDue()).toEqual([]);
    now = new Date(now.getTime() + 4 * HOUR);
    expect(reminders.takeDue()).toHaveLength(1);
  });

  it('does not rebuild a settled mail, and reopens a chat only for a newer message', () => {
    reminders.add(mail('m1', at(-HOUR)));
    expect(reminders.resolve('gmail-me:m1')).toBe(true);
    expect(reminders.add(mail('m1', at(-HOUR)))).toBe(false);
    const chat: ReminderInput = { ...mail('c', at(-HOUR)), key: 'wa:1@c.us', provider: 'whatsapp', version: 'v1' };
    expect(reminders.add(chat)).toBe(true);
    reminders.resolve(chat.key, 'v1');
    expect(reminders.add(chat)).toBe(false);
    expect(reminders.add({ ...chat, version: 'v2' })).toBe(true);
  });

  it('survives a restart and asks about each mail every 5 minutes, or sooner when asked to', () => {
    reminders.add(mail('m1', at(-HOUR)));
    reminders.resolve('gmail-me:gone');
    const again = new InboxReminders(path.join(dir, 'inbox-reminders.json'), () => now);
    expect(again.list().map((item) => item.key)).toEqual(['gmail-me:m1']);
    expect(again.isDismissed('gmail-me:gone')).toBe(true);
    const [reminder] = again.needingCheck(5);
    again.markChecked(reminder.id);
    expect(again.needingCheck(5)).toEqual([]);
    now = new Date(now.getTime() + 2 * 60_000);
    expect(again.needingCheck(5)).toEqual([]);
    expect(again.needingCheck(5, 60_000)).toHaveLength(1);
    now = new Date(now.getTime() + 3 * 60_000);
    expect(again.needingCheck(5)).toHaveLength(1);
  });
});
