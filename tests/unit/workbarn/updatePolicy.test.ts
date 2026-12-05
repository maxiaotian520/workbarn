import { describe, it, expect } from 'vitest';
import type { UpdateFeature, UpdateSettings } from '@/common/platformTypes';
import {
  applyAnalysis,
  nextWeeklyRun,
  validateSelection,
  validateSettings,
} from '@/process/services/workbarn/updatePolicy';
const settings: UpdateSettings = {
  enabled: true,
  weekday: 1,
  time: '10:00',
  timezone: 'America/Los_Angeles',
  engine: 'codex',
  analyseAutomatically: true,
};
const feature = (): UpdateFeature => ({
  id: 'one',
  source: 'workbarn',
  commit: 'abc',
  title: 'Feature',
  url: 'https://github.com/maxiaotian520/workbarn',
  detail: '',
  kind: 'addition',
  decision: 'accept',
  replaces: [],
  risks: [],
  plan: 'Add independently',
  tests: ['old behaviour retained'],
  analysed: true,
  replacementApproved: false,
});
describe('per-feature update approval', () => {
  it('blocks an unapproved replacement even when it was selected', () => {
    const item = feature();
    item.kind = 'replacement';
    item.replaces = ['Existing browser'];
    expect(() => validateSelection([item], ['one'])).toThrow(/replacement/);
  });
  it('allows a named replacement only with explicit per-feature approval', () => {
    const item = feature();
    item.kind = 'replacement';
    item.replaces = ['Existing browser'];
    item.replacementApproved = true;
    expect(validateSelection([item], ['one'])[0].id).toBe('one');
  });
  it('blocks unknown or unanalysed changes rather than assuming compatibility', () => {
    const item = feature();
    item.kind = 'unknown';
    item.analysed = false;
    expect(() => validateSelection([item], ['one'])).toThrow(/analysed/);
  });
  it('blocks empty and duplicate selections', () => {
    expect(() => validateSelection([feature()], [])).toThrow();
    expect(() => validateSelection([feature()], ['one', 'one'])).toThrow();
  });
  it('does not let analysis grant approval for a replacement', () => {
    const result = applyAnalysis([feature()], {
      features: [
        {
          id: 'one',
          kind: 'addition',
          replaces: ['Old route'],
          risks: [],
          tests: ['test'],
          plan: 'replace',
          detail: 'evidence',
        },
      ],
    });
    expect(result[0].decision).toBe('pending');
    expect(result[0].replacementApproved).toBe(false);
  });
  it('preserves discarded decisions when a compatibility analysis arrives', () => {
    const item = feature();
    item.decision = 'reject';
    const result = applyAnalysis([item], {
      features: [
        { id: 'one', kind: 'addition', replaces: [], risks: [], tests: ['test'], plan: 'add', detail: 'evidence' },
      ],
    });
    expect(result[0].decision).toBe('reject');
  });
  it('rejects invented feature identifiers in model output', () => {
    expect(() => applyAnalysis([feature()], { features: [{ id: 'invented', kind: 'addition' }] })).toThrow(
      /unknown feature/
    );
  });
});
describe('Los Angeles weekly schedule', () => {
  it('keeps 10:00 after spring daylight-saving starts', () => {
    expect(nextWeeklyRun(new Date('2026-03-06T18:00:00Z'), settings)).toBe('2026-03-09T17:00:00.000Z');
  });
  it('keeps 10:00 after autumn daylight-saving ends', () => {
    expect(nextWeeklyRun(new Date('2026-10-30T17:00:00Z'), settings)).toBe('2026-11-02T18:00:00.000Z');
  });
  it('rolls an already elapsed weekly slot to the following week', () => {
    expect(nextWeeklyRun(new Date('2026-10-19T18:00:00Z'), settings)).toBe('2026-10-26T17:00:00.000Z');
  });
  it('rejects malformed times and unsupported timezones', () => {
    expect(() => validateSettings({ ...settings, time: '25:00' })).toThrow();
    expect(() => validateSettings({ ...settings, timezone: 'UTC' })).toThrow();
  });
});
