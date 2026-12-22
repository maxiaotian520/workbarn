import { describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import { groupPermissionModes, permissionLabel } from '@/renderer/components/agent/permissionLevels';

const modes = (...values: string[]) => values.map((value) => ({ value, label: value }));
const t = ((key: string) => key.replace('agentMode.', '')) as unknown as TFunction;
const shown = (values: string[]) => {
  const all = modes(...values);
  const { shared, own } = groupPermissionModes(all);
  return {
    shared: shared.map((mode) => [mode.value, permissionLabel(mode, all, t)]),
    own: own.map((mode) => permissionLabel(mode, all, t)),
  };
};

describe('permission names shared by all agents', () => {
  it('names and orders the common levels alike for Claude Code, Codex and Antigravity', () => {
    const levels = ['read-only', 'auto', 'full-access'];
    const claude = shown(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']);
    const codex = shown(['read-only', 'auto', 'full-access']);
    const antigravity = shown(['default', 'accept-edits', 'plan', 'yolo']);
    for (const agent of [claude, codex, antigravity]) expect(agent.shared.map(([, label]) => label)).toEqual(levels);
    // The values sent to the agent stay its own.
    expect(claude.shared.map(([value]) => value)).toEqual(['plan', 'acceptEdits', 'bypassPermissions']);
    expect(claude.own).toEqual(['default', 'dontAsk']);
    expect(codex.own).toEqual([]);
  });
  it('keeps the own names of two modes that would otherwise look the same', () => {
    expect(shown(['plan', 'read-only', 'yolo'])).toEqual({
      shared: [['yolo', 'full-access']],
      own: ['plan', 'read-only'],
    });
  });
});
