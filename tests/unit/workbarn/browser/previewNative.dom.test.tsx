/**
 * The preview panel's side of Workbarn's own browser: with the `native` engine one preview tab stands for the
 * whole browser, and addresses go to the browser panel instead of becoming preview tabs. With `legacy`, nothing
 * changes (that behaviour has its own tests in `tests/unit/preview/browser`).
 */

import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/common', () => ({
  ipcBridge: {
    fileStream: { contentUpdate: { on: () => () => {} } },
    preview: { open: { on: () => () => {} } },
    conversation: { responseStream: { on: () => () => {} } },
    fs: { getFileContent: { invoke: vi.fn() }, writeFile: { invoke: vi.fn() } },
  },
}));
vi.mock('@/renderer/pages/conversation/Preview/browser/firstUseNotice', () => ({
  maybeNotifyFirstAgentBrowserUse: vi.fn(),
}));

import {
  PreviewProvider,
  usePreviewContext,
  type PreviewContextValue,
} from '@/renderer/pages/conversation/Preview/context/PreviewContext';
import {
  loadBrowserEngine,
  noteViewedConversation,
  resetBrowserEngine,
  takeBrowserOpens,
} from '@/renderer/pages/conversation/Preview/browser/native/browserApi';

let ctx: PreviewContextValue;
const Probe: React.FC = () => {
  ctx = usePreviewContext();
  return null;
};
const browserTabs = () => ctx.tabs.filter((tab) => tab.content_type === 'browser');

let listener: ((event: unknown) => void) | null = null;
const useEngine = async (engine: 'native' | 'legacy'): Promise<void> => {
  window.workbarnAPI = {
    request: vi.fn(async () => ({ engine })),
    onBrowserEvent: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  };
  resetBrowserEngine();
  await loadBrowserEngine();
};

/** The tab list of a group in which an agent handed a page to the user and waits. */
const waiting = (groupId: string, id: string) => ({
  type: 'tabs',
  groupId,
  tabs: [{ id: 't1', groupId, attention: { id, prompt: 'Please sign in', kind: 'login' } }],
});

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  delete window.workbarnAPI;
  resetBrowserEngine();
  window.location.hash = '';
});

