import { describe, expect, it } from 'vitest';
import {
  AUTO_BRAIN_SYSTEM_PROMPT,
  BRAIN_SYSTEM_PROMPT,
  CHECK_TIER_TEXT,
  capRoutineEffort,
  validateBrainResult,
  type BrainRequest,
} from '@/process/services/workbarn/updates/routing/brain';

const codexRoutine = (overrides: Partial<BrainRequest> = {}): BrainRequest => ({
  kind: 'routine',
  engine: 'codex',
  role: 'daily-stock-check',
  task: 'Check whether the watched model is back in stock and report only changes.',
  models: [{ value: 'gpt-6.1-sol' }, { value: 'gpt-6.1-terra' }],
  efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  current: { model: 'gpt-6.1-sol', effort: 'medium' },
  ...overrides,
});

describe('light work by what the run asks for (weekly maintenance 2026-12-06)', () => {
  it('tells both brains: checks default to medium, reminders and progress questions to the standard model at low', () => {
    expect(CHECK_TIER_TEXT).toMatch(/default to medium effort/);
    expect(CHECK_TIER_TEXT).toMatch(/never xhigh or above/);
    expect(CHECK_TIER_TEXT).toMatch(/sonnet, low/);
    expect(CHECK_TIER_TEXT).toMatch(/not by how hard the conversation was before/);
    expect(BRAIN_SYSTEM_PROMPT).toContain(CHECK_TIER_TEXT);
    expect(AUTO_BRAIN_SYSTEM_PROMPT).toContain(CHECK_TIER_TEXT);
  });

  it('caps a recurring job above high to high, or medium when high is not offered', () => {
    expect(capRoutineEffort('xhigh', ['low', 'medium', 'high', 'xhigh'])).toBe('high');
    expect(capRoutineEffort('max', ['low', 'medium', 'max'])).toBe('medium');
    expect(capRoutineEffort('ultracode', ['ultracode'])).toBeUndefined();
    expect(capRoutineEffort('medium', ['low', 'medium', 'high'])).toBe('medium');
    expect(capRoutineEffort(undefined, ['low'])).toBeUndefined();
  });

  it('never lets the brain give a routine job xhigh or max', () => {
    for (const effort of ['xhigh', 'max', 'ultra'])
      expect(
        validateBrainResult(
          { model: 'gpt-6.1-sol', effort, complexity: 'complex', reason: '多来源核对' },
          codexRoutine()
        )
      ).toMatchObject({ model: 'gpt-6.1-sol', effort: 'high' });
    expect(
      validateBrainResult(
        { model: 'gpt-6.1-sol', effort: 'medium', complexity: 'simple', reason: '例行检查' },
        codexRoutine()
      )
    ).toMatchObject({ effort: 'medium' });
  });

  it('leaves other kinds alone (a critical chat may still use xhigh)', () => {
    expect(
      validateBrainResult(
        { model: 'gpt-6.1-sol', effort: 'xhigh', complexity: 'critical', reason: '数据迁移' },
        codexRoutine({ kind: 'chat' })
      )
    ).toMatchObject({ effort: 'xhigh' });
  });
});
