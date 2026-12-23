/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Layout-level Project Panel host (stage3 FULL / P1–P4). This is the project's
 * right-side panel host: it owns the column's width, border and lifecycle, and
 * mounts a self-contained project component inside. The collapse button is in the
 * hosted component's header; the expand button is in the strip that this host
 * leaves visible while collapsed. The titlebar has a toggle for both. For this
 * round the hosted component is the Explorer ({@link ExplorerContainer}); the host is
 * named generically (not `ProjectExplorerColumn`) so future project-scoped
 * components (source-control, kanban, …) can mount through the same seam without
 * re-architecting the host — no plugin framework is introduced this round.
 *
 * Seam: the host passes only `projectId` down; the component self-manages its
 * content (data, tree, actions). Host chrome (the drag handle) is the host's
 * concern, never the component's.
 *
 * Rendered as a sibling of the route `<Outlet>`, above the per-conversation
 * subtree, so switching conversations within the same project does NOT remount it
 * — WS subscriptions, tree and preview stay live (no teardown, no flicker).
 * Collapsing shrinks the column to a thin strip and hides the component (kept
 * mounted) rather than unmounting, so collapse/expand also preserves state. `data-mount-id` (once per
 * mount) is the live-test proof it is not remounted across switches or collapse.
 */

import { Button, Tooltip } from '@arco-design/web-react';
import { ExpandRight } from '@icon-park/react';
import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { ExplorerContainer } from '@/renderer/pages/conversation/explorer/ExplorerContainer';
import { useCurrentProject } from '@/renderer/pages/conversation/explorer/currentProjectStore';
import { COLLAPSED_PROJECT_PANEL_PX } from '@/renderer/pages/conversation/utils/layoutCalc';
import { dispatchWorkspaceToggleEvent } from '@/renderer/utils/workspace/workspaceEvents';

export type ProjectPanelHostProps = {
  /** Rendered width in px (clamped by Layout against the chat+preview reserve). */
  widthPx: number;
  /** Collapsed → thin strip with the expand button; component hidden but kept mounted (no remount). */
  collapsed: boolean;
  /** Left-edge resize handle from Layout's `useResizableSplit`. */
  dragHandle?: React.ReactNode;
};

export const ProjectPanelHost: React.FC<ProjectPanelHostProps> = ({ widthPx, collapsed, dragHandle }) => {
  const { t } = useTranslation();
  const projectId = useCurrentProject();
  const mountIdRef = useRef<string>('');
  if (mountIdRef.current === '') mountIdRef.current = `pec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // No active project (no-project conversation / non-chat route) → no host.
  if (!projectId) return null;

  return (
    <div
      data-project-panel-host
      data-explorer-column
      data-mount-id={mountIdRef.current}
      data-collapsed={collapsed ? 'true' : 'false'}
      className='!bg-1 h-full flex-shrink-0 overflow-hidden relative'
      style={{
        width: `${collapsed ? COLLAPSED_PROJECT_PANEL_PX : widthPx}px`,
        borderLeft: '1px solid var(--bg-3)',
      }}
    >
      {!collapsed && dragHandle}
      {collapsed && (
        <div className='flex justify-center py-4px'>
          <Tooltip content={t('conversation.explorer.showPanel')} mini position='left'>
            <Button
              type='text'
              size='small'
              className='flex items-center justify-center'
              icon={<ExpandRight theme='outline' size='16' />}
              aria-label={t('conversation.explorer.showPanel')}
              onClick={() => dispatchWorkspaceToggleEvent()}
            />
          </Tooltip>
        </div>
      )}
      {/* Hosted project component (this round: Explorer). Seam = projectId only.
          `invisible` keeps its controls out of the tab order while collapsed. */}
      <div className={collapsed ? 'h-0 w-0 overflow-hidden invisible' : 'h-full'}>
        <ExplorerContainer projectId={projectId} />
      </div>
    </div>
  );
};
