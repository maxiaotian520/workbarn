import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundStep } from '@/renderer/components/layout/Navigation/BackgroundActivity/activityStore';
import type { ActivityRow } from '@/renderer/components/layout/Navigation/BackgroundActivity/useBackgroundActivity';

const { rowsMock } = vi.hoisted(() => ({ rowsMock: vi.fn((): unknown[] => []) }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { n?: number }) => (options?.n === undefined ? key : `${key}:${options.n}`),
  }),
}));

vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: vi.fn(async (id: string) =>
    id === 'root'
      ? { id, name: 'Continued by another agent', extra: { workbarn_thread_parts: ['part-2'] } }
      : { id, name: `Conversation ${id}` }
  ),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    team: { get: { invoke: vi.fn(async ({ id }: { id: string }) => ({ id, name: `Team ${id}` })) } },
    application: { writeRendererLog: { invoke: vi.fn(() => Promise.resolve()) } },
  },
}));

// The real hook reads the conversation list store; these tests state the busy conversations themselves.
vi.mock('@/renderer/components/layout/Navigation/BackgroundActivity/useBackgroundActivity', async (original) => ({
  ...(await original<object>()),
  useBackgroundActivity: rowsMock,
}));

import BackgroundActivityButton from '@/renderer/components/layout/Navigation/BackgroundActivity/BackgroundActivityButton';
import TabBar from '@/renderer/components/layout/Navigation/TabBar';
import type { AppTab } from '@/renderer/components/layout/Navigation/tabModel';

const row = (conversationId: string, partial: Partial<ActivityRow> = {}): ActivityRow => ({
  conversationId,
  generating: false,
  waitingConfirmation: false,
  backgroundSteps: [],
  since: Date.now() - 125_000,
  ...partial,
});

const COMMAND: BackgroundStep = {
  key: 'cmd',
  kind: 'command',
  title: 'Run all tests',
  text: 'pytest -q tests',
  notice: 'Output is being written to: D:/b1.output',
  startedAt: Date.now() - 300_000,
  detached: true,
};
const SUBAGENT: BackgroundStep = {
  key: 'sub',
  kind: 'subagent',
  title: 'Check prices',
  text: 'Compare the shops',
  latest: 'WebSearch printer price',
  startedAt: Date.now() - 60_000,
  detached: true,
};

function Where(): React.ReactElement {
  return <div data-testid='where'>{useLocation().pathname}</div>;
}

function renderButton(rows: ActivityRow[]): void {
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <MemoryRouter initialEntries={['/guid']}>
        <BackgroundActivityButton rows={rows} />
        <Routes>
          <Route path='*' element={<Where />} />
        </Routes>
      </MemoryRouter>
    </SWRConfig>
  );
}

const tab = (pathname: string): AppTab => ({
  key: pathname,
  location: { pathname, search: '', hash: '', state: null, key: pathname },
  usedAt: 1,
});

function renderTabs(tabs: AppTab[]): void {
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <MemoryRouter initialEntries={['/guid']}>
        <TabBar tabs={tabs} activeKey={tabs[0].key} onSelect={() => undefined} onClose={() => undefined} />
      </MemoryRouter>
    </SWRConfig>
  );
}

/** The activity marks shown in the tab titles, in tab order. */
const marks = (): string[] =>
  [...document.querySelectorAll('[data-testid="app-tabs"] .arco-tabs-header-title [data-activity-level]')].map(
    (node) => (node as HTMLElement).dataset.activityLevel ?? ''
  );

