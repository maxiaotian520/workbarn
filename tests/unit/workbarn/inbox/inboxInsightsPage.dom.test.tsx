import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SWRConfig } from 'swr';
import type {
  InboxBackfillState,
  InboxInsightsState,
  InboxMessage,
  InboxMessageDetail,
  InboxState,
  InboxTopicDetail,
} from '@/common/platformTypes';

const hooks = vi.hoisted(() => ({
  message: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn(), loading: vi.fn(() => () => {}) },
}));

// Arco's global Message renders through the legacy ReactDOM API, which the test renderer does not have.
vi.mock('@arco-design/web-react', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@arco-design/web-react');
  return { ...actual, Message: hooks.message };
});
// A text shows as its key, followed by the values put into it.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('@/common/adapter/ipcBridge', () => ({ shell: { openExternal: { invoke: vi.fn() } } }));
// The assistants and the built-in browser have their own tests.
vi.mock('@renderer/pages/inbox/MailAiChat', () => ({ default: () => <div data-testid='fake-ai' /> }));
vi.mock('@renderer/pages/inbox/InboxAssistant', () => ({ default: () => <div data-testid='fake-assistant' /> }));
vi.mock('@renderer/pages/conversation/Preview/browser/AgentBrowserPanel', () => ({
  default: () => <div data-testid='fake-browser' />,
  useAgentBrowserActivity: () => {},
}));
vi.mock('@renderer/pages/conversation/Preview/browser/native/BrowserPanel', () => ({
  default: () => <div data-testid='fake-native-browser' />,
}));
vi.mock('@renderer/pages/settings/components/SettingsPageHeader', () => ({
  default: ({ title, actions }: { title: React.ReactNode; actions?: React.ReactNode }) => (
    <div>
      {title}
      {actions}
    </div>
  ),
}));

import InboxPage from '@renderer/pages/inbox';
import { dateTime, isoDay, waitedFor } from '@renderer/pages/inbox/insights/helpers';
import { toInsights, useInboxInsights } from '@renderer/pages/inbox/insights/useInboxInsights';

const HOUR = 3_600_000;
const mail = (key: string, subject: string, more: Partial<InboxMessage> = {}): InboxMessage => ({
  key,
  accountId: key.split(':')[0],
  provider: 'gmail',
  from: 'Alice <a@x.com>',
  subject,
  preview: '',
  receivedAt: '2026-10-27T12:00:00Z',
  unread: false,
  isAd: false,
  link: null,
  ...more,
});

/** One mail that matters (in a topic, awaiting a reply), a routine notice, an ad and a chat. */
const inbox = (): InboxState => ({
  accounts: [
    { id: 'gmail-me', provider: 'gmail', email: 'me@gmail.com', checkedAt: new Date().toISOString(), error: null },
    {
      id: 'outlook-me',
      provider: 'outlook',
      email: 'me@outlook.com',
      checkedAt: new Date().toISOString(),
      error: null,
    },
  ],
  messages: [
    mail('gmail-me:deal', 'Contract draft', { category: 'main', topicId: 't1', awaitingReply: true }),
    mail('gmail-me:bill', 'Your invoice', { category: 'routine', from: 'Billing <bills@shop.com>' }),
    mail('outlook-me:promo', 'Big sale', { category: 'ad', isAd: true, provider: 'outlook' }),
    mail('outlook-me:chat', 'Project chat', { provider: 'teams', from: 'Project chat' }),
  ],
  newCount: 0,
  unreadCount: 0,
  seenAt: '2026-10-28T00:00:00Z',
  checking: false,
});

const backfill = (more: Partial<InboxBackfillState> = {}): InboxBackfillState => ({
  running: false,
  paused: false,
  from: null,
  total: 0,
  done: 0,
  error: null,
  ...more,
});

