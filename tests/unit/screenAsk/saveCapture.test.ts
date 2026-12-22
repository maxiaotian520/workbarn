import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureName, saveCapture } from '@process/screenAsk/saveCapture';

const AT = new Date(2026, 0, 5, 7, 8, 9);
let folder: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-save-capture-'));
});

afterEach(() => {
  fs.rmSync(folder, { recursive: true, force: true });
});

describe('saving a screenshot file', () => {
  it('names the file after the local time', () => {
    expect(captureName(AT)).toBe('Screenshot 2026-01-05 070809');
  });

  it('never overwrites a file: two in the same second get different names', async () => {
    const first = await saveCapture(folder, Buffer.from('one'), AT);
    const second = await saveCapture(folder, Buffer.from('two'), AT);
    expect(path.basename(first)).toBe('Screenshot 2026-01-05 070809.png');
    expect(path.basename(second)).toBe('Screenshot 2026-01-05 070809 (2).png');
    expect(fs.readFileSync(first, 'utf8')).toBe('one');
    expect(fs.readFileSync(second, 'utf8')).toBe('two');
  });

  it('makes the folder when it is missing', async () => {
    const file = await saveCapture(path.join(folder, 'new'), Buffer.from('x'), AT);
    expect(fs.existsSync(file)).toBe(true);
  });
});
