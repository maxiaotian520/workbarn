import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';

const hooks = vi.hoisted(() => ({
  openExternal: vi.fn(async (_url: string) => undefined),
  message: { success: vi.fn(), error: vi.fn() },
}));

// Arco's global Message renders through the legacy ReactDOM API, which the test renderer does not have.
vi.mock('@arco-design/web-react', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@arco-design/web-react');
  return { ...actual, Message: hooks.message };
});
vi.mock('react-i18next', () => {
  const t = (key: string, options?: Record<string, unknown>) =>
    options ? `${key}(${Object.values(options).join(',')})` : key;
  const i18n = { language: 'en-US' };
  return { useTranslation: () => ({ t, i18n }) };
});
vi.mock('@renderer/utils/platform', () => ({ openExternalUrl: hooks.openExternal }));

import IntelligencePage from '@renderer/pages/intelligence';
import { mailReason } from '@renderer/pages/intelligence/mailReason';
import type { TFunction } from 'i18next';
import { rangeStart } from '@renderer/pages/intelligence/useIntelligence';
import { safeHttpUrl } from '@renderer/pages/intelligence/components/safeUrl';
import { detail, installBackend, report, row, status, version } from './intelligenceFixtures';

const renderPage = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0, shouldRetryOnError: false }}>
      <IntelligencePage />
    </SWRConfig>
  );
const openTab = (key: string) => fireEvent.click(screen.getByTestId(`settings-tab-${key}`));
const openEvent = async (id: string) => {
  fireEvent.click(await screen.findByTestId(`intel-event-${id}`));
  return screen.findByTestId('intel-detail');
};

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete window.workbarnAPI;
});

