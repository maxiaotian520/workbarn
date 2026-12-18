import { describe, expect, it } from 'vitest';
import {
  AUTO_BRAIN_SYSTEM_PROMPT,
  BRAIN_SYSTEM_PROMPT,
  CHECK_TIER_TEXT,
  capAutoEffort,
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
    expect(capAutoEffort('xhigh', ['low', 'medium', 'high', 'xhigh'])).toBe('high');
    expect(capAutoEffort('max', ['low', 'medium', 'max'])).toBe('medium');
    expect(capAutoEffort('ultracode', ['ultracode'])).toBeUndefined();
    expect(capAutoEffort('medium', ['low', 'medium', 'high'])).toBe('medium');
    expect(capAutoEffort(undefined, ['low'])).toBeUndefined();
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

  it('caps every automatic choice at high, whatever is allocated (weekly maintenance 2026-12-14)', () => {
    for (const kind of ['chat', 'team-member', 'team-lead'] as const)
      for (const effort of ['xhigh', 'max', 'ultra'])
        expect(
          validateBrainResult(
            { model: 'gpt-6.1-sol', effort, complexity: 'critical', reason: '数据迁移' },
            codexRoutine({ kind })
          )
        ).toMatchObject({ effort: 'high' });
    expect(BRAIN_SYSTEM_PROMPT).toMatch(/Never choose xhigh, max, ultra, ultracode or persistent/);
    expect(BRAIN_SYSTEM_PROMPT).not.toMatch(/critical -> strongest model \+ xhigh/);
  });

  it('sends scheduled recaps to the standard model at medium, and long-document work to Codex', () => {
    expect(CHECK_TIER_TEXT).toMatch(/Scheduled reviews and recaps .*sonnet, medium/);
    expect(AUTO_BRAIN_SYSTEM_PROMPT).toMatch(
      /translating an existing long document or PDF, a test checklist, a handover note/
    );
  });
});
