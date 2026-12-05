/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { ipcBridge } from '@/common';
import { Button, Tooltip } from '@arco-design/web-react';
import { Close } from '@icon-park/react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import BrowserViewer from './BrowserViewer';
import { BUILTIN_BROWSER_MCP_NAME, isBrowserMcpActivity } from './agentActivity';
import { BROWSER_BLANK_URL } from './constants';
import { claimBrowserCaller } from './native/browserApi';

/** Size of the off-screen page while the panel is hidden, so pages lay out and screenshots are readable. */
const HIDDEN_STYLE: React.CSSProperties = {
  position: 'fixed',
  left: -10000,
  top: 0,
  width: 1280,
  height: 800,
  pointerEvents: 'none',
};

const FINISHED = new Set(['completed', 'complete', 'success', 'failed', 'error', 'canceled', 'cancelled']);

/**
 * Whether a streamed message is an agent's in-flight call to the built-in browser tools.
 * Besides the `tool_group` shape, CLI agents stream `tool_call` messages: Claude names the tool
 * `mcp__workbarn-browser__<tool>`, Codex sends `mcpToolCall` with `args.server: 'workbarn-browser'`.
 */
export const isAgentBrowserCall = (type: string, data: unknown): boolean => {
  if (isBrowserMcpActivity(type, data)) return true;
  if (type !== 'tool_call' || !data || typeof data !== 'object') return false;
  const call = data as { name?: unknown; status?: unknown; args?: { server?: unknown; status?: unknown } };
  const name = typeof call.name === 'string' ? call.name : '';
  const viaName =
    name.startsWith(`mcp__${BUILTIN_BROWSER_MCP_NAME}__`) || name.startsWith(`${BUILTIN_BROWSER_MCP_NAME}__`);
  const viaServer = call.args?.server === BUILTIN_BROWSER_MCP_NAME;
  if (!viaName && !viaServer) return false;
  const status = String(call.status ?? call.args?.status ?? '').toLowerCase();
  return !FINISHED.has(status);
};

/**
 * Calls `onActive` whenever an agent starts using Workbarn's built-in browser tools
 * (`workbarn-browser`) in any conversation shown on the page.
 */
export const useAgentBrowserActivity = (onActive: () => void): void => {
  const latest = useRef(onActive);
  latest.current = onActive;
  useEffect(() => {
    const stream = ipcBridge.conversation?.responseStream;
    if (!stream?.on) return undefined;
    return stream.on((message) => {
      if (isAgentBrowserCall(message.type, message.data)) latest.current();
    });
  }, []);
};

/**
 * App-wide: every running browser tool call names its conversation to the main process (see `claimBrowserCaller`).
 * Mounted once, in the app layout.
 */
export const useBrowserCallerClaims = (): void => {
  useEffect(() => {
    const stream = ipcBridge.conversation?.responseStream;
    if (!stream?.on) return undefined;
    return stream.on((message) => {
      if (message.conversation_id && isAgentBrowserCall(message.type, message.data))
        claimBrowserCaller(message.conversation_id);
    });
  }, []);
};

type AgentBrowserPanelProps = {
  /** Shown as a pane; otherwise the page stays loaded off-screen so the agent can still drive it. */
  open: boolean;
  onClose: () => void;
  className?: string;
};

/**
 * The built-in browser for pages without the conversation preview panel (e.g. Messages).
 *
 * It is always mounted: the agent's browser tools reach the page through the single-target
 * CDP bridge, which attaches to whichever built-in browser page last loaded. A page that only
 * existed while visible would leave the agent's first call with nothing to control and push
 * it towards opening an outside browser window instead.
 */
const AgentBrowserPanel: React.FC<AgentBrowserPanelProps> = ({ open, onClose, className }) => {
  const { t } = useTranslation();
  const [title, setTitle] = useState('');
  // The start page stays fixed: navigation (the agent's or the address bar's) happens inside the page.
  const ignoreUrl = useCallback((): void => undefined, []);
  const handleTitleChange = useCallback((_tabId: string, next: string) => setTitle(next), []);
  const ignoreFavicon = useCallback((): void => undefined, []);

  return (
    <div
      className={open ? `flex flex-col ${className ?? ''}` : 'flex flex-col'}
      style={open ? undefined : HIDDEN_STYLE}
      aria-hidden={!open}
      data-testid='agent-browser-panel'
      data-open={open ? 'true' : 'false'}
    >
      {open && (
        <div className='flex items-center gap-8px px-12px py-8px border-b border-solid border-[var(--color-border-2)]'>
          <span className='flex-1 min-w-0 truncate text-14px font-medium text-t-primary'>
            {title || t('update.inbox.browser')}
          </span>
          <Tooltip content={t('update.inbox.browserHint')}>
            <span className='text-12px text-t-secondary whitespace-nowrap'>{t('update.inbox.browserAgent')}</span>
          </Tooltip>
          <Button
            type='text'
            size='mini'
            icon={<Close />}
            aria-label={t('update.inbox.closeBrowser')}
            onClick={onClose}
            data-testid='agent-browser-close'
          />
        </div>
      )}
      <div className='flex-1 min-h-0'>
        <BrowserViewer
          url={BROWSER_BLANK_URL}
          tabId='agent-browser'
          onUrlChange={ignoreUrl}
          onTitleChange={handleTitleChange}
          onFaviconChange={ignoreFavicon}
        />
      </div>
    </div>
  );
};

export default AgentBrowserPanel;
