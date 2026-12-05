/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { createContext, useContext } from 'react';

/**
 * Whether the surrounding page can actually show the preview panel.
 *
 * PreviewProvider is mounted at the app root, so the preview context exists on
 * every page. Only conversation layouts (ChatLayout) render a PreviewPanel,
 * though. Pages that embed a chat elsewhere (for example the inbox assistant)
 * would otherwise open links into an invisible browser tab, so clicking looked
 * like nothing happened. Components should open the in-app browser only when
 * this is true and fall back to the system browser otherwise.
 */
export const PreviewHostContext = createContext(false);

/** True when the current page renders a preview panel that can show browser tabs. */
export const useIsPreviewHosted = (): boolean => useContext(PreviewHostContext);
