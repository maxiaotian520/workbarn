import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  const i18n = { language: 'en-US' };
  return { useTranslation: () => ({ t, i18n }) };
});
vi.mock('@renderer/utils/platform', () => ({ openExternalUrl: vi.fn() }));

import SiderIntelligenceEntry from '@renderer/components/layout/Sider/SiderNav/SiderIntelligenceEntry';
import { tabKeyForPath } from '@renderer/components/layout/Navigation/tabModel';
import IntelligencePage from '@renderer/pages/intelligence';
import { installBackend, row } from './intelligenceFixtures';

const LAST_SEEN = 'workbarn.intelligence.lastSeen';
const SEEN_AT = '2026-12-29T00:00:00.000Z';

const withCache = (children: React.ReactNode) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);
const entry = (props: { active?: boolean; collapsed?: boolean; onClick?: () => void } = {}) => (
  <SiderIntelligenceEntry
    isMobile={false}
    isActive={props.active ?? false}
    collapsed={props.collapsed ?? false}
    siderTooltipProps={{}}
    onClick={props.onClick ?? (() => {})}
  />
);
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 30))));

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.workbarnAPI;
});

describe('sidebar Intelligence entry', () => {
  it('opens the page, which has its own tab', () => {
    const onClick = vi.fn();
    render(withCache(entry({ onClick })));
    fireEvent.click(screen.getByTestId('desktop-intelligence-entry'));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(tabKeyForPath('/intelligence')).toBe('/intelligence');
  });

  it('shows no number before the first visit', async () => {
    const { calls } = installBackend();
    render(withCache(entry()));
    await settle();
    expect(screen.queryByTestId('desktop-intelligence-badge')).toBeNull();
    expect(calls('feed')).toEqual([]);
  });

  it('counts the important events since the last visit', async () => {
    localStorage.setItem(LAST_SEEN, SEEN_AT);
    const { calls } = installBackend({ feed: () => ({ events: [row('a')], total: 6 }) });
    render(withCache(entry()));
    await waitFor(() => expect(screen.getByTestId('desktop-intelligence-badge').textContent).toBe('6'));
    expect(calls('feed')[0]).toMatchObject({ minImportance: 4, from: SEEN_AT });
  });

  it('shows only a dot when the sidebar is collapsed', async () => {
    localStorage.setItem(LAST_SEEN, SEEN_AT);
    installBackend({ feed: () => ({ events: [row('a')], total: 6 }) });
    render(withCache(entry({ collapsed: true })));
    await waitFor(() => expect(document.querySelector('.arco-badge-dot')).not.toBeNull());
    expect(screen.queryByText('6')).toBeNull();
  });

  it('stays quiet when the question fails', async () => {
    localStorage.setItem(LAST_SEEN, SEEN_AT);
    const { request } = installBackend({
      feed: () => {
        throw new Error('not ready');
      },
    });
    render(withCache(entry()));
    await waitFor(() => expect(request).toHaveBeenCalled());
    await settle();
    expect(screen.queryByTestId('desktop-intelligence-badge')).toBeNull();
    expect(screen.getByTestId('desktop-intelligence-entry')).toBeInTheDocument();
  });

  it('asks every minute, but not while the window is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.setItem(LAST_SEEN, SEEN_AT);
    const { calls } = installBackend();
    render(withCache(entry()));
    await waitFor(() => expect(calls('feed').length).toBe(1));
    await act(async () => void (await vi.advanceTimersByTimeAsync(61_000)));
    expect(calls('feed').length).toBe(2);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => void (await vi.advanceTimersByTimeAsync(180_000)));
    expect(calls('feed').length).toBe(2);
  });

  it('loses its number once the page has shown the events', async () => {
    localStorage.setItem(LAST_SEEN, SEEN_AT);
    // Only what changed after the last visit counts.
    installBackend({
      feed: ({ from }) => (from && from > SEEN_AT ? { events: [], total: 0 } : { events: [row('a')], total: 1 }),
    });
    const provider = new Map();
    const view = (page: boolean) => (
      <SWRConfig value={{ provider: () => provider, dedupingInterval: 0 }}>
        {entry()}
        {page && <IntelligencePage />}
      </SWRConfig>
    );
    const { rerender } = render(view(false));
    await screen.findByTestId('desktop-intelligence-badge');
    rerender(view(true));
    await screen.findByTestId('intel-event-a');
    await waitFor(() => expect(screen.queryByTestId('desktop-intelligence-badge')).toBeNull());
    expect((localStorage.getItem(LAST_SEEN) ?? '') > SEEN_AT).toBe(true);
  });
});