describe('BackgroundActivityButton', () => {
  it('says so when nothing runs in the background', async () => {
    renderButton([]);
    fireEvent.click(screen.getByTestId('background-activity-button'));
    expect(await screen.findByText('conversation.backgroundActivity.empty')).toBeTruthy();
  });

  it('lists each busy conversation with what it is doing and for how long', async () => {
    renderButton([
      row('a', { generating: true, backgroundSteps: [COMMAND, SUBAGENT] }),
      row('b', { waitingConfirmation: true }),
      row('c', { historyLoad: { perMinute: 14, alert: false } }),
    ]);
    // The number on the button is how many conversations are busy.
    expect(screen.getByText('3')).toBeTruthy();
    fireEvent.click(screen.getByTestId('background-activity-button'));

    const first = await screen.findByTestId('background-activity-row-a');
    expect(await screen.findByText('Conversation a')).toBeTruthy();
    expect(first.textContent).toContain('conversation.backgroundActivity.answering');
    expect(first.textContent).toContain('conversation.backgroundActivity.backgroundSteps:2');
    expect(first.textContent).toContain('conversation.backgroundActivity.forMinutes:2');
    expect(screen.getByTestId('background-activity-row-b').textContent).toContain(
      'conversation.backgroundActivity.waitingConfirmation'
    );
    expect(screen.getByTestId('background-activity-row-c').textContent).toContain(
      'conversation.backgroundActivity.loadingHistory:14'
    );
  });

  it('names the conversation that keeps reading its history as a warning', async () => {
    renderButton([row('loop', { historyLoad: { perMinute: 133, alert: true } })]);
    fireEvent.click(screen.getByTestId('background-activity-button'));
    const warned = await screen.findByTestId('background-activity-row-loop');
    expect(warned.textContent).toContain('conversation.backgroundActivity.historyAlert:133');
    expect(warned.querySelector('[data-activity-level="alert"]')).toBeTruthy();
  });

  it('names everything that runs, and a click shows it in full without leaving the page', async () => {
    renderButton([row('a', { backgroundSteps: [COMMAND, SUBAGENT] })]);
    fireEvent.click(screen.getByTestId('background-activity-button'));
    const lines = await screen.findAllByTestId('background-step-header');
    expect(lines.map((line) => line.title)).toEqual([
      'conversation.backgroundActivity.command · Run all tests',
      'conversation.subagent.label · Check prices · WebSearch printer price',
    ]);
    expect(lines[0].textContent).toContain('conversation.backgroundActivity.forMinutes:5');
    expect(screen.queryByTestId('background-step-body')).toBeNull();

    fireEvent.click(lines[0]);
    const body = screen.getByTestId('background-step-body');
    expect(body.textContent).toContain('pytest -q tests');
    expect(body.textContent).toContain('D:/b1.output');
    fireEvent.click(lines[0]);
    expect(screen.queryByTestId('background-step-body')).toBeNull();

    fireEvent.click(lines[1]);
    expect(screen.getByTestId('background-step-body').textContent).toContain('Compare the shops');
    expect(screen.getByTestId('where').textContent).toBe('/guid');
  });

  it('opens the conversation of the row that is clicked', async () => {
    renderButton([row('a', { generating: true })]);
    fireEvent.click(screen.getByTestId('background-activity-button'));
    fireEvent.click(await screen.findByTestId('background-activity-row-a'));
    expect(screen.getByTestId('where').textContent).toBe('/conversation/a');
  });
});

describe('TabBar activity marks', () => {
  beforeEach(() => {
    rowsMock.mockReset();
    rowsMock.mockReturnValue([]);
  });

  it('marks only the tabs whose conversation is busy', async () => {
    rowsMock.mockReturnValue([row('busy', { generating: true }), row('ask', { waitingConfirmation: true })]);
    renderTabs([tab('/conversation/busy'), tab('/conversation/idle'), tab('/conversation/ask'), tab('/guid')]);
    expect(await screen.findByText('Conversation idle')).toBeTruthy();
    expect(marks()).toEqual(['running', 'waiting']);
  });

  it('marks a conversation continued by another agent when its later part is the one answering', async () => {
    rowsMock.mockReturnValue([row('part-2', { generating: true })]);
    renderTabs([tab('/conversation/root')]);
    expect(await screen.findByText('Continued by another agent')).toBeTruthy();
    expect(marks()).toEqual(['running']);
  });

  it('shows no mark when nothing is busy, and still offers the activity button', async () => {
    renderTabs([tab('/conversation/idle')]);
    expect(await screen.findByText('Conversation idle')).toBeTruthy();
    expect(marks()).toEqual([]);
    expect(screen.getByTestId('background-activity-button')).toBeTruthy();
  });
});
