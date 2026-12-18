import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpConfigOptionDto } from '@/common/types/platform/acpTypes';

const latest = vi.hoisted(() => new Map<string, unknown[]>());

vi.mock('@/common', () => ({ ipcBridge: {} }));
vi.mock('@renderer/hooks/editResend/editedTurns', () => ({ buildEditedInput: (input: string) => input }));
vi.mock('@/renderer/hooks/agent/useAcpConfigOptions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/renderer/hooks/agent/useAcpConfigOptions')>();
  return {
    deriveSelectOption: actual.deriveSelectOption,
    getLatestConfigOptions: (id: string) => latest.get(id),
    noteAcceptedConfigValue: vi.fn(),
    revalidateAcpConfigOptions: vi.fn(),
  };
});

import type { Part } from '@/renderer/components/agentThread/agentThread';
import { autoRequestOf, currentSettingsOf } from '@/renderer/components/agentThread/autoAgent';

const select = (id: string, category: string, current: string, values: string[]): AcpConfigOptionDto =>
  ({
    id,
    name: id,
    category,
    type: 'select',
    current_value: current,
    options: values.map((value) => ({ value, name: value })),
  }) as unknown as AcpConfigOptionDto;

const part = (id: string, extra: Record<string, unknown>): Part =>
  ({ id, backend: 'codex', conversation: { id, extra } }) as unknown as Part;

describe('currentSettingsOf (the model and effort a part runs with now)', () => {
  beforeEach(() => latest.clear());

  it('prefers what the agent reports over the stored values, which miss header switches', () => {
    latest.set('codex-part', [
      select('model', 'model', 'gpt-6.3-astra', ['gpt-6.3-astra', 'gpt-6.1-sol']),
      select('reasoning_effort', 'thought_level', 'medium', ['medium', 'high']),
    ]);
    const settings = currentSettingsOf(part('codex-part', { current_model_id: 'gpt-6.1-sol', thought_level: 'high' }));
    expect(settings).toEqual({ model: 'gpt-6.3-astra', effort: 'medium' });
  });

  it('falls back to the stored values when the agent reported nothing yet', () => {
    const settings = currentSettingsOf(part('codex-part', { current_model_id: 'gpt-6.1-sol', thought_level: 'high' }));
    expect(settings).toEqual({ model: 'gpt-6.1-sol', effort: 'high' });
  });

  it('feeds the Auto request the same values', () => {
    latest.set('codex-part', [select('model', 'model', 'gpt-6.3-astra', ['gpt-6.3-astra', 'gpt-6.1-sol'])]);
    const request = autoRequestOf('root', part('codex-part', { current_model_id: 'gpt-6.1-sol' }), 'hi', []);
    expect(request.model).toBe('gpt-6.3-astra');
  });
});
