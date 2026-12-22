/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import type { TFunction } from 'i18next';
import type { AgentModeOption } from '@/renderer/utils/model/agentTypes';

/**
 * Every agent reports permission modes under names of its own ("Plan Mode" / "Read Only", "YOLO" / "Full Access").
 * Three levels exist in most of them; those get one name and one order everywhere. Only the display is shared: the
 * value sent to the agent, and what it allows, stay the agent's own (its description is the tooltip).
 */
const LEVELS = [
  { name: 'read-only', modes: ['read-only', 'plan'] },
  { name: 'auto', modes: ['auto', 'acceptEdits', 'accept-edits', 'autoEdit', 'auto_edit'] },
  { name: 'full-access', modes: ['full-access', 'agent-full-access', 'bypassPermissions', 'yolo', 'yoloNoSandbox'] },
] as const;

const levelOf = (value: string): number =>
  LEVELS.findIndex((level) => (level.modes as readonly string[]).includes(value));

/** The shared level of a mode, or -1: a mode only this agent has, or one of two that would get the same name. */
export const permissionLevel = (mode: AgentModeOption, modes: AgentModeOption[]): number => {
  const level = levelOf(mode.value);
  return level >= 0 && modes.filter((row) => levelOf(row.value) === level).length > 1 ? -1 : level;
};

/** The name to show for a mode of an agent that offers `modes`. */
export const permissionLabel = (mode: AgentModeOption, modes: AgentModeOption[], t: TFunction): string => {
  const level = permissionLevel(mode, modes);
  return t(`agentMode.${level >= 0 ? LEVELS[level].name : mode.value}`, { defaultValue: mode.label });
};

/** The modes as a menu lists them: the shared levels from least to most access, then the agent's own modes. */
export const groupPermissionModes = (
  modes: AgentModeOption[]
): { shared: AgentModeOption[]; own: AgentModeOption[] } => ({
  shared: modes
    .filter((mode) => permissionLevel(mode, modes) >= 0)
    .toSorted((a, b) => permissionLevel(a, modes) - permissionLevel(b, modes)),
  own: modes.filter((mode) => permissionLevel(mode, modes) < 0),
});
