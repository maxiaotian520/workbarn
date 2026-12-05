import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StateStore } from '@/process/services/workbarn/stateStore';
describe('desktop and scheduled-worker persistence', () => {
  it('preserves decisions across reopening and concurrent writers', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-state-'));
    const one = new StateStore(root);
    const two = new StateStore(root);
    await Promise.all([
      one.mutate((s) => {
        s.progress = 'kept';
      }),
      two.mutate((s) => {
        s.lastCheck = '2026-10-14T00:00:00Z';
      }),
    ]);
    const reopened = new StateStore(root).read();
    expect(reopened.progress).toBe('kept');
    expect(reopened.lastCheck).toBe('2026-10-14T00:00:00Z');
  });
  it('leaves the saved state intact when a rejected mutation throws', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-state-'));
    const store = new StateStore(root);
    await expect(
      store.mutate((s) => {
        s.progress = 'bad';
        throw Error('rejected');
      })
    ).rejects.toThrow('rejected');
    expect(store.read().progress).toBe('');
    expect(fs.existsSync(store.file + '.lock')).toBe(false);
  });
});
