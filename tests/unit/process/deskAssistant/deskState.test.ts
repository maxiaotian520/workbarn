import { describe, expect, it } from 'vitest';
import type { InboxMessage, InboxReminder } from '@/common/platformTypes';
import {
  buildDeskTasks,
  deskTaskState,
  DONE_KEEP_MS,
  isListed,
  NOTICE_LINES,
  pruneDismissed,
  recentUnread,
  reminderNotice,
  RUNNING_KEEP_MS,
  SNIPPET_LENGTH,
  snippetOf,
  UNREAD_SHOWN,
  WAITING_KEEP_MS,
  type DeskConversationMeta,
} from '@process/deskAssistant/deskState';
import type { TaskEntry } from '@process/startup/taskLoop/rules';

const NOW = 1_800_000_000_000;

const entry = (patch: Partial<TaskEntry> = {}): TaskEntry => ({
  conversationId: 'c1',
  state: 'running',
  startedAt: NOW - 60_000,
  updatedAt: NOW - 30_000,
  turnOpen: false,
  autoContinues: 0,
  progress: 0,
  ...patch,
});

const meta = (rows: Record<string, Partial<DeskConversationMeta>>) => (id: string) =>
  rows[id] ? { title: id, project: '', snippet: '', ...rows[id] } : undefined;

const reminder = (patch: Partial<InboxReminder> = {}): InboxReminder => ({
  id: 'r1',
  key: 'gmail-me:1',
  provider: 'gmail',
  accountId: 'gmail-me',
  from: 'Bob <bob@x.com>',
  subject: 'Quote',
  reason: 'asks for a date',
  since: '2026-11-30T08:00:00Z',
  lastRemindedAt: null,
  nextRemindAt: '2026-11-30T12:00:00Z',
  ...patch,
});

/** Stand-in for i18n: the key with its options, so the test sees what was asked for. */
const t = (key: string, options?: Record<string, unknown>): string =>
  options ? `${key}:${JSON.stringify(options)}` : key;

describe('which panel a task belongs to', () => {
  it('shows tasks that continue by themselves as running', () => {
    expect(['running', 'waiting_restart', 'waiting_later'].map((state) => deskTaskState(state as never))).toEqual([
      'running',
      'running',
      'running',
    ]);
  });

  it('shows a task closed after its final summary as finished', () => {
    expect([deskTaskState('done'), deskTaskState('closed')]).toEqual(['done', 'done']);
  });

  it('leaves out tasks the user stopped', () => {
    expect(deskTaskState('stopped')).toBeNull();
  });
});

describe('how long a task stays listed', () => {
  it('keeps a finished task for a day, then drops it', () => {
    const fresh = entry({ state: 'done', updatedAt: NOW - DONE_KEEP_MS + 1000 });
    const old = entry({ state: 'done', updatedAt: NOW - DONE_KEEP_MS - 1000 });
    expect([isListed(fresh, {}, NOW), isListed(old, {}, NOW)]).toEqual([true, false]);
  });

  it('keeps a task that waits for the user much longer than a finished one', () => {
    const waiting = entry({ state: 'waiting_user', updatedAt: NOW - DONE_KEEP_MS - 1000 });
    const forgotten = entry({ state: 'waiting_user', updatedAt: NOW - WAITING_KEEP_MS - 1000 });
    expect([isListed(waiting, {}, NOW), isListed(forgotten, {}, NOW)]).toEqual([true, false]);
  });

  it('hides a finished task the user has seen, and shows it again when the task changes afterwards', () => {
    const seen = entry({ state: 'done', updatedAt: NOW - 5000 });
    expect(isListed(seen, { c1: NOW - 1000 }, NOW)).toBe(false);
    expect(isListed({ ...seen, updatedAt: NOW - 500 }, { c1: NOW - 1000 }, NOW)).toBe(true);
  });

  it('never hides a running task because it was dismissed earlier', () => {
    expect(isListed(entry(), { c1: NOW }, NOW)).toBe(true);
  });

  it('drops a leftover that still says running after a week without change', () => {
    expect(isListed(entry({ updatedAt: NOW - RUNNING_KEEP_MS - 1000 }), {}, NOW)).toBe(false);
  });

  it('keeps the conversation that is open in the conversation window, seen or old as it may be', () => {
    const seen = entry({ state: 'done', updatedAt: NOW - 5000 });
    const old = entry({ state: 'done', updatedAt: NOW - DONE_KEEP_MS - 1000 });
    expect([isListed(seen, { c1: NOW - 1000 }, NOW, 'c1'), isListed(old, {}, NOW, 'c1')]).toEqual([true, true]);
  });

  it('lets a seen task go once its conversation window shows another conversation, or none', () => {
    const seen = entry({ state: 'done', updatedAt: NOW - 5000 });
    expect([isListed(seen, { c1: NOW - 1000 }, NOW, 'other'), isListed(seen, { c1: NOW - 1000 }, NOW, null)]).toEqual([
      false,
      false,
    ]);
  });

  it('still leaves out a task the user stopped, open or not', () => {
    expect(isListed(entry({ state: 'stopped' }), {}, NOW, 'c1')).toBe(false);
  });
});

