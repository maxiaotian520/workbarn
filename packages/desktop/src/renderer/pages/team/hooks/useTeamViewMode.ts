/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';

/**
 * Team view mode:
 * - group: one screen, every member's messages in one shared timeline (Workbarn).
 * - parallel: every member's conversation side by side.
 * - single: the selected member full screen.
 * - board: read-only "messages & tasks" board.
 */
export type TeamViewMode = 'group' | 'parallel' | 'single' | 'board';

/**
 * Workbarn: a team always opens in the shared group timeline, so it reads as one conversation. Another view
 * picked from the toggle lasts only while the page is open; it is no longer remembered per team.
 */
export function useTeamViewMode(
  _team_id: string,
  initial: TeamViewMode = 'group'
): [TeamViewMode, (mode: TeamViewMode) => void] {
  const [viewMode, setViewModeState] = useState<TeamViewMode>(initial);
  const setViewMode = useCallback((mode: TeamViewMode) => setViewModeState(mode), []);
  return [viewMode, setViewMode];
}
