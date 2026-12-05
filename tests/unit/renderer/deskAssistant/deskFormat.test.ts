import { describe, expect, it } from 'vitest';
import type { DeskTaskItem, InboxReminder } from '@/common/platformTypes';
import { senderName } from '@/common/utils/senderName';
import { badgeText, oneLine, runningFor, timeAgo } from '@renderer/pages/deskAssistant/deskFormat';

const t = (key: string, options?: Record<string, unknown>): string =>
  options ? `${key}:${JSON.stringify(options)}` : key;

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;

const task = (state: DeskTaskItem['state']): DeskTaskItem => ({
  conversationId: state,
  title: '',
  project: '',
  state,
  since: NOW,
  snippet: '',
});
const reminders = (count: number): InboxReminder[] =>
  Array.from({ length: count }, (_, index) => ({ id: String(index) }) as InboxReminder);

describe('the number on the ball', () => {
  it('adds reminders and conversations waiting for the user', () => {
    const tasks = [task('waiting_user'), task('waiting_user'), task('done'), task('running')];
    expect(badgeText({ tasks, reminders: reminders(3) })).toBe('5');
  });

  it('is empty when nothing waits, so no badge is drawn', () => {
    expect(badgeText({ tasks: [task('done'), task('running')], reminders: [] })).toBe('');
  });

  it('stops counting at 99', () => {
    expect(badgeText({ tasks: [], reminders: reminders(150) })).toBe('99+');
  });
});

describe('how long ago', () => {
  it.each([
    [30_000, 'desk.time.justNow'],
    [5 * MINUTE, 'desk.time.minutes:{"count":5}'],
    [3 * 60 * MINUTE, 'desk.time.hours:{"count":3}'],
    [50 * 60 * MINUTE, 'desk.time.days:{"count":2}'],
  ])('%i ms ago reads %s', (passed, text) => {
    expect(timeAgo(NOW - passed, NOW, t)).toBe(text);
  });

  it('reads ISO dates as well as times', () => {
    expect(timeAgo(new Date(NOW - 5 * MINUTE).toISOString(), NOW, t)).toBe('desk.time.minutes:{"count":5}');
  });

  it('is empty for a date that cannot be read, and "just now" for a time in the future', () => {
    expect([timeAgo('not a date', NOW, t), timeAgo(NOW + MINUTE, NOW, t)]).toEqual(['', 'desk.time.justNow']);
  });
});

describe('how long something has been running', () => {
  it('counts minutes, never less than one', () => {
    expect([runningFor(NOW - 10_000, NOW, t), runningFor(NOW - 12 * MINUTE, NOW, t)]).toEqual([
      'desk.duration.minutes:{"count":1}',
      'desk.duration.minutes:{"count":12}',
    ]);
  });

  it('switches to hours and minutes after an hour', () => {
    expect(runningFor(NOW - 125 * MINUTE, NOW, t)).toBe('desk.duration.hours:{"hours":2,"minutes":5}');
  });
});

describe('short texts', () => {
  it('shows a sender by name, and an address alone as it is', () => {
    expect([senderName('"Bob Lee" <bob@x.com>'), senderName('<carol@y.com>'), senderName('')]).toEqual([
      'Bob Lee',
      'carol@y.com',
      '',
    ]);
  });

  it('puts a long text on one shortened line', () => {
    const line = oneLine('first line\n  second line ' + 'x'.repeat(300), 40);
    expect([line.startsWith('first line second line'), line.length, line.endsWith('…')]).toEqual([true, 40, true]);
  });
});