describe('the desk assistant task list', () => {
  it('puts waiting tasks first, then finished, then running, the newest of each on top', () => {
    const entries = [
      entry({ conversationId: 'run', state: 'running' }),
      entry({ conversationId: 'done', state: 'done', updatedAt: NOW - 1000 }),
      entry({ conversationId: 'ask-old', state: 'waiting_user', updatedAt: NOW - 9000 }),
      entry({ conversationId: 'ask-new', state: 'waiting_user', updatedAt: NOW - 2000 }),
    ];
    const tasks = buildDeskTasks(entries, meta({ run: {}, done: {}, 'ask-old': {}, 'ask-new': {} }), {}, NOW);
    expect(tasks.map((task) => task.conversationId)).toEqual(['ask-new', 'ask-old', 'done', 'run']);
  });

  it('counts a running task from when its request started, and the others from when they changed', () => {
    const tasks = buildDeskTasks(
      [
        entry({ conversationId: 'run', startedAt: NOW - 600_000, updatedAt: NOW - 1000 }),
        entry({ conversationId: 'ask', state: 'waiting_user', startedAt: NOW - 600_000, updatedAt: NOW - 2000 }),
      ],
      meta({ run: {}, ask: {} }),
      {},
      NOW
    );
    expect(Object.fromEntries(tasks.map((task) => [task.conversationId, task.since]))).toEqual({
      run: NOW - 600_000,
      ask: NOW - 2000,
    });
  });

  it('shows the end of the answer for waiting and finished tasks, and nothing while running', () => {
    const tasks = buildDeskTasks(
      [entry({ conversationId: 'run' }), entry({ conversationId: 'ask', state: 'waiting_user' })],
      meta({ run: { snippet: 'old answer' }, ask: { snippet: 'Which date?', title: 'Plan', project: 'Shop' } }),
      {},
      NOW
    );
    expect(tasks).toEqual([
      expect.objectContaining({ conversationId: 'ask', title: 'Plan', project: 'Shop', snippet: 'Which date?' }),
      expect.objectContaining({ conversationId: 'run', snippet: '' }),
    ]);
  });

  it('leaves out conversations that are hidden (deleted, team members, a message chat) or not looked up yet', () => {
    const entries = [
      entry({ conversationId: 'gone', state: 'done' }),
      entry({ conversationId: 'unknown', state: 'done' }),
      entry({ conversationId: 'shown', state: 'done' }),
    ];
    const tasks = buildDeskTasks(entries, meta({ gone: { hidden: true }, shown: {} }), {}, NOW);
    expect(tasks.map((task) => task.conversationId)).toEqual(['shown']);
  });

  it('is empty when the ledger is empty', () => {
    expect(buildDeskTasks([], meta({}), {}, NOW)).toEqual([]);
  });

  it('keeps a seen finished conversation in the list while it is open in the conversation window', () => {
    const entries = [
      entry({ conversationId: 'open', state: 'done', updatedAt: NOW - 5000 }),
      entry({ conversationId: 'seen', state: 'done', updatedAt: NOW - 5000 }),
    ];
    const dismissed = { open: NOW - 1000, seen: NOW - 1000 };
    const rows = meta({ open: {}, seen: {} });
    expect(buildDeskTasks(entries, rows, dismissed, NOW, 'open').map((task) => task.conversationId)).toEqual(['open']);
    expect(buildDeskTasks(entries, rows, dismissed, NOW)).toEqual([]);
  });
});

describe('remembered dismissals', () => {
  it('forgets dismissals of conversations that left the ledger or changed since', () => {
    const kept = pruneDismissed({ same: 100, changed: 100, gone: 100 }, [
      entry({ conversationId: 'same', updatedAt: 90 }),
      entry({ conversationId: 'changed', updatedAt: 200 }),
    ]);
    expect(kept).toEqual({ same: 100 });
  });
});

