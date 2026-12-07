import { describe, expect, it } from 'vitest';
import {
  AUTO_BRAIN_SCHEMA,
  AUTO_BRAIN_SYSTEM_PROMPT,
  brainInput,
  validateAutoBrainResult,
  validateBrainResult,
  type BrainRequest,
} from '@/process/services/workbarn/updates/routing/brain';
import { dispatcherSettings } from '@/process/services/workbarn/updates/routing/autoRules';
import { DEFAULT_AUTO_PROFILES } from '@/process/services/workbarn/updates/routing/autoProfiles';
import {
  codexChoices,
  codexMainModel,
  codexVersion,
  enforceCodexModel,
  isCodexBlocked,
  isCodexLegacy,
} from '@/process/services/workbarn/updates/routing/codexPolicy';

const CATALOG = [
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.1-terra',
  'gpt-6.1-sol',
  'gpt-6-astra',
  'gpt-6-luna',
  'gpt-5.6-luna',
];
const choices = CATALOG.map((value) => ({ value }));
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];

const autoRequest = (current?: { engine: string; model?: string }): BrainRequest => ({
  kind: 'auto',
  engine: current?.engine ?? 'claude',
  task: '写一份报告',
  models: [],
  efforts: [],
  current: { model: current?.model },
  candidates: [
    { brand: 'claude', models: [{ value: 'opus' }, { value: 'sonnet' }], efforts: EFFORTS },
    { brand: 'codex', models: choices, efforts: EFFORTS },
  ],
});

describe('temporary Codex model rule', () => {
  it('reads Codex versions and classifies models', () => {
    expect(codexVersion('gpt-6.1-sol')).toBe(6.1);
    expect(codexVersion('gpt-6-luna')).toBe(6);
    expect(codexVersion('opus')).toBeUndefined();
    expect(isCodexBlocked('gpt-6.2-sol')).toBe(true);
    expect(isCodexBlocked('gpt-6.2-astra')).toBe(false);
    expect(isCodexBlocked('gpt-6.1-sol')).toBe(false);
    expect(isCodexLegacy('gpt-6-astra')).toBe(true);
    expect(isCodexLegacy('gpt-5.6-luna')).toBe(true);
    expect(isCodexLegacy('gpt-6.1-terra')).toBe(false);
    expect(codexChoices(choices).map((row) => row.value)).not.toContain('gpt-6.2-sol');
    expect(codexChoices(choices).map((row) => row.value)).toContain('gpt-6.2-astra');
  });

  it('replaces blocked models, and legacy models unless the work is trivial', () => {
    expect(enforceCodexModel('gpt-6.2-sol', 'trivial', CATALOG)).toBe('gpt-6.1-sol');
    expect(enforceCodexModel('gpt-6-luna', 'trivial', CATALOG)).toBe('gpt-6-luna');
    expect(enforceCodexModel('gpt-6-luna', 'simple', CATALOG)).toBe('gpt-6.1-sol');
    expect(enforceCodexModel('gpt-6.2-astra', 'complex', CATALOG)).toBe('gpt-6.2-astra');
    expect(enforceCodexModel('gpt-6.1-terra', 'complex', CATALOG)).toBe('gpt-6.1-terra');
    // Keeping a blocked current model is not allowed either.
    expect(enforceCodexModel(undefined, 'moderate', CATALOG, 'gpt-6.2-sol')).toBe('gpt-6.1-sol');
    expect(enforceCodexModel(undefined, 'moderate', CATALOG, 'gpt-6.1-sol')).toBeUndefined();
    expect(codexMainModel(['gpt-6.2-sol', 'gpt-6.1-terra'])).toBe('gpt-6.1-terra');
  });

  it('never offers blocked models to the brain and corrects its answer', () => {
    const input = JSON.parse(brainInput(autoRequest())) as {
      candidates: Array<{ brand: string; models: Array<{ value: string }> }>;
    };
    const codex = input.candidates.find((row) => row.brand === 'codex');
    expect(codex?.models.map((row) => row.value)).not.toContain('gpt-6.2-sol');
    expect(
      validateAutoBrainResult(
        { brand: 'codex', model: 'gpt-6-luna', effort: 'low', complexity: 'complex' },
        autoRequest()
      )
    ).toMatchObject({ model: 'gpt-6.1-sol', complexity: 'complex' });
    expect(
      validateAutoBrainResult(
        { brand: 'codex', model: 'gpt-6-luna', effort: 'low', complexity: 'trivial' },
        autoRequest()
      )
    ).toMatchObject({ model: 'gpt-6-luna' });
    expect(
      validateAutoBrainResult(
        { brand: 'codex', model: '', effort: 'high', complexity: 'moderate' },
        autoRequest({ engine: 'codex', model: 'gpt-6.2-sol' })
      )
    ).toMatchObject({ model: 'gpt-6.1-sol' });
    expect(AUTO_BRAIN_SCHEMA.required).toContain('complexity');
  });

  it('applies the rule to the allocation brain for Codex tasks', () => {
    const request: BrainRequest = {
      kind: 'team-member',
      engine: 'codex',
      task: 'x',
      models: choices,
      efforts: EFFORTS,
    };
    expect(validateBrainResult({ model: 'gpt-6.2-sol', effort: 'high', complexity: 'complex' }, request).model).toBe(
      'gpt-6.1-sol'
    );
    expect(validateBrainResult({ model: 'gpt-6-luna', effort: 'low', complexity: 'trivial' }, request).model).toBe(
      'gpt-6-luna'
    );
  });

  it('uses the main model for a Codex dispatcher and keeps the writing split in the prompt and profiles', () => {
    expect(dispatcherSettings('codex', choices)).toEqual({ model: 'gpt-6.1-sol', effort: 'high' });
    expect(AUTO_BRAIN_SYSTEM_PROMPT).toMatch(/Writing split/);
    expect(DEFAULT_AUTO_PROFILES.brands.codex.strengths.join(' ')).toMatch(/dedicated writing/);
    expect(DEFAULT_AUTO_PROFILES.brands.codex.tiers.strong).not.toContain('gpt-6.2-sol');
  });
});
