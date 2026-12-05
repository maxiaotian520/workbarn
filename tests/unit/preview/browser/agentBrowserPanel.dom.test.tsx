/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  mounts: 0,
  listener: null as null | ((message: { type: string; data: unknown }) => void),
}));

vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: {
      responseStream: {
        on: (listener: (message: { type: string; data: unknown }) => void) => {
          hooks.listener = listener;
          return () => {
            hooks.listener = null;
          };
        },
      },
    },
  },
}));

vi.mock('@/renderer/pages/conversation/Preview/browser/BrowserViewer', () => ({
  default: function FakeViewer({ url }: { url: string }) {
    React.useEffect(() => {
      hooks.mounts += 1;
    }, []);
    return <div data-testid='fake-viewer'>{url}</div>;
  },
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import AgentBrowserPanel, {
  isAgentBrowserCall,
  useAgentBrowserActivity,
} from '@/renderer/pages/conversation/Preview/browser/AgentBrowserPanel';

afterEach(() => {
  cleanup();
  hooks.mounts = 0;
});

describe('isAgentBrowserCall', () => {
  it('recognises Claude and Codex calls to the built-in browser while they run', () => {
    expect(isAgentBrowserCall('tool_call', { name: 'mcp__workbarn-browser__navigate_page', status: 'running' })).toBe(
      true
    );
    expect(
      isAgentBrowserCall('tool_call', {
        name: 'mcpToolCall',
        args: { type: 'mcpToolCall', server: 'workbarn-browser', tool: 'take_snapshot', status: 'inProgress' },
      })
    ).toBe(true);
  });

  it('ignores finished calls, other tools and outside browsers', () => {
    expect(isAgentBrowserCall('tool_call', { name: 'mcp__workbarn-browser__click', status: 'completed' })).toBe(false);
    expect(
      isAgentBrowserCall('tool_call', { name: 'mcpToolCall', args: { server: 'cua_repl', status: 'inProgress' } })
    ).toBe(false);
    expect(isAgentBrowserCall('tool_call', { name: 'mcp__workbarn_project_memory__plan_update' })).toBe(false);
    expect(isAgentBrowserCall('text', { content: 'workbarn-browser' })).toBe(false);
  });
});

describe('AgentBrowserPanel', () => {
  it('stays loaded off-screen while hidden and shows a header with close when open, without reloading', () => {
    const onClose = vi.fn();
    const { rerender } = render(<AgentBrowserPanel open={false} onClose={onClose} className='pane' />);
    const panel = screen.getByTestId('agent-browser-panel');
    expect(panel.dataset.open).toBe('false');
    expect(panel.style.left).toBe('-10000px');
    expect(screen.getByTestId('fake-viewer').textContent).toBe('about:blank');
    expect(screen.queryByTestId('agent-browser-close')).toBeNull();

    rerender(<AgentBrowserPanel open onClose={onClose} className='pane' />);
    expect(screen.getByTestId('agent-browser-panel').className).toContain('pane');
    expect(screen.getByTestId('agent-browser-panel').style.left).toBe('');
    fireEvent.click(screen.getByTestId('agent-browser-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    // Showing it must not remount the page, or the agent would lose the page it is working on.
    expect(hooks.mounts).toBe(1);
  });

  it('reports an agent starting to use the browser', () => {
    const onActive = vi.fn();
    const Probe = () => {
      useAgentBrowserActivity(onActive);
      return null;
    };
    render(<Probe />);
    act(() => hooks.listener?.({ type: 'tool_call', data: { name: 'mcp__workbarn-browser__navigate_page' } }));
    act(() => hooks.listener?.({ type: 'tool_call', data: { name: 'Read file' } }));
    expect(onActive).toHaveBeenCalledTimes(1);
  });
});