const insights = (more: Partial<InboxInsightsState> = {}): InboxInsightsState => ({
  reminders: [
    {
      id: 'r-old',
      key: 'outlook-me:left',
      provider: 'outlook',
      accountId: 'outlook-me',
      from: 'Carol <c@y.com>',
      subject: 'Venue booking',
      reason: '',
      since: new Date(Date.now() - 49 * HOUR).toISOString(),
      lastRemindedAt: null,
      nextRemindAt: new Date(Date.now() + HOUR).toISOString(),
    },
    {
      id: 'r-deal',
      key: 'gmail-me:deal',
      provider: 'gmail',
      accountId: 'gmail-me',
      from: 'Alice <a@x.com>',
      subject: 'Contract draft',
      reason: 'Asks for your sign-off by Friday',
      topicId: 't1',
      since: new Date(Date.now() - 3 * HOUR - 60_000).toISOString(),
      lastRemindedAt: null,
      nextRemindAt: new Date(Date.now() + HOUR).toISOString(),
    },
  ],
  topics: [
    {
      id: 't1',
      accountId: 'gmail-me',
      title: 'Contract with Acme',
      status: 'Waiting for sign-off',
      mailCount: 4,
      firstAt: '2026-10-01T12:00:00Z',
      lastAt: '2026-10-27T12:00:00Z',
      expiresAt: '2027-10-27T12:00:00Z',
      messageKeys: ['gmail-me:deal'],
    },
    {
      id: 't-gone',
      accountId: 'outlook-me',
      title: 'Office move',
      status: 'Movers booked',
      mailCount: 2,
      firstAt: '2026-09-01T12:00:00Z',
      lastAt: '2026-09-05T12:00:00Z',
      expiresAt: '2027-09-05T12:00:00Z',
      messageKeys: [],
    },
  ],
  backfill: backfill(),
  ...more,
});

/** The record of topic t1; its timeline arrives newest first and carries markup that must stay text. */
const topic = (): InboxTopicDetail => ({
  ...insights().topics[0],
  timeline: [
    {
      at: '2026-10-20T12:00:00Z',
      who: 'Bob',
      what: 'Sent the <b>revised</b> draft, see https://evil.example/x',
      sourceId: 'm2',
    },
    { at: '2026-10-01T12:00:00Z', who: 'Alice', what: 'Asked for a quote', sourceId: 'm1' },
  ],
  openItems: ['Who signs for Acme?', '[click here](https://evil.example)'],
  people: ['Alice <a@x.com>', 'Bob'],
  updatedAt: '2026-10-27T12:30:00Z',
});

const mailDetail: InboxMessageDetail = {
  key: 'gmail-me:deal',
  from: 'Alice <a@x.com>',
  to: ['me@gmail.com'],
  cc: [],
  subject: 'Contract draft',
  receivedAt: '2026-10-27T12:00:00Z',
  body: 'Please sign.',
  truncated: false,
};

/** Renders the page on a main process that keeps the insights it was given and applies the page's requests. */
const open = (start: InboxInsightsState = insights(), list: InboxState = inbox()) => {
  let current = start;
  const request = vi.fn(async (action: string, payload?: Record<string, unknown>): Promise<unknown> => {
    switch (action) {
      case 'inboxInsights':
        return current;
      case 'inboxReminderDismiss':
        current = { ...current, reminders: current.reminders.filter((reminder) => reminder.id !== payload?.id) };
        return current;
      case 'inboxBackfill':
        current = {
          ...current,
          backfill: { ...current.backfill, running: payload?.op !== 'pause', paused: payload?.op === 'pause' },
        };
        return current.backfill;
      case 'inboxTopic':
        if (payload?.id !== 't1') throw new Error('Topic not found');
        return topic();
      case 'inboxRead':
        return { ...mailDetail, key: String(payload?.key) };
      default:
        return list;
    }
  });
  window.workbarnAPI = { request };
  render(
    <MemoryRouter>
      <SWRConfig value={{ provider: () => new Map() }}>
        <InboxPage />
      </SWRConfig>
    </MemoryRouter>
  );
  return request;
};

const subjects = (): string[] => screen.getAllByTestId('inbox-row').map((row) => row.textContent ?? '');
const openFolder = async (name: 'awaiting' | 'topics' | 'routine' | 'ads'): Promise<void> => {
  fireEvent.click(await screen.findByText(`update.inbox.${name}Folder`));
};
const openTopic = async (title: string): Promise<void> => {
  await openFolder('topics');
  fireEvent.click(await screen.findByText(title));
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete window.workbarnAPI;
});

