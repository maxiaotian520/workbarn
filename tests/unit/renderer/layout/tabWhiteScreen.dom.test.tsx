import React, { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route } from 'react-router-dom';
import { SWRConfig } from 'swr';

const mocks = vi.hoisted(() => ({ writeRendererLog: vi.fn(async (_entry: unknown) => undefined) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    application: { writeRendererLog: { invoke: mocks.writeRendererLog } },
    fileStream: { contentUpdate: { on: () => () => {} } },
    preview: { open: { on: () => () => {} } },
    fs: {
      writeFile: { invoke: vi.fn() },
      getFileMetadata: { invoke: vi.fn() },
      readFile: { invoke: vi.fn() },
      getImageBase64: { invoke: vi.fn() },
    },
    team: { get: { invoke: vi.fn(async () => null) } },
  },
}));
vi.mock('@/renderer/utils/emitter', () => ({ emitter: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: vi.fn(async (id: string) => ({ id, name: 'Chat ' + id })),
}));

import { PreviewProvider, usePreviewContext } from '@/renderer/pages/conversation/Preview/context/PreviewContext';
import { previewScopeKey } from '@/renderer/pages/conversation/Preview/context/previewScope';
import TabbedOutlet from '@/renderer/components/layout/Navigation/TabbedOutlet';
import { TabRoutesContext } from '@/renderer/components/layout/Navigation/AppTabsContext';

beforeEach(() => {
  localStorage.clear();
  mocks.writeRendererLog.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('preview scope published by several kept-alive pages', () => {
  it('does not loop when two mounted pages claim different scopes', () => {
    let runs = 0;
    const Page: React.FC<{ project: string }> = ({ project }) => {
      const { closePreviewIfScopeChanged } = usePreviewContext();
      useEffect(() => {
        // A cap keeps the old, looping behaviour from hanging the test run.
        if (++runs > 40) throw new Error('preview scope loop');
        closePreviewIfScopeChanged(previewScopeKey(project, null));
      }, [project, closePreviewIfScopeChanged]);
      return null;
    };
    render(
      <PreviewProvider>
        <Page project='a' />
        <Page project='b' />
      </PreviewProvider>
    );
    expect(runs).toBe(2);
  });

  it('still saves the leaving project and restores the entering one', () => {
    let context!: ReturnType<typeof usePreviewContext>;
    const Probe: React.FC = () => {
      context = usePreviewContext();
      return null;
    };
    render(
      <PreviewProvider>
        <Probe />
      </PreviewProvider>
    );
    act(() => context.closePreviewIfScopeChanged(previewScopeKey('a', null)));
    act(() => context.openPreview('# A', 'markdown', { title: 'a.md' }));
    expect(context.tabs).toHaveLength(1);
    expect(context.isOpen).toBe(true);
    act(() => context.closePreviewIfScopeChanged(previewScopeKey('b', null)));
    expect(context.tabs).toHaveLength(0);
    expect(context.isOpen).toBe(false);
    // Two switches before the next render: project b's empty state must not be saved over project a.
    act(() => {
      context.closePreviewIfScopeChanged(previewScopeKey('a', null));
      context.closePreviewIfScopeChanged(previewScopeKey('b', null));
      context.closePreviewIfScopeChanged(previewScopeKey('a', null));
    });
    expect(context.tabs).toHaveLength(1);
    expect(context.isOpen).toBe(true);
  });
});

describe('a page that fails to render', () => {
  const Broken: React.FC = () => {
    const [broken] = useState(() => (globalThis as { pageBroken?: boolean }).pageBroken);
    if (broken) throw new Error('page exploded');
    return <div>page works</div>;
  };
  const renderTabs = () =>
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <MemoryRouter initialEntries={['/updates']}>
          <TabRoutesContext.Provider value={<Route path='/updates' element={<Broken />} />}>
            <TabbedOutlet />
          </TabRoutesContext.Provider>
        </MemoryRouter>
      </SWRConfig>
    );

  it('shows a notice in its own tab, logs the error, and loads again on request', () => {
    (globalThis as { pageBroken?: boolean }).pageBroken = true;
    renderTabs();
    expect(screen.getByTestId('page-crash')).toBeTruthy();
    // The tab bar is still there, so the user can go to another page.
    expect(screen.getByRole('tab')).toBeTruthy();
    expect(mocks.writeRendererLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', tag: 'renderError', message: '/updates: page exploded' })
    );
    (globalThis as { pageBroken?: boolean }).pageBroken = false;
    fireEvent.click(screen.getByText('common.reload'));
    expect(screen.getByText('page works')).toBeTruthy();
    expect(screen.queryByTestId('page-crash')).toBeNull();
  });
});
