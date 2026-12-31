/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FeedbackModuleTag } from '@/common/types/feedbackDiagnostics';

/**
 * Ordered route-prefix → feedback-module mapping used by the titlebar report
 * button, so the feedback modal pre-selects the module matching the page the
 * user is on. Tags must exist in FEEDBACK_MODULES (feedbackDiagnostics.ts).
 *
 * More specific prefixes must come before shorter ones (e.g. `/settings/agent`
 * before the `/settings` fallback). Legacy redirect-only routes (like
 * `/settings/display`) never appear here because the router replaces them
 * before the user can click the report button.
 */
const ROUTE_MODULE_MAP: ReadonlyArray<readonly [prefix: string, tag: FeedbackModuleTag]> = [
  ['/apps', 'system-settings'],
  ['/fleet', 'system-settings'],
  // Messages reads mail through Workbarn's Gmail / Outlook MCP connections.
  ['/inbox', 'mcp-tools'],
  ['/intelligence', 'system-settings'],
  ['/updates', 'system-settings'],
  ['/improvements', 'system-settings'],
  ['/workspace', 'conversation-session'],
  // Code mode is the new-conversation page for a local project folder.
  ['/code', 'conversation-session'],
  ['/conversation', 'conversation-session'],
  ['/team', 'agent-team'],
  ['/scheduled', 'scheduled-task'],
  ['/assistants', 'assistant-preset'],
  ['/settings/agent', 'agent-detection'],
  ['/settings/model', 'model-auth'],
  ['/settings/skills', 'skills-plugin'],
  ['/settings/tools', 'mcp-tools'],
  ['/settings/appearance', 'display-desktop'],
  ['/settings/webui', 'webui-remote'],
  // Extension-contributed settings tabs are channel plugins (Telegram/Slack/
  // Feishu…) today, so route their reports to the channel module.
  ['/settings/ext', 'channel'],
  // Remaining settings routes (system, about, unknown future tabs).
  ['/settings', 'system-settings'],
];

/**
 * Map the current route to a feedback module tag. Unknown routes (e.g. the
 * home page) return undefined, letting the user pick the module themselves.
 */
export const resolveFeedbackModule = (pathname: string): FeedbackModuleTag | undefined => {
  return ROUTE_MODULE_MAP.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`))?.[1];
};