describe('Messages page: folders by class', () => {
  it('keeps routine notices and ads out of the inbox; chats count as mail that matters', async () => {
    open();
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    expect(subjects()[0]).toContain('Contract draft');
    expect(subjects()[1]).toContain('Project chat');
    expect(screen.queryByText('Your invoice')).toBeNull();
    expect(screen.queryByText('Big sale')).toBeNull();
  });

  it('shows only routine notices in the routine folder, with their number on the tab', async () => {
    open();
    await openFolder('routine');
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(1));
    expect(subjects()[0]).toContain('Your invoice');
    expect(screen.getByTestId('inbox-folder-routine').textContent).toContain('1');
    expect(screen.getByTestId('inbox-routine-note')).toBeTruthy();
  });

  it('still shows a mail the user marked as an ad under ads, whatever class it had', async () => {
    const list = inbox();
    list.messages[1] = { ...list.messages[1], isAd: true };
    open(insights(), list);
    await openFolder('ads');
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    await openFolder('routine');
    await waitFor(() => expect(screen.queryAllByTestId('inbox-row')).toHaveLength(0));
  });

  it('tags the row that awaits a reply, and no other row', async () => {
    open();
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    const [deal, chat] = screen.getAllByTestId('inbox-row');
    expect(within(deal).getByTestId('inbox-awaiting').textContent).toBe('update.inbox.awaitingTag');
    expect(within(chat).queryByTestId('inbox-awaiting')).toBeNull();
  });
});

describe('Messages page: awaiting reply', () => {
  it('lists the reminders in the given order with sender, subject, wait and reason, and counts them on the tab', async () => {
    open();
    await openFolder('awaiting');
    const rows = await screen.findAllByTestId('inbox-reminder');
    expect(rows).toHaveLength(2);
    expect(screen.getByTestId('inbox-folder-awaiting').textContent).toContain('2');
    expect(rows[0].textContent).toContain('Carol');
    expect(rows[0].textContent).toContain('Venue booking');
    expect(within(rows[0]).getByTestId('inbox-mark-outlook')).toBeTruthy();
    expect(within(rows[0]).getByTestId('inbox-reminder-waited').textContent).toBe('update.inbox.waitedDays:{"n":2}');
    // No reason given: nothing is shown for it.
    expect(within(rows[0]).queryByTestId('inbox-reminder-reason')).toBeNull();
    expect(within(rows[1]).getByTestId('inbox-reminder-waited').textContent).toBe('update.inbox.waitedHours:{"n":3}');
    expect(within(rows[1]).getByTestId('inbox-reminder-reason').textContent).toBe('Asks for your sign-off by Friday');
    // Reminders are not message rows.
    expect(screen.queryAllByTestId('inbox-row')).toHaveLength(0);
  });

  it('closes a reminder with "No reply needed" and shows the new list at once', async () => {
    const request = open();
    await openFolder('awaiting');
    const rows = await screen.findAllByTestId('inbox-reminder');
    fireEvent.click(within(rows[1]).getByTestId('inbox-reminder-dismiss'));
    await waitFor(() => expect(screen.getAllByTestId('inbox-reminder')).toHaveLength(1));
    expect(request).toHaveBeenCalledWith('inboxReminderDismiss', { id: 'r-deal' });
    expect(screen.getByTestId('inbox-reminder').textContent).toContain('Venue booking');
    expect(screen.getByTestId('inbox-folder-awaiting').textContent).toContain('1');
    // Dismissing does not open the message.
    expect(screen.queryByTestId('inbox-reader')).toBeNull();
  });

  it('keeps the reminder and reports the reason when closing it fails', async () => {
    const request = open();
    await openFolder('awaiting');
    const rows = await screen.findAllByTestId('inbox-reminder');
    const answer = request.getMockImplementation();
    request.mockImplementation(async (action: string, payload?: Record<string, unknown>) => {
      if (action === 'inboxReminderDismiss') throw new Error('offline');
      return answer?.(action, payload);
    });
    fireEvent.click(within(rows[0]).getByTestId('inbox-reminder-dismiss'));
    await waitFor(() =>
      expect(hooks.message.error).toHaveBeenCalledWith('update.inbox.actionFailed:{"reason":"offline"}')
    );
    expect(screen.getAllByTestId('inbox-reminder')).toHaveLength(2);
  });

  it('opens the message of a reminder, and only says so when that message has left the list', async () => {
    const request = open();
    await openFolder('awaiting');
    const rows = await screen.findAllByTestId('inbox-reminder');
    fireEvent.click(rows[0]);
    expect(hooks.message.warning).toHaveBeenCalledWith('update.inbox.awaitingGone');
    expect(screen.queryByTestId('inbox-reader')).toBeNull();
    fireEvent.click(rows[1]);
    await screen.findByTestId('inbox-reader');
    expect(request).toHaveBeenCalledWith('inboxRead', { key: 'gmail-me:deal' });
  });

  it('says that nobody is waiting when there are no reminders', async () => {
    open(insights({ reminders: [] }));
    await openFolder('awaiting');
    expect(await screen.findByTestId('inbox-reminders-empty')).toBeTruthy();
    expect(screen.getByTestId('inbox-folder-awaiting').textContent).toBe('update.inbox.awaitingFolder');
  });

  it('applies the mailbox filter to reminders and topics', async () => {
    open();
    await openFolder('awaiting');
    await screen.findAllByTestId('inbox-reminder');
    fireEvent.click(screen.getByTestId('inbox-filter-gmail-me'));
    await waitFor(() => expect(screen.getAllByTestId('inbox-reminder')).toHaveLength(1));
    expect(screen.getByTestId('inbox-reminder').textContent).toContain('Contract draft');
    await openFolder('topics');
    await waitFor(() => expect(screen.getAllByTestId('inbox-topic')).toHaveLength(1));
    expect(screen.getByTestId('inbox-topic').textContent).toContain('Contract with Acme');
  });

  it('shows the folders without reminders or topics when the main process answers with something else', async () => {
    // E.g. the message list's state instead of reminders and topics.
    open(inbox() as unknown as InboxInsightsState);
    await openFolder('awaiting');
    expect(await screen.findByTestId('inbox-reminders-empty')).toBeTruthy();
  });
});

