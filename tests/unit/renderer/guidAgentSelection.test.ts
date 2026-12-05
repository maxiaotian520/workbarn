import { describe, expect, it } from 'vitest';

import type { Assistant } from '@/common/types/agent/assistantTypes';
import {
  pickDefaultAssistantSelectionKey,
  resolveAssistantSelectionKey,
} from '@/renderer/pages/guid/hooks/useGuidAssistantSelection';

describe('guid assistant selection helpers', () => {
  const assistants: Assistant[] = [
    assistant({ id: 'builtin-writer', source: 'builtin', runtimeKey: 'claude', sort_order: 20 }),
    assistant({ id: 'bare-qwen', source: 'generated', runtimeKey: 'qwen', sort_order: 10 }),
    assistant({ id: 'user-research', source: 'user', runtimeKey: 'gemini', sort_order: 30 }),
  ];

  it('prefers explicit custom assistant keys when the assistant exists', () => {
    expect(resolveAssistantSelectionKey('custom:user-research', assistants)).toBe('user-research');
  });

  it('does not accept legacy backend keys as assistant selection ids', () => {
    expect(resolveAssistantSelectionKey('claude', assistants)).toBeUndefined();
    expect(resolveAssistantSelectionKey('qwen', assistants)).toBeUndefined();
  });

  it('defaults to the first enabled assistant', () => {
    expect(pickDefaultAssistantSelectionKey(assistants)).toBe('builtin-writer');
    const firstDisabled = [{ ...assistants[0], enabled: false }, ...assistants.slice(1)];
    expect(pickDefaultAssistantSelectionKey(firstDisabled)).toBe('bare-qwen');
  });

  it('prefers generated Claude in the local desktop', () => {
    const local = [...assistants, assistant({ id: 'claude-cli', source: 'generated', runtimeKey: 'claude' })];
    expect(pickDefaultAssistantSelectionKey(local, true)).toBe('claude-cli');
  });

  it('uses Codex when the generated Claude assistant is disabled', () => {
    const local = [
      ...assistants,
      assistant({ id: 'claude-cli', source: 'generated', runtimeKey: 'claude', enabled: false }),
      assistant({ id: 'codex-cli', source: 'generated', runtimeKey: 'codex' }),
    ];
    expect(pickDefaultAssistantSelectionKey(local, true)).toBe('codex-cli');
  });

  it('keeps the existing fallback when neither native CLI is enabled', () => {
    expect(pickDefaultAssistantSelectionKey(assistants, true)).toBe('builtin-writer');
  });

  it('returns null when no assistants are available', () => {
    expect(pickDefaultAssistantSelectionKey([])).toBeNull();
  });
});

function assistant(
  overrides: Partial<Assistant> & { id: string; source: Assistant['source']; runtimeKey: string }
): Assistant {
  const agentId = `agent-${overrides.runtimeKey}`;
  return {
    id: overrides.id,
    source: overrides.source,
    name: overrides.id,
    name_i18n: {},
    description_i18n: {},
    enabled: true,
    sort_order: overrides.sort_order ?? 0,
    agent_id: agentId,
    agent: { type: 'acp', source: 'builtin', acp_backend: overrides.runtimeKey },
    enabled_skills: [],
    custom_skill_names: [],
    disabled_builtin_skills: [],
    context_i18n: {},
    prompts: [],
    prompts_i18n: {},
    models: [],
    agent_status: 'online',
    team_selectable: true,
    deletable: overrides.source === 'user',
    ...overrides,
  };
}
