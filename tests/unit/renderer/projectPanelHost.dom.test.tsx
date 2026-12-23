/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));
// Stub the heavy tree; the column test only covers host chrome (gating, collapse).
vi.mock('@/renderer/pages/conversation/explorer/ExplorerContainer', () => ({
  ExplorerContainer: ({ projectId }: { projectId: string }) => <div data-testid='explorer'>{projectId}</div>,
}));

import { ProjectPanelHost } from '@/renderer/components/layout/ProjectPanelHost';
import {
  setCurrentProject,
  resetCurrentProjectForTest,
} from '@/renderer/pages/conversation/explorer/currentProjectStore';
import { WORKSPACE_TOGGLE_EVENT } from '@/renderer/utils/workspace/workspaceEvents';

beforeEach(() => resetCurrentProjectForTest());
afterEach(() => cleanup());

describe('ProjectPanelHost (Layout-level host chrome)', () => {
  it('renders nothing when there is no active project', () => {
    render(<ProjectPanelHost widthPx={260} collapsed={false} />);
    expect(document.querySelector('[data-explorer-column]')).toBeNull();
    expect(screen.queryByTestId('explorer')).not.toBeInTheDocument();
  });

  it('renders the explorer column (expanded) for the active project', () => {
    setCurrentProject('proj-9');
    render(<ProjectPanelHost widthPx={280} collapsed={false} />);
    const col = document.querySelector('[data-explorer-column]') as HTMLElement;
    expect(col).not.toBeNull();
    expect(col.getAttribute('data-mount-id')).toBeTruthy();
    expect(col.getAttribute('data-collapsed')).toBe('false');
    expect(col.style.width).toBe('280px');
    expect(screen.getByTestId('explorer')).toHaveTextContent('proj-9');
  });

  it('collapses to a thin strip and keeps the same explorer mounted (no remount)', () => {
    setCurrentProject('proj-9');
    const { rerender } = render(<ProjectPanelHost widthPx={280} collapsed={false} />);
    const explorer = screen.getByTestId('explorer');

    rerender(<ProjectPanelHost widthPx={280} collapsed />);
    const col = document.querySelector('[data-explorer-column]') as HTMLElement;
    expect(col.getAttribute('data-collapsed')).toBe('true');
    expect(col.style.width).toBe('36px');
    // Hidden, not unmounted: the same element is still there, also after expanding.
    expect(screen.getByTestId('explorer')).toBe(explorer);
    expect(explorer.parentElement?.className).toContain('invisible');

    rerender(<ProjectPanelHost widthPx={280} collapsed={false} />);
    expect(screen.getByTestId('explorer')).toBe(explorer);
    expect(explorer.parentElement?.className).not.toContain('invisible');
  });

  it('offers an expand button only while collapsed, and it requests a toggle', () => {
    setCurrentProject('proj-9');
    const onToggle = vi.fn();
    window.addEventListener(WORKSPACE_TOGGLE_EVENT, onToggle);
    const { rerender } = render(<ProjectPanelHost widthPx={280} collapsed={false} />);
    expect(screen.queryByLabelText('conversation.explorer.showPanel')).not.toBeInTheDocument();

    rerender(<ProjectPanelHost widthPx={280} collapsed />);
    fireEvent.click(screen.getByLabelText('conversation.explorer.showPanel'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    window.removeEventListener(WORKSPACE_TOGGLE_EVENT, onToggle);
  });

  it('does not render a duplicate collapse control inside the explorer column', () => {
    setCurrentProject('proj-9');
    render(<ProjectPanelHost widthPx={280} collapsed={false} />);
    expect(screen.queryByLabelText('Collapse explorer')).not.toBeInTheDocument();
  });
});