describe('Messages page: topics', () => {
  it('lists topics with title, status, number of mails and latest date', async () => {
    open();
    await openFolder('topics');
    const rows = await screen.findAllByTestId('inbox-topic');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Contract with Acme');
    expect(rows[0].textContent).toContain('Waiting for sign-off');
    expect(rows[0].textContent).toContain('update.inbox.topicMailCount:{"n":4}');
    expect(rows[0].textContent).toContain('update.inbox.topicLast:{"date":"2026-10-27"}');
  });

  it('says that there are no topics yet', async () => {
    open(insights({ topics: [] }));
    await openFolder('topics');
    expect(await screen.findByTestId('inbox-topics-empty')).toBeTruthy();
  });

  it('opens a topic record: period, people, timeline oldest first, open items and the day it is kept until', async () => {
    const request = open();
    await openTopic('Contract with Acme');
    const events = await screen.findAllByTestId('inbox-topic-event');
    expect(request).toHaveBeenCalledWith('inboxTopic', { id: 't1' });
    expect(screen.getByTestId('inbox-topic-title').textContent).toBe('Contract with Acme');
    expect(screen.getByTestId('inbox-topic-period').textContent).toBe(
      'update.inbox.topicPeriod:{"from":"2026-10-01","to":"2026-10-27"}'
    );
    expect(screen.getByTestId('inbox-topic-people').textContent).toBe('Alice <a@x.com>, Bob');
    expect(events.map((event) => event.textContent)).toEqual([
      `${dateTime('2026-10-01T12:00:00Z')}AliceAsked for a quote`,
      `${dateTime('2026-10-20T12:00:00Z')}BobSent the <b>revised</b> draft, see https://evil.example/x`,
    ]);
    expect(screen.getAllByTestId('inbox-topic-open-item').map((item) => item.textContent)).toEqual([
      'Who signs for Acme?',
      '[click here](https://evil.example)',
    ]);
    expect(screen.getByTestId('inbox-topic-expires').textContent).toBe(
      'update.inbox.topicExpires:{"date":"2027-10-27"}'
    );
  });

  it('shows what the mails say as plain text: no markup, no links', async () => {
    open();
    await openTopic('Contract with Acme');
    await screen.findAllByTestId('inbox-topic-event');
    const record = screen.getByTestId('inbox-topic-detail');
    expect(record.textContent).toContain('<b>revised</b>');
    expect(record.querySelector('b')).toBeNull();
    expect(record.querySelector('a')).toBeNull();
  });

  it('shows the list entry while the record loads', async () => {
    const request = open();
    const answer = request.getMockImplementation();
    request.mockImplementation(async (action: string, payload?: Record<string, unknown>) =>
      action === 'inboxTopic' ? new Promise(() => {}) : answer?.(action, payload)
    );
    await openTopic('Contract with Acme');
    expect(await screen.findByTestId('inbox-topic-loading')).toBeTruthy();
    expect(screen.getByTestId('inbox-topic-title').textContent).toBe('Contract with Acme');
    expect(screen.queryByTestId('inbox-topic-expires')).toBeNull();
  });

  it('says so when the topic no longer exists, and goes back to the topic list', async () => {
    open();
    await openTopic('Office move');
    const failed = await screen.findByTestId('inbox-topic-error');
    expect(failed.textContent).toContain('update.inbox.topicFailed:{"reason":"Topic not found"}');
    expect(screen.queryByTestId('inbox-topic-event')).toBeNull();
    fireEvent.click(screen.getByTestId('inbox-topic-back'));
    await waitFor(() => expect(screen.getAllByTestId('inbox-topic')).toHaveLength(2));
  });

  it('opens a mail of the topic that is still in the list, and comes back to the record', async () => {
    const request = open();
    await openTopic('Contract with Acme');
    const link = await screen.findByTestId('inbox-topic-mail');
    expect(link.textContent).toContain('Contract draft');
    fireEvent.click(link);
    await screen.findByTestId('inbox-reader');
    expect(request).toHaveBeenCalledWith('inboxRead', { key: 'gmail-me:deal' });
    fireEvent.click(screen.getByTestId('inbox-back'));
    expect(await screen.findByTestId('inbox-topic-detail')).toBeTruthy();
  });

  it('offers the topic record from a mail filed under a topic, and returns to that mail', async () => {
    open();
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId('inbox-row')[0]);
    fireEvent.click(await screen.findByTestId('inbox-view-topic'));
    await screen.findAllByTestId('inbox-topic-event');
    expect(screen.queryByTestId('inbox-reader')).toBeNull();
    fireEvent.click(screen.getByTestId('inbox-topic-back-mail'));
    await screen.findByTestId('inbox-reader');
    expect(screen.queryByTestId('inbox-topic-detail')).toBeNull();
  });

  it('offers no topic record from a message that is in no topic', async () => {
    open();
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId('inbox-row')[1]);
    await screen.findByTestId('inbox-reader');
    expect(screen.queryByTestId('inbox-view-topic')).toBeNull();
  });
});

