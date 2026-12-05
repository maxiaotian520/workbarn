import { describe, expect, it } from 'vitest';
import { redact } from '@process/services/workbarn/memory/io';

describe('redact', () => {
  it('hides the login part of a URL wherever it appears', () => {
    expect(redact('see https://user:pw@host/x and a-postgres://u:p@db')).toBe(
      'see https://[redacted]@host/x and a-postgres://[redacted]@db'
    );
    expect(redact('x@https://u:p@h')).toBe('x@https://[redacted]@h');
    expect(redact('https://host/path and mail me@host')).toBe('https://host/path and mail me@host');
  });

  it('handles a very long unbroken run of characters without blocking the process', () => {
    const run = 'a1B2'.repeat(150_000);
    const started = performance.now();
    expect(redact({ content: [{ output: `${run} https://u:p@h` }] })).toEqual({
      content: [{ output: `${run} https://[redacted]@h` }],
    });
    // The old pattern needed more than two minutes for this much text.
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
