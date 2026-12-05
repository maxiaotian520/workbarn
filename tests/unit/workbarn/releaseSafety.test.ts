import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  releaseManifest,
  selectionDigest,
  verifyRelease,
  changedSinceSnapshot,
  backupDatabase,
} from '@/process/services/workbarn/releaseSafety';
import { WorkbarnService } from '@/process/services/workbarn';
import { runCommand } from '@/process/services/workbarn/processTools';
import type { UpdateFeature } from '@/common/platformTypes';
const feature: UpdateFeature = {
  id: 'fixture',
  source: 'workbarn',
  commit: 'a'.repeat(40),
  title: 'fixture',
  url: '',
  detail: '',
  kind: 'replacement',
  decision: 'accept',
  replaces: ['Old workflow', 'Old storage'],
  risks: [],
  plan: 'Preserve chats and replace the two named paths',
  tests: ['Preserve existing chats'],
  analysed: true,
  replacementApproved: true,
};
async function candidate() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-release-'));
  const release = path.join(root, 'releases', 'test');
  fs.mkdirSync(release, { recursive: true });
  fs.writeFileSync(path.join(release, 'Workbarn.exe'), 'fixture-only');
  fs.writeFileSync(path.join(release, 'validation.json'), JSON.stringify({ passed: true }));
  const seal = path.join(root, 'receipt.json');
  fs.writeFileSync(
    seal,
    JSON.stringify({ selection: selectionDigest([feature]), files: await releaseManifest(release) })
  );
  return { root, release, seal };
}
describe('release activation integrity', () => {
  it('accepts unchanged validated contents and approved plans', async () => {
    const { release, seal } = await candidate();
    await expect(verifyRelease(release, seal, [feature])).resolves.toBeUndefined();
  });
  it('refuses changed binaries, added files and changed approval plans', async () => {
    const { release, seal } = await candidate();
    fs.writeFileSync(path.join(release, 'Workbarn.exe'), 'changed');
    await expect(verifyRelease(release, seal, [feature])).rejects.toThrow('files changed');
    const second = await candidate();
    fs.writeFileSync(path.join(second.release, 'injected.js'), 'x');
    await expect(verifyRelease(second.release, second.seal, [feature])).rejects.toThrow('files changed');
    const third = await candidate();
    await expect(
      verifyRelease(third.release, third.seal, [{ ...feature, replaces: ['Different old feature'] }])
    ).rejects.toThrow('plans changed');
  });
  it('refuses an unsuccessful validation receipt', async () => {
    const { release, seal } = await candidate();
    fs.writeFileSync(path.join(release, 'validation.json'), '{"passed":false}');
    await expect(verifyRelease(release, seal, [feature])).rejects.toThrow('validation');
  });
  it('reports hashing progress up to the full file count', async () => {
    const { release, seal } = await candidate();
    for (let index = 0; index < 4100; index++) fs.writeFileSync(path.join(release, `f${index}.txt`), String(index));
    fs.writeFileSync(
      seal,
      JSON.stringify({ selection: selectionDigest([feature]), files: await releaseManifest(release) })
    );
    const reports: [number, number][] = [];
    await verifyRelease(release, seal, [feature], (hashed, total) => reports.push([hashed, total]));
    expect(reports).toEqual([
      [2000, 4102],
      [4000, 4102],
      [4102, 4102],
    ]);
  });
});
describe('activation command timeouts', () => {
  const node = process.execPath;
  it('keeps a slow command alive while it keeps printing progress', async () => {
    const script =
      'let n=0;const t=setInterval(()=>{console.log(n);if(++n===6){clearInterval(t);console.log("done")}},100)';
    await expect(
      runCommand(node, ['-e', script], os.tmpdir(), { timeout: 10_000, idleTimeout: 400 })
    ).resolves.toContain('done');
  });
  it('stops a command that goes silent longer than the idle limit', async () => {
    const started = Date.now();
    await expect(
      runCommand(node, ['-e', 'setTimeout(()=>{},10000)'], os.tmpdir(), { timeout: 10_000, idleTimeout: 300 })
    ).rejects.toThrow('stalled without output');
    expect(Date.now() - started).toBeLessThan(5000);
  });
  it('still enforces the total limit for a command that never stops printing', async () => {
    await expect(
      runCommand(node, ['-e', 'setInterval(()=>console.log("."),50)'], os.tmpdir(), {
        timeout: 600,
        idleTimeout: 300,
      })
    ).rejects.toThrow('timed out');
  });
});
describe('durable update jobs and per-replacement approval', () => {
  it('refuses accepting replacements without every individual confirmation', async () => {
    const { root } = await candidate();
    const service = new WorkbarnService(root);
    await service.store.mutate((state) => {
      state.features = [{ ...feature, decision: 'pending', replacementApproved: false }];
    });
    await expect(
      service.request('decide', { id: feature.id, decision: 'accept', approvedReplacements: ['Old workflow'] })
    ).rejects.toThrow('each listed replacement');
    expect(service.store.read().features[0].decision).toBe('pending');
    await service.request('decide', { id: feature.id, decision: 'accept', approvedReplacements: feature.replaces });
    expect(service.store.read().features[0].replacementApproved).toBe(true);
  });
  it('recovers a stale job after a worker died and preserves a running worker lock', async () => {
    const { root } = await candidate();
    const service = new WorkbarnService(root);
    await service.store.mutate((state) => {
      state.busy = 'build';
      state.busySince = Date.now() - 60000;
    });
    fs.writeFileSync(path.join(service.store.root, 'job.lock'), '2147483647');
    await service.recoverJob();
    expect(service.store.read().busy).toBe(null);
    expect(service.store.read().progress).toContain('interrupted');
    await service.store.mutate((state) => {
      state.busy = 'live';
    });
    fs.writeFileSync(path.join(service.store.root, 'job.lock'), String(process.pid));
    await service.recoverJob();
    expect(service.store.read().busy).toBe('live');
  });
});