describe('Messages page: first scan', () => {
  it('shows the progress of a running scan and pauses it', async () => {
    const request = open(insights({ backfill: backfill({ running: true, total: 40, done: 12 }) }));
    await openFolder('topics');
    const text = await screen.findByTestId('inbox-backfill-text');
    expect(text.textContent).toBe('update.inbox.backfillProgress:{"done":12,"total":40}');
    expect(screen.getByTestId('inbox-backfill-bar')).toBeTruthy();
    fireEvent.click(screen.getByTestId('inbox-backfill-pause'));
    await screen.findByTestId('inbox-backfill-resume');
    expect(request).toHaveBeenCalledWith('inboxBackfill', { op: 'pause' });
    expect(screen.getByTestId('inbox-backfill-text').textContent).toBe(
      'update.inbox.backfillPaused:{"done":12,"total":40}'
    );
  });

  it('shows a paused scan and resumes it', async () => {
    const request = open(insights({ backfill: backfill({ paused: true, total: 40, done: 12 }) }));
    await openFolder('topics');
    fireEvent.click(await screen.findByTestId('inbox-backfill-resume'));
    await screen.findByTestId('inbox-backfill-pause');
    expect(request).toHaveBeenCalledWith('inboxBackfill', { op: 'resume' });
  });

  it('shows nothing when no scan is running and nothing was counted', async () => {
    open(insights({ backfill: backfill({ error: 'left over' }) }));
    await openFolder('topics');
    await screen.findAllByTestId('inbox-topic');
    expect(screen.queryByTestId('inbox-backfill')).toBeNull();
  });

  it('shows nothing once the scan has finished without an error', async () => {
    open(insights({ backfill: backfill({ total: 40, done: 40 }) }));
    await openFolder('topics');
    await screen.findAllByTestId('inbox-topic');
    expect(screen.queryByTestId('inbox-backfill')).toBeNull();
  });

  it('shows the error of a scan', async () => {
    open(insights({ backfill: backfill({ running: true, total: 40, done: 12, error: 'Mailbox refused' }) }));
    await openFolder('topics');
    const failed = await screen.findByTestId('inbox-backfill-error');
    expect(failed.textContent).toBe('update.inbox.backfillError:{"reason":"Mailbox refused"}');
  });

  it('reports a pause that did not work and leaves the scan as it was', async () => {
    const request = open(insights({ backfill: backfill({ running: true, total: 40, done: 12 }) }));
    await openFolder('topics');
    const pause = await screen.findByTestId('inbox-backfill-pause');
    const answer = request.getMockImplementation();
    request.mockImplementation(async (action: string, payload?: Record<string, unknown>) => {
      if (action === 'inboxBackfill') throw new Error('busy');
      return answer?.(action, payload);
    });
    fireEvent.click(pause);
    await waitFor(() =>
      expect(hooks.message.error).toHaveBeenCalledWith('update.inbox.actionFailed:{"reason":"busy"}')
    );
    expect(screen.getByTestId('inbox-backfill-pause')).toBeTruthy();
  });
});