describe('Intelligence page: live list', () => {
  it('says that it needs the desktop version when the desktop API is missing', () => {
    renderPage();
    expect(screen.getByTestId('intel-desktop-only')).toBeInTheDocument();
  });

  it('asks for the board without any filter, and for everything that matches with one', async () => {
    const { calls } = installBackend();
    renderPage();
    await screen.findByTestId('intel-event-a');
    expect([calls('board').length, calls('feed').length]).toEqual([1, 0]);
    fireEvent.click(screen.getByText('intelligence.filter.direct'));
    await waitFor(() =>
      expect(calls('feed')[0]).toEqual({ op: 'feed', category: 'all', direct: true, offset: 0, limit: 50 })
    );
  });

  it('keeps older events folded up by category until a folder is opened', async () => {
    const old = Array.from({ length: 60 }, (_, index) => row(`old${index}`));
    const { calls } = installBackend({
      folders: [{ category: 'dental', total: 60, important: 2, newestAt: '2026-12-20T12:00:00.000Z' }],
      folder: ({ offset = 0, limit = 50 }) => ({ events: old.slice(offset, offset + limit), total: old.length }),
    });
    renderPage();
    const folder = await screen.findByTestId('intel-folder-dental');
    expect(folder).toHaveAttribute('aria-expanded', 'false');
    expect(folder.textContent).toContain('intelligence.live.folderImportant(2)');
    expect(screen.getByTestId('intel-keep').textContent).toContain('30,180');
    expect(calls('folder')).toEqual([]);

    fireEvent.click(folder);
    fireEvent.click(await screen.findByTestId('intel-event-old0'));
    expect(await screen.findByTestId('intel-detail')).toBeInTheDocument();
    expect(calls('folder')[0]).toEqual({ op: 'folder', category: 'dental', offset: 0, limit: 50 });
    fireEvent.click(screen.getByTestId('intel-folder-more-dental'));
    expect(await screen.findByTestId('intel-event-old59')).toBeInTheDocument();
    expect(screen.queryByTestId('intel-folder-more-dental')).toBeNull();

    fireEvent.click(folder);
    expect(screen.queryByTestId('intel-event-old0')).toBeNull();
  });

  it('shows no folders while they are empty or a filter is on', async () => {
    const { backend } = installBackend();
    renderPage();
    await screen.findByTestId('intel-event-a');
    expect(screen.queryByTestId('intel-folders')).toBeNull();
    backend.folders = [{ category: 'ai', total: 1, important: 0, newestAt: '2026-12-20T12:00:00.000Z' }];
    fireEvent.click(screen.getByText('intelligence.filter.direct'));
    fireEvent.click(await screen.findByText('intelligence.filter.clear'));
    expect(await screen.findByTestId('intel-folders')).toBeInTheDocument();
    fireEvent.click(screen.getByText('intelligence.filter.direct'));
    await waitFor(() => expect(screen.queryByTestId('intel-folders')).toBeNull());
  });

  it('sends the chosen filters', async () => {
    const { calls } = installBackend();
    renderPage();
    await screen.findByTestId('intel-event-a');
    fireEvent.click(within(screen.getByTestId('intel-importance')).getByText('intelligence.filter.importanceHigh'));
    fireEvent.click(screen.getByText('intelligence.filter.direct'));
    fireEvent.click(within(screen.getByTestId('intel-range')).getByText('intelligence.filter.range.today'));
    await waitFor(() =>
      expect(calls('feed').at(-1)).toMatchObject({ minImportance: 4, direct: true, from: rangeStart('today') })
    );
  });

  it('sends the chosen category', async () => {
    const { calls } = installBackend();
    renderPage();
    await screen.findByTestId('intel-event-a');
    fireEvent.click(screen.getByTestId('intel-category'));
    fireEvent.click(await screen.findByRole('option', { name: 'intelligence.category.dental' }));
    await waitFor(() => expect(calls('feed').at(-1)).toMatchObject({ category: 'dental' }));
  });

  it('searches once after typing stops', async () => {
    const { calls } = installBackend();
    renderPage();
    await screen.findByTestId('intel-event-a');
    const box = screen.getByPlaceholderText('intelligence.filter.search');
    fireEvent.change(box, { target: { value: 'ch' } });
    fireEvent.change(box, { target: { value: 'chips ' } });
    await waitFor(() => expect(calls('feed').at(-1)).toMatchObject({ text: 'chips' }));
    expect(calls('feed').filter((call) => call.text === 'ch')).toEqual([]);
  });

  it('shows the marks of a late, mailed event', async () => {
    installBackend({
      feed: () => ({ events: [row('a', { delayedMinutes: 35, mailedAt: '2026-12-29T12:01:00.000Z' })], total: 1 }),
    });
    renderPage();
    const item = await screen.findByTestId('intel-event-a');
    expect(within(item).getByTestId('intel-delayed').textContent).toContain('35 minutes');
    expect(within(item).getByTestId('intel-mailed')).toBeInTheDocument();
  });

  it('adds the next page and keeps the first', async () => {
    const all = Array.from({ length: 60 }, (_, index) => row(`e${index}`));
    installBackend({
      feed: ({ offset = 0, limit = 50 }) => ({ events: all.slice(offset, offset + limit), total: all.length }),
    });
    renderPage();
    fireEvent.click(await screen.findByText('intelligence.filter.direct'));
    fireEvent.click(await screen.findByTestId('intel-load-more'));
    expect(await screen.findByTestId('intel-event-e59')).toBeInTheDocument();
    expect(screen.getByTestId('intel-event-e0')).toBeInTheDocument();
    expect(screen.queryByTestId('intel-load-more')).toBeNull();
  });

  it('explains the empty list on first use, and an empty search differently', async () => {
    installBackend({ feed: () => ({ events: [], total: 0 }) });
    renderPage();
    expect(await screen.findByTestId('intel-first-run')).toBeInTheDocument();
    fireEvent.click(screen.getByText('intelligence.filter.direct'));
    expect(await screen.findByTestId('intel-no-match')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('intel-clear-filters'));
    expect(await screen.findByTestId('intel-first-run')).toBeInTheDocument();
  });

  it('shows a failure and reads again on request', async () => {
    let broken = true;
    installBackend({
      feed: () => {
        if (broken) throw new Error('store is locked');
        return { events: [row('a')], total: 1 };
      },
    });
    renderPage();
    expect((await screen.findByTestId('intel-error')).textContent).toContain('store is locked');
    broken = false;
    fireEvent.click(screen.getByTestId('intel-retry'));
    expect(await screen.findByTestId('intel-event-a')).toBeInTheDocument();
  });

  it('does not show the rows of the previous filter as the answer of a failed one', async () => {
    installBackend({
      feed: ({ direct }) => {
        if (direct) throw new Error('no answer');
        return { events: [row('a')], total: 1 };
      },
    });
    renderPage();
    await screen.findByTestId('intel-event-a');
    fireEvent.click(screen.getByText('intelligence.filter.direct'));
    expect(await screen.findByTestId('intel-error')).toBeInTheDocument();
    expect(screen.queryByTestId('intel-event-a')).toBeNull();
  });

  it('keeps the chosen event and the scroll position when the list refreshes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { backend, calls } = installBackend();
    renderPage();
    await openEvent('b');
    const pane = screen.getByTestId('intel-list-pane');
    pane.scrollTop = 120;
    backend.feed = () => ({ events: [row('new'), row('a'), row('b')], total: 3 });
    const before = calls('board').length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
    });
    expect(await screen.findByTestId('intel-event-new')).toBeInTheDocument();
    expect(calls('board').length).toBe(before + 1);
    expect(screen.getByTestId('intel-event-b')).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('intel-detail')).toBeInTheDocument();
    expect(screen.getByTestId('intel-list-pane')).toBe(pane);
    expect(pane.scrollTop).toBe(120);
  });
});

