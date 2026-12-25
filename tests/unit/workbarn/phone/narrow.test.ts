import { describe, expect, it } from 'vitest';
import { narrow } from '../../../../connectors/paseo/narrow.mjs';

const wide = '| A | B | C |\n|:--|---|--:|\n| **x** | a \\| b |  |';

describe('narrow', () => {
  it('turns tables of three or more columns into lists and leaves the rest', () => {
    expect(narrow(`Look\n${wide}\nafter`)).toBe('Look\n\n- **x**\n  - B：a | b\n\nafter');
    for (const same of ['| A | B |\n|---|---|\n| 1 | 2 |', `\`\`\`\n${wide}\n\`\`\``, 'a | b || c', '| not a table |'])
      expect(narrow(same)).toBe(same);
  });

  it('only ever adds to what it gave while the text was still growing', () => {
    const full = `One | two\n\n${wide}\n| y | 2 | 3 |\n\nText\n\n| K | V |\n|---|---|\n| 1 | 2 |\n\nEnd`;
    let given = '';
    for (let length = 1; length <= full.length; length += 1) {
      const now = narrow(full.slice(0, length), false);
      expect(now.startsWith(given)).toBe(true);
      given = now;
    }
    expect(narrow(full).startsWith(given)).toBe(true);
  });
});