describe('reminders and topics: refresh', () => {
  it('reads again every 30 seconds while the window is visible, and not while it is hidden', async () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    try {
      const request = vi.fn(async (): Promise<unknown> => insights());
      window.workbarnAPI = { request };
      renderHook(() => useInboxInsights(), {
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>
        ),
      });
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(request).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(request).toHaveBeenCalledTimes(2);
      visibility.mockReturnValue('hidden');
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('reminder and topic helpers', () => {
  const now = Date.parse('2026-10-28T12:00:00Z');
  const ago = (ms: number): string => new Date(now - ms).toISOString();

  it('gives the wait in the largest whole unit', () => {
    expect(waitedFor(ago(59_000), now)).toEqual({ unit: 'now', n: 0 });
    expect(waitedFor(ago(59 * 60_000), now)).toEqual({ unit: 'minutes', n: 59 });
    expect(waitedFor(ago(HOUR), now)).toEqual({ unit: 'hours', n: 1 });
    expect(waitedFor(ago(23 * HOUR + 59 * 60_000), now)).toEqual({ unit: 'hours', n: 23 });
    expect(waitedFor(ago(24 * HOUR), now)).toEqual({ unit: 'days', n: 1 });
  });

  it('treats a time in the future or an unreadable date as just arrived', () => {
    expect(waitedFor(ago(-HOUR), now)).toEqual({ unit: 'now', n: 0 });
    expect(waitedFor('not a date', now)).toEqual({ unit: 'now', n: 0 });
  });

  it('writes a day as YYYY-MM-DD and leaves text that is not a date alone', () => {
    expect(isoDay('2027-01-05T12:00:00Z')).toBe('2027-01-05');
    expect(isoDay('soon')).toBe('soon');
    expect(dateTime('soon')).toBe('soon');
  });

  it('reads a partial answer as empty lists and no scan', () => {
    expect(toInsights(undefined)).toEqual({ reminders: [], topics: [], backfill: backfill() });
    expect(toInsights({ topics: 'x', backfill: backfill({ total: 3 }) }).backfill.total).toBe(3);
  });
});