describe('Intelligence page: one event', () => {
  it('is a brief: what happened, the view, the impact and the originals, nothing else', async () => {
    const first = 'The first sentence of an old, long analysis.';
    installBackend({
      event: (id) =>
        detail(id, { versions: [version(1, { analysis: `${first} ${'More of it. '.repeat(20)}`, impact: 'Costs' })] }),
    });
    renderPage();
    const view = await openEvent('a');
    expect(view.textContent).toContain('Summary of version 1');
    expect(screen.getByTestId('intel-analysis').textContent).toContain(first);
    expect(screen.getByTestId('intel-analysis').textContent!.length).toBeLessThan(150);
    expect(screen.getByTestId('intel-impact').textContent).toContain('Costs');
    expect(view.textContent).not.toContain('Fact of version 1');
    expect(view.textContent).not.toContain('Projection of version 1');
    expect(screen.queryByTestId('intel-versions')).toBeNull();
  });

  it('keeps the deeper analysis folded up until it is opened, and remembers that', async () => {
    installBackend();
    renderPage();
    await openEvent('a');
    const toggle = screen.getByTestId('intel-outlook-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('intel-outlook')).toBeNull();
    fireEvent.click(toggle);
    for (const part of ['Industry 2', 'Market 2', 'Future 2'])
      expect(screen.getByTestId('intel-outlook').textContent).toContain(part);
    await openEvent('b');
    expect(await screen.findByTestId('intel-outlook')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('intel-outlook-toggle'));
    expect(screen.queryByTestId('intel-outlook')).toBeNull();
  });

  it('says that the deeper analysis is still to come only while it can', async () => {
    const without = (visibleAt: string) => (id: string) =>
      detail(id, { versions: [version(1, { outlook: null, visibleAt })] });
    const { backend } = installBackend({ event: without(new Date().toISOString()) });
    renderPage();
    await openEvent('a');
    expect(screen.getByText('intelligence.detail.outlook.waiting')).toBeInTheDocument();
    backend.event = without('2026-01-01T00:00:00.000Z');
    await openEvent('b');
    await waitFor(() => expect(screen.queryByText('intelligence.detail.outlook.waiting')).toBeNull());
    expect(screen.queryByTestId('intel-outlook-toggle')).toBeNull();
  });

  it('does not say the same twice when the change is the summary', async () => {
    installBackend({
      event: (id) => detail(id, { versions: [version(1), version(2, { summary: 'Same', whatChanged: 'Same' })] }),
    });
    renderPage();
    await openEvent('a');
    expect(screen.queryByTestId('intel-changed')).toBeNull();
  });

  it('shows no title for an empty part', async () => {
    installBackend({
      event: (id) => detail(id, { versions: [version(1, { analysis: '', impact: 'Costs' })] }),
    });
    renderPage();
    await openEvent('a');
    expect(screen.queryByTestId('intel-analysis')).toBeNull();
    expect(screen.getByText('intelligence.detail.impact')).toBeInTheDocument();
    expect(screen.queryByText('intelligence.detail.relevance')).toBeNull();
  });

  it('opens an earlier version in full and returns to the newest', async () => {
    installBackend();
    renderPage();
    const view = await openEvent('a');
    expect(view).toHaveAttribute('data-version', '2');
    fireEvent.click(screen.getByTestId('intel-version-1'));
    expect(screen.getByTestId('intel-old-version')).toBeInTheDocument();
    expect(screen.getByTestId('intel-analysis').textContent).toContain('Analysis of version 1');
    // A source that came with version 2 was not known then.
    expect(screen.queryByTestId('intel-source-72')).toBeNull();
    fireEvent.click(screen.getByTestId('intel-latest'));
    expect(screen.getByTestId('intel-analysis').textContent).toContain('Analysis of version 2');
    expect(screen.queryByTestId('intel-old-version')).toBeNull();
  });

  it('opens web addresses outside and never a dangerous one', async () => {
    installBackend();
    renderPage();
    await openEvent('a');
    fireEvent.click(screen.getByTestId('intel-source-link-72'));
    expect(hooks.openExternal).not.toHaveBeenCalled();
    expect(screen.getByTestId('intel-source-72').textContent).toContain('intelligence.link.blocked');
    fireEvent.click(screen.getByTestId('intel-source-link-71'));
    expect(hooks.openExternal).toHaveBeenCalledWith('https://agency.example/a');
  });

  it('shows source text as it is, not as markup', async () => {
    installBackend();
    renderPage();
    await openEvent('a');
    const source = screen.getByTestId('intel-source-71');
    expect(source.querySelector('img, b')).toBeNull();
    expect(source.textContent).toContain('<b>Original</b> title');
  });

  it('says so when the event no longer exists', async () => {
    installBackend({ event: () => null });
    renderPage();
    fireEvent.click(await screen.findByTestId('intel-event-a'));
    expect(await screen.findByText('intelligence.detail.gone')).toBeInTheDocument();
  });

  it.each(['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'file:///c:/x', 'data:text/html,x', 'workbarn://x', 'x', ''])(
    'refuses the address %j',
    (url) => expect(safeHttpUrl(url)).toBeNull()
  );
});

describe('Intelligence page: daily reports', () => {
  it('opens the newest report and leads from an item to its event', async () => {
    installBackend();
    renderPage();
    openTab('reports');
    const view = await screen.findByTestId('intel-report');
    expect(view.textContent).toContain('Headline of the day');
    expect(view.textContent).toContain('Trend text');
    expect(within(view).queryByText('intelligence.reports.changes')).toBeNull();
    expect(screen.queryByTestId('intel-by-program')).toBeNull();
    fireEvent.click(screen.getByTestId('intel-report-event-b'));
    expect((await screen.findByTestId('intel-detail')).textContent).toContain('Title of version 2');
    expect(screen.getByTestId('intel-event-b')).toHaveAttribute('aria-current', 'true');
  });

  it('says when the program wrote it, late, and why its mail failed', async () => {
    installBackend({
      report: report({
        writtenBy: 'program',
        delayedMinutes: 180,
        mail: { key: 'k', kind: 'daily', subject: 's', state: 'failed', createdAt: '', sentAt: null, error: 'quota' },
      }),
    });
    renderPage();
    openTab('reports');
    const view = await screen.findByTestId('intel-report');
    expect(within(view).getByTestId('intel-by-program')).toBeInTheDocument();
    expect(within(view).getByTestId('intel-delayed').textContent).toContain('3 hours');
    expect(view.textContent).toContain('intelligence.mail.reason(quota)');
  });

  it('says when the first report is due', async () => {
    installBackend({ reports: [] });
    renderPage();
    openTab('reports');
    expect((await screen.findByTestId('intel-no-reports')).textContent).toContain('intelligence.reports.next(');
  });
});

describe('Intelligence page: sources and running state', () => {
  const failing = (id: string) => ({
    id,
    name: `Source ${id}`,
    url: `https://${id}.example/`,
    category: 'ai' as const,
    official: false,
    via: 'poll' as const,
    state: 'failing' as const,
    lastOkAt: null,
    lastNewAt: null,
    lastAttemptAt: null,
    fails: 4,
    error: `HTTP 500 at ${id}`,
    articles: 0,
  });

  it('warns at the top when the collector stopped, a mail failed and several sources fail', async () => {
    installBackend({
      status: status({
        collector: 'stopped',
        mails: [
          {
            key: 'm',
            kind: 'flash',
            subject: 'S',
            state: 'failed',
            createdAt: '',
            sentAt: null,
            error: 'token expired',
          },
        ],
        sources: ['a', 'b', 'c'].map(failing),
      }),
    });
    renderPage();
    expect(await screen.findByTestId('intel-notice-stopped')).toBeInTheDocument();
    expect(screen.getByTestId('intel-notice-mail').textContent).toContain('token expired');
    expect(screen.getByTestId('intel-notice-sources')).toBeInTheDocument();
  });

  it('shows no warning while everything works', async () => {
    installBackend();
    renderPage();
    openTab('status');
    await screen.findByTestId('intel-status');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('lists only the failing sources on request, with the reason', async () => {
    installBackend({
      status: status({ sources: [failing('a'), { ...failing('b'), state: 'ok', error: '', fails: 0 }] }),
    });
    renderPage();
    openTab('status');
    const table = await screen.findByTestId('intel-sources-table');
    expect(table.textContent).toContain('Source b');
    fireEvent.click(within(table).getByText('intelligence.sources.failingOnly(1)'));
    expect(table.textContent).not.toContain('Source b');
    expect(table.textContent).toContain('HTTP 500 at a');
  });

  it('shows how long collecting was interrupted', async () => {
    const run = { startedAt: '2026-12-30T10:00:00.000Z', finishedAt: null, fetched: 9, fresh: 3, events: 1, error: '' };
    installBackend({ status: status({ runs: [{ ...run, gapMinutes: 90 }] }) });
    renderPage();
    openTab('status');
    expect((await screen.findByTestId('intel-runs')).textContent).toContain('90 minutes');
  });

  it('asks for a round now and pauses the collector', async () => {
    const { calls } = installBackend();
    renderPage();
    openTab('status');
    fireEvent.click(await screen.findByTestId('intel-refresh'));
    await waitFor(() => expect(hooks.message.success).toHaveBeenCalledWith('intelligence.run.refreshAsked'));
    fireEvent.click(screen.getByTestId('intel-pause'));
    await waitFor(() => expect(calls('pause')).toEqual([{ op: 'pause', paused: true }]));
  });

  it('continues a paused collector and says when that did not work', async () => {
    const { calls } = installBackend({ status: status({ collector: 'paused', paused: true }), answerOk: false });
    renderPage();
    expect(await screen.findByTestId('intel-notice-paused')).toBeInTheDocument();
    openTab('status');
    fireEvent.click(await screen.findByTestId('intel-pause'));
    await waitFor(() => expect(hooks.message.error).toHaveBeenCalledWith('intelligence.run.failed'));
    expect(calls('pause')).toEqual([{ op: 'pause', paused: false }]);
  });

  it('still offers to continue when a paused collector is not running either', async () => {
    const { calls } = installBackend({ status: status({ collector: 'stopped', paused: true }) });
    renderPage();
    openTab('status');
    fireEvent.click(await screen.findByTestId('intel-pause'));
    await waitFor(() => expect(calls('pause')).toEqual([{ op: 'pause', paused: false }]));
  });

  it("puts the collector's own reasons into words and leaves an answer from the mail service alone", () => {
    const t = ((key: string) => key) as unknown as TFunction;
    expect(mailReason(t, 'daily limit')).toBe('intelligence.mail.cause.limit');
    expect(mailReason(t, 'Gmail API 500')).toBe('Gmail API 500');
  });
});
