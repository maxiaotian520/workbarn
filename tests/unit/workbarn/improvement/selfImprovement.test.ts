import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { SelfImprovement } from '@/process/services/workbarn/improvement/SelfImprovement';
import { applyGeneratedPatch, canDeleteSource } from '@/process/services/workbarn/improvement/patches';
import { StateStore } from '@/process/services/workbarn/stateStore';
import { validateSelection } from '@/process/services/workbarn/updatePolicy';

function root(): string {
  const base = path.join(process.cwd(), 'reports');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'improvement-unit-'));
}
describe('self-improvement handoff and approvals', () => {
  it('creates a reviewable proposal without approving a build', async () => {
    const dir = root(),
      memory = new MemoryStore(dir),
      state = new StateStore(path.join(dir, 'state'));
    await memory.register(dir);
    try {
      await new SelfImprovement(dir, memory, state).propose({
        request: 'improve search',
        engine: 'claude',
        title: 'Search',
        plan: 'Add a local index',
        risks: [],
        replaces: [],
        tests: ['Search returns the expected file'],
      });
      expect(state.read().features[0].decision).toBe('pending');
      expect(state.read().features[0].implementationEngine).toBe('claude');
    } finally {
      memory.close();
    }
  });
  it('preserves each replacement and refuses activation selection before human review', async () => {
    const dir = root(),
      memory = new MemoryStore(dir),
      state = new StateStore(path.join(dir, 'state'));
    await memory.register(dir);
    try {
      await new SelfImprovement(dir, memory, state).propose({
        request: 'replace shell',
        title: 'Shell',
        plan: 'Replace old command mode',
        risks: ['old command changes'],
        replaces: ['old shell'],
        tests: ['new shell and history work'],
      });
      expect(() => validateSelection(state.read().features, [state.read().features[0].id])).toThrow();
    } finally {
      memory.close();
    }
  });
  it('writes an agent-neutral handoff containing the request and next action', async () => {
    const dir = root(),
      memory = new MemoryStore(dir);
    await memory.register(dir);
    try {
      const service = new SelfImprovement(dir, memory, new StateStore(path.join(dir, 'state')));
      const task = await service.propose({
        request: 'keep the task across agents',
        title: 'task',
        plan: 'add tests',
        risks: [],
        replaces: [],
        tests: ['resume works'],
      });
      const handoff = JSON.parse(fs.readFileSync(path.join(service.directory, task.id, 'handoff.json'), 'utf8'));
      expect(handoff).toMatchObject({ request: 'keep the task across agents', phase: 'review' });
    } finally {
      memory.close();
    }
  });
  it('plans against the active source checkout and refuses an escaped checkout', async () => {
    const dir = root(),
      memory = new MemoryStore(dir),
      state = new StateStore(path.join(dir, 'state'));
    const source = path.join(dir, '.updates/workspaces/active');
    fs.mkdirSync(source, { recursive: true });
    const service = new SelfImprovement(dir, memory, state);
    try {
      expect(service.sourceRoot()).toBe(dir);
      await state.mutate((value) => {
        value.currentRelease = 'release';
        value.runs = [
          {
            id: 'active',
            status: 'active',
            featureIds: [],
            approvedReplacements: [],
            workspace: source,
            release: 'release',
            report: '',
            createdAt: '',
            error: null,
            changedFiles: [],
          },
        ];
      });
      expect(service.sourceRoot()).toBe(source);
      await state.mutate((value) => {
        value.runs[0].workspace = path.dirname(dir);
      });
      expect(() => service.sourceRoot()).toThrow('scope');
    } finally {
      memory.close();
    }
  });
  it('rejects a source path outside the isolated checkout', () => {
    const dir = root();
    expect(() =>
      applyGeneratedPatch(dir, { files: [{ path: '../active.ts', operation: 'write', content: 'bad' }] }, false)
    ).toThrow();
  });
  it('does not apply any file when a later file targets update governance', () => {
    const dir = root();
    expect(() =>
      applyGeneratedPatch(
        dir,
        {
          files: [
            { path: 'packages/desktop/src/renderer/new.ts', operation: 'write', content: 'ok' },
            {
              path: 'packages/desktop/src/process/services/workbarn/updatePolicy.ts',
              operation: 'write',
              content: 'bad',
            },
          ],
        },
        true
      )
    ).toThrow();
    expect(fs.existsSync(path.join(dir, 'packages/desktop/src/renderer/new.ts'))).toBe(false);
  });
  it('does not turn an accepted addition with an empty replacement list into deletion approval', () => {
    expect(canDeleteSource([{ replaces: [], replacementApproved: true }])).toBe(false);
  });
  it('requires every deletion selection to have individually reviewed replacements', () => {
    expect(canDeleteSource([{ replaces: ['old flow'], replacementApproved: true }])).toBe(true);
    expect(canDeleteSource([{ replaces: ['old flow'], replacementApproved: false }])).toBe(false);
    expect(
      canDeleteSource([
        { replaces: ['old flow'], replacementApproved: true },
        { replaces: [], replacementApproved: true },
      ])
    ).toBe(false);
  });
  it('refuses deletion without explicit replacement approval', () => {
    const dir = root();
    expect(() =>
      applyGeneratedPatch(
        dir,
        { files: [{ path: 'packages/desktop/src/renderer/old.ts', operation: 'delete', content: '' }] },
        false
      )
    ).toThrow('approval');
  });
  it('applies a validated relative source patch to the checkout only', () => {
    const dir = root();
    applyGeneratedPatch(
      dir,
      {
        summary: 'small change',
        files: [
          { path: 'packages/desktop/src/renderer/feature.ts', operation: 'write', content: 'export const value = 7;' },
        ],
      },
      false
    );
    expect(fs.readFileSync(path.join(dir, 'packages/desktop/src/renderer/feature.ts'), 'utf8')).toContain('value = 7');
  });
});
