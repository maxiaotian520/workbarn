/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { createContext, useContext } from 'react';

/**
 * Shows a conversation in the chat panel that hosts the current one (the Messages assistant, an app's
 * 「项目对话」, the 「改进 Workbarn」 workbench). Actions that start a new conversation from inside a chat —
 * re-running an edited earlier message, forking — use it to stay in that panel instead of opening the
 * main conversation page. Absent on the main conversation page, where they navigate as before.
 */
export const ConversationOpenContext = createContext<((conversationId: string) => void) | null>(null);

/** The hosting panel's opener, or null on the main conversation page. */
export const useConversationOpener = (): ((conversationId: string) => void) | null =>
  useContext(ConversationOpenContext);