describe('staged activation and rollback decisions', () => {
  it('writes a candidate pointer only after validation and records rollback data separately', async () => {
    const { root, release, seal } = await candidate();
    const service = new WorkbarnService(root);
    const original = path.join(root, 'releases/initial');
    fs.mkdirSync(original, { recursive: true });
    fs.writeFileSync(path.join(original, 'Workbarn.exe'), 'original-only');
    const safeSeal = path.join(root, '.updates/reports/run/release-seal.json');
    fs.mkdirSync(path.dirname(safeSeal), { recursive: true });
    fs.copyFileSync(seal, safeSeal);
    await service.store.mutate((state) => {
      state.features = [{ ...feature }];
      state.runs = [
        {
          id: 'run',
          status: 'ready',
          featureIds: [feature.id],
          approvedReplacements: feature.replaces,
          workspace: path.join(root, '.updates/workspaces/run'),
          release,
          report: 'validated fixture',
          createdAt: new Date().toISOString(),
          error: null,
          changedFiles: ['fixture.ts'],
          seal: safeSeal,
        },
      ];
    });
    await service.integration.activate('run');
    expect(JSON.parse(fs.readFileSync(path.join(root, 'current-release.json'), 'utf8')).path).toBe(release);
    expect(service.store.read().features[0].appliedIn).toBe('run');
    await service.integration.rollback();
    const pointer = JSON.parse(fs.readFileSync(path.join(root, 'current-release.json'), 'utf8'));
    expect(pointer.path).toBe(original);
    expect(fs.existsSync(path.join(pointer.restoreFrom, 'backup.json'))).toBe(true);
    expect(service.store.read().features[0].appliedIn).toBeUndefined();
    expect(fs.readFileSync(path.join(release, 'Workbarn.exe'), 'utf8')).toBe('fixture-only');
  });
  it('refuses activation after a user discards an accepted feature', async () => {
    const { root, release, seal } = await candidate();
    const service = new WorkbarnService(root);
    await service.store.mutate((state) => {
      state.features = [{ ...feature, decision: 'reject' }];
      state.runs = [
        {
          id: 'revoked',
          status: 'ready',
          featureIds: [feature.id],
          approvedReplacements: feature.replaces,
          workspace: root,
          release,
          report: '',
          createdAt: '',
          error: null,
          changedFiles: [],
          seal,
        },
      ];
    });
    await expect(service.integration.activate('revoked')).rejects.toThrow('accepted');
    expect(fs.existsSync(path.join(root, 'current-release.json'))).toBe(false);
  });
});

describe('successive upstream integration', () => {
  it('does not count inherited Core edits as a newly implemented change', async () => {
    const { root } = await candidate();
    const file = path.join(root, 'previous-feature.rs');
    fs.writeFileSync(file, 'already approved');
    const snapshot = new Map(Object.entries(await releaseManifest(root)));
    expect(changedSinceSnapshot(root, ['previous-feature.rs'], snapshot)).toEqual([]);
    fs.writeFileSync(path.join(root, 'new-feature.rs'), 'new');
    expect(changedSinceSnapshot(root, ['previous-feature.rs', 'new-feature.rs'], snapshot)).toEqual(['new-feature.rs']);
    fs.unlinkSync(file);
    expect(changedSinceSnapshot(root, ['previous-feature.rs'], snapshot)).toEqual(['previous-feature.rs']);
  });
});

describe('backing up a database that is in use', () => {
  it('copies the rest in one step after the first, so a running Workbarn cannot restart the copy forever', async () => {
    const calls: unknown[][] = [];
    const close = vi.fn();
    vi.doMock('better-sqlite3', () => ({
      default: class {
        constructor(file: string, options: unknown) {
          calls.push(['open', file, options]);
        }
        // SQLite restarts an online backup when another process writes between two steps: the step after the first
        // must take everything that is left (here a database the size of Workbarn's backend, about 180000 pages).
        backup(
          target: string,
          options: { progress: (state: { totalPages: number; remainingPages: number }) => number }
        ) {
          calls.push(['backup', target, options.progress({ totalPages: 180_000, remainingPages: 179_900 })]);
          return Promise.resolve();
        }
        close = close;
      },
    }));
    try {
      await backupDatabase('live.db', 'copy.db');
    } finally {
      vi.doUnmock('better-sqlite3');
    }
    expect(calls[0]).toEqual(['open', 'live.db', { readonly: true, fileMustExist: true }]);
    expect(calls[1].slice(0, 2)).toEqual(['backup', 'copy.db']);
    expect(calls[1][2]).toBeGreaterThan(180_000);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