describe('preview panel with Workbarn’s own browser', () => {
  it('keeps one preview tab for the browser and hands addresses to the browser panel', async () => {
    await useEngine('native');
    render(
      <PreviewProvider>
        <Probe />
      </PreviewProvider>
    );

    act(() => ctx.openBrowserTab('https://one.example/'));
    act(() => ctx.openBrowserTab('https://two.example/'));
    act(() => ctx.openBrowserTab());

    expect(browserTabs()).toHaveLength(1);
    expect(browserTabs()[0].content).toBe('about:blank');
    expect(ctx.isOpen).toBe(true);
    expect(ctx.activeTabId).toBe(browserTabs()[0].id);

    // The addresses wait for the browser panel of the conversation on screen.
    const asked: Array<string | undefined> = [];
    takeBrowserOpens((request) => asked.push(request.url))();
    expect(asked).toEqual(['https://one.example/', 'https://two.example/', undefined]);
  });

  it('brings the browser up when an agent waits for the user in the conversation on screen', async () => {
    await useEngine('native');
    window.location.hash = '#/conversation/c1';
    render(
      <PreviewProvider>
        <Probe />
      </PreviewProvider>
    );

    act(() => listener?.(waiting('other-conversation', 'q0')));
    expect(ctx.isOpen).toBe(false);

    act(() => listener?.(waiting('c1', 'q1')));
    expect(ctx.isOpen).toBe(true);
    expect(browserTabs()).toHaveLength(1);

    // The same request does not reopen a panel the user closed.
    act(() => ctx.closePreview());
    act(() => listener?.(waiting('c1', 'q1')));
    expect(ctx.isOpen).toBe(false);
  });

  describe('when an agent works in the browser', () => {
    // Addresses these tests asked for must not wait for the browser panel of a later test.
    afterEach(() => takeBrowserOpens(() => undefined)());

    let nextId = 0;
    const activity = (groupId: string, patch: Record<string, unknown> = {}) => ({
      type: 'activity',
      entry: {
        id: `a${++nextId}`,
        at: nextId,
        tabId: 't1',
        groupId,
        actor: 'agent',
        tool: 'browser_act',
        summary: 'click "Sign in"',
        status: 'running',
        ...patch,
      },
    });
    const renderOn = async (conversation: string, engine: 'native' | 'legacy' = 'native'): Promise<void> => {
      await useEngine(engine);
      window.location.hash = `#/conversation/${conversation}`;
      render(
        <PreviewProvider>
          <Probe />
        </PreviewProvider>
      );
    };

    it('brings the browser up for the conversation on screen', async () => {
      await renderOn('c1');

      act(() => listener?.(activity('c1')));

      expect(ctx.isOpen).toBe(true);
      expect(browserTabs()).toHaveLength(1);
      expect(ctx.activeTabId).toBe(browserTabs()[0].id);
    });

    it('shows the browser tab that is already there instead of adding one', async () => {
      await renderOn('c1');
      act(() => ctx.openBrowserTab());
      act(() => ctx.openPreview('a', 'code', { file_name: 'a.ts' }));
      act(() => ctx.closePreview());

      act(() => listener?.(activity('c1')));

      expect(ctx.isOpen).toBe(true);
      expect(browserTabs()).toHaveLength(1);
      expect(ctx.activeTabId).toBe(browserTabs()[0].id);
    });

    it('brings it up on a group chat’s own page, for the tab group that page shows', async () => {
      await renderOn('c1');
      window.location.hash = '#/team/team-1';
      act(() => listener?.(activity('leader')));
      expect(ctx.isOpen).toBe(false);

      const forget = noteViewedConversation('leader');
      act(() => listener?.(activity('leader')));
      expect(ctx.isOpen).toBe(true);
      forget();
    });

    it('stays closed for the agent of another conversation, and still comes up once that one is on screen', async () => {
      await renderOn('c1');

      act(() => listener?.(activity('c2')));
      expect(ctx.isOpen).toBe(false);
      expect(browserTabs()).toHaveLength(0);

      // What happened out of sight did not use up the conversation's one time.
      window.location.hash = '#/conversation/c2';
      act(() => listener?.(activity('c2')));
      expect(ctx.isOpen).toBe(true);
    });

    it('stays closed for what the user does and for operations that are over', async () => {
      await renderOn('c1');

      act(() => listener?.(activity('c1', { actor: 'user', tool: 'navigate' })));
      act(() => listener?.(activity('c1', { status: 'ok' })));
      act(() => listener?.(activity('c1', { status: 'failed', error: 'no such element' })));

      expect(ctx.isOpen).toBe(false);
      expect(browserTabs()).toHaveLength(0);
    });

    it('does not come back after the user closed it, while the agent keeps working', async () => {
      await renderOn('c1');
      act(() => listener?.(activity('c1')));
      act(() => ctx.closePreview());

      act(() => listener?.(activity('c1')));
      act(() => listener?.(activity('c1', { tool: 'browser_read' })));
      expect(ctx.isOpen).toBe(false);

      // Another preview scope (project) loaded and this one again: still the same app run.
      act(() => ctx.closePreviewIfScopeChanged('project-a'));
      act(() => ctx.closePreviewIfScopeChanged('project-b'));
      act(() => listener?.(activity('c1')));
      expect(ctx.isOpen).toBe(false);

      // A page handed to the user is a request of its own and still brings the browser up.
      act(() => listener?.(waiting('c1', 'q1')));
      expect(ctx.isOpen).toBe(true);
    });

    it('counts a browser the user already has open: closed afterwards, it stays closed', async () => {
      await renderOn('c1');
      act(() => ctx.openBrowserTab());
      const before = ctx.activeTabId;

      act(() => listener?.(activity('c1')));
      expect(ctx.isOpen).toBe(true);
      expect(ctx.activeTabId).toBe(before);
      expect(browserTabs()).toHaveLength(1);

      act(() => ctx.closePreview());
      act(() => listener?.(activity('c1')));
      expect(ctx.isOpen).toBe(false);
    });

    it('comes up once for each conversation', async () => {
      await renderOn('c1');
      act(() => listener?.(activity('c1')));
      act(() => ctx.closePreview());

      window.location.hash = '#/conversation/c2';
      act(() => listener?.(activity('c2')));
      expect(ctx.isOpen).toBe(true);

      act(() => ctx.closePreview());
      act(() => listener?.(activity('c2')));
      expect(ctx.isOpen).toBe(false);
    });

    it('does nothing with the old browser', async () => {
      await renderOn('c1', 'legacy');

      act(() => listener?.(activity('c1')));

      expect(ctx.isOpen).toBe(false);
      expect(browserTabs()).toHaveLength(0);
    });
  });

  it('leaves the old browser as it was: every address is a preview tab of its own', async () => {
    await useEngine('legacy');
    render(
      <PreviewProvider>
        <Probe />
      </PreviewProvider>
    );
    act(() => ctx.openBrowserTab('https://one.example/'));
    act(() => ctx.openBrowserTab('https://two.example/'));

    expect(browserTabs().map((tab) => tab.content)).toEqual(['https://one.example/', 'https://two.example/']);
    const asked: unknown[] = [];
    takeBrowserOpens((request) => asked.push(request))();
    expect(asked).toEqual([]);
  });
});
