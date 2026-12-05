import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inside } from '@/process/services/workbarn/processTools';
import { readWorkspaceFile } from '@/process/services/workbarn/workspace';
describe('selected workspace boundaries', () => {
  it('rejects traversal outside the selected workspace', () => {
    expect(() => inside('D:/workspace', 'D:/outside/secrets')).toThrow(/outside/);
  });
  it('reads a selected file and rejects a parent traversal', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-workspace-'));
    fs.writeFileSync(path.join(root, 'note.txt'), 'local note');
    expect(readWorkspaceFile(root, 'note.txt')).toBe('local note');
    expect(() => readWorkspaceFile(root, '../secret.txt')).toThrow();
  });
});
