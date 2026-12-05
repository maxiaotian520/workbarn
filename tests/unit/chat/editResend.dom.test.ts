import { afterEach, describe, expect, it, vi } from 'vitest';
import { stripWorkbarnContext } from '@/common/platformTypes';
import {
  addEditedTurn,
  buildEditedInput,
  buildTranscriptHint,
  EDITED_TURNS_CHANGED_EVENT,
  isInEditedTurn,
  readEditedTurns,
  REPLACE_LATEST_HINT,
} from '@/renderer/hooks/editResend/editedTurns';

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('edited turns', () => {
  it('records replaced turns per conversation and notifies listeners', () => {
    const listener = vi.fn();
    window.addEventListener(EDITED_TURNS_CHANGED_EVENT, listener);
    addEditedTurn('c1', { from: 100, until: 200 });
    addEditedTurn('c1', { from: 300, until: 400 });
    window.removeEventListener(EDITED_TURNS_CHANGED_EVENT, listener);
    expect(readEditedTurns('c1')).toEqual([
      { from: 100, until: 200 },
      { from: 300, until: 400 },
    ]);
    expect(readEditedTurns('c2')).toEqual([]);
    expect((listener.mock.calls[0][0] as CustomEvent).detail).toBe('c1');
  });
  it('hides messages inside a replaced turn only', () => {
    const turns = [{ from: 100, until: 200 }];
    expect(isInEditedTurn(100, turns)).toBe(true);
    expect(isInEditedTurn(199, turns)).toBe(true);
    expect(isInEditedTurn(200, turns)).toBe(false);
    expect(isInEditedTurn(99, turns)).toBe(false);
    expect(isInEditedTurn(undefined, turns)).toBe(false);
  });
  it('ignores corrupt storage', () => {
    localStorage.setItem('workbarn.editedTurns.c1', '{bad');
    expect(readEditedTurns('c1')).toEqual([]);
    localStorage.setItem('workbarn.editedTurns.c1', JSON.stringify([{ from: 'x' }, { from: 1, until: 2 }]));
    expect(readEditedTurns('c1')).toEqual([{ from: 1, until: 2 }]);
  });
});

describe('edited input', () => {
  it('shows only the edited prompt while the CLI still receives the hint', () => {
    const input = buildEditedInput('请改成三步', REPLACE_LATEST_HINT);
    expect(input).toContain(REPLACE_LATEST_HINT);
    expect(stripWorkbarnContext(input)).toBe('请改成三步');
    // The desktop transport later appends the project-memory block; both stay hidden.
    expect(
      stripWorkbarnContext(
        buildEditedInput('改一下', 'hint') +
          '\n\n<!--workbarn-project-memory:v1-->\nmemory\n<!--/workbarn-project-memory:v1-->'
      )
    ).toBe('改一下');
  });
  it('keeps the most recent earlier turns within the limit', () => {
    const hint = buildTranscriptHint(
      [
        { role: 'user', text: 'old question '.repeat(20) },
        { role: 'assistant', text: 'old answer' },
        { role: 'user', text: 'recent question' },
      ],
      60
    );
    expect(hint).toContain('Assistant: old answer');
    expect(hint).toContain('User: recent question');
    expect(hint).not.toContain('old question');
    expect(buildTranscriptHint([])).toContain('(no earlier messages)');
  });
});