describe('the summary line of an item', () => {
  it('is the last non-empty line of the answer', () => {
    expect(snippetOf('Done with step one.\n\nShould I go on?  \n\n')).toBe('Should I go on?');
  });

  it('is shortened when the line is long', () => {
    const line = snippetOf('x'.repeat(SNIPPET_LENGTH * 2));
    expect([line.length, line.endsWith('…')]).toEqual([SNIPPET_LENGTH, true]);
  });

  it('is empty for an empty answer', () => {
    expect(snippetOf('')).toBe('');
  });
});

describe('the notification for due reminders', () => {
  it('says how many messages wait and lists sender and subject of each', () => {
    const notice = reminderNotice([reminder(), reminder({ id: 'r2', from: 'carol@y.com', subject: 'Invoice' })], t);
    expect(notice).toEqual({
      title: 'desk.notify.remindersTitle:{"count":2}',
      body: 'Bob · Quote\ncarol@y.com · Invoice',
    });
  });

  it('names only the first few and counts the rest, so many reminders stay one notification', () => {
    const due = Array.from({ length: NOTICE_LINES + 3 }, (_, index) => reminder({ id: `r${index}` }));
    const lines = reminderNotice(due, t)?.body.split('\n') ?? [];
    expect([lines.length, lines.at(-1)]).toEqual([NOTICE_LINES + 1, 'desk.notify.more:{"count":3}']);
  });

  it('shows a chat without a subject by its sender alone', () => {
    expect(reminderNotice([reminder({ subject: '', provider: 'whatsapp', from: 'Dana' })], t)?.body).toBe('Dana');
  });

  it('gives no notification when nothing is due', () => {
    expect(reminderNotice([], t)).toBeNull();
  });
});

describe('the unread messages shown on the desk', () => {
  const message = (patch: Partial<InboxMessage> = {}): InboxMessage => ({
    key: 'gmail-me:1',
    accountId: 'gmail-me',
    provider: 'gmail',
    from: 'Bob <bob@x.com>',
    subject: 'Quote',
    preview: '',
    receivedAt: '2026-11-30T08:00:00Z',
    unread: true,
    isAd: false,
    link: null,
    ...patch,
  });
  const keys = (messages: InboxMessage[]): string[] => messages.map((row) => row.key);

  it('are unread, not ads and not routine notices', () => {
    const rows = [
      message({ key: 'main' }),
      message({ key: 'no-category-is-main', category: undefined }),
      message({ key: 'read', unread: false }),
      message({ key: 'ad-flag', isAd: true }),
      message({ key: 'ad-category', category: 'ad' }),
      message({ key: 'routine', category: 'routine' }),
    ];
    expect(keys(recentUnread(rows)).toSorted()).toEqual(['main', 'no-category-is-main']);
  });

  it('come newest first, whatever order the list has', () => {
    const rows = [
      message({ key: 'old', receivedAt: '2026-11-28T08:00:00Z' }),
      message({ key: 'new', receivedAt: '2026-11-30T08:00:00Z' }),
      message({ key: 'middle', receivedAt: '2026-11-29T08:00:00Z' }),
    ];
    expect(keys(recentUnread(rows))).toEqual(['new', 'middle', 'old']);
  });

  it('are at most a handful, the newest ones', () => {
    const rows = Array.from({ length: UNREAD_SHOWN + 5 }, (_, index) =>
      message({ key: 'm' + index, receivedAt: new Date(Date.UTC(2026, 10, 1 + index)).toISOString() })
    );
    const shown = recentUnread(rows);
    expect([shown.length, shown[0].key]).toEqual([UNREAD_SHOWN, 'm' + (UNREAD_SHOWN + 4)]);
  });

  it('leave out messages that are listed elsewhere already (those with a reminder)', () => {
    const rows = [message({ key: 'reminded' }), message({ key: 'plain' })];
    expect(keys(recentUnread(rows, new Set(['reminded'])))).toEqual(['plain']);
  });

  it('put a message whose date cannot be read last instead of failing', () => {
    const rows = [message({ key: 'broken', receivedAt: 'yesterday-ish' }), message({ key: 'dated' })];
    expect(keys(recentUnread(rows))).toEqual(['dated', 'broken']);
  });

  it('are none for an empty list', () => {
    expect(recentUnread([])).toEqual([]);
  });
});
