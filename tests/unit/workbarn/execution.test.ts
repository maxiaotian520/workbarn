import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { executionSelection, type UpdateFeature } from '@/common/platformTypes';
import { createProject } from '@/process/services/workbarn/memory/projects';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import { SelfImprovement } from '@/process/services/workbarn/improvement/SelfImprovement';
import { StateStore } from '@/process/services/workbarn/stateStore';
import { assertEditableChanges, structuredCli } from '@/process/services/workbarn/improvement/patches';
import { IntegrationService } from '@/process/services/workbarn/IntegrationService';
import type { TaskRouter } from '@/process/services/workbarn/updates/routing/TaskRouter';
import { selectionDigest } from '@/process/services/workbarn/releaseSafety';
const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('@/process/services/workbarn/processTools', async (original) => ({
  ...(await original<object>()),
  runCommand: mocks.run,
}));
function fixture(): string {
  const base = path.join(process.cwd(), 'reports/project-controls');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, 'test-'));
}
afterEach(() => vi.restoreAllMocks());
describe('direct CLI edits for self-improvement', () => {
  const service = (dir: string): IntegrationService =>
    new IntegrationService(
      dir,
      { root: dir, read: () => ({ settings: { engine: 'codex' } }) } as unknown as StateStore,
      undefined,
      {} as TaskRouter
    );
  type Agent = (...args: unknown[]) => Promise<string>;
  it('lets Claude edit only with file tools: no shell, MCP or hooks', async () => {
    mocks.run.mockResolvedValueOnce(JSON.stringify({ result: 'changed two files' }));
    const dir = fixture();
    const agent = (service(dir) as unknown as { agent: Agent }).agent.bind(service(dir));
    const summary = await agent(
      'do it',
      dir,
      path.join(dir, 'out.txt'),
      false,
      {},
      { model: 'sonnet', effort: 'low' },
      'claude'
    );
    expect(summary).toBe('changed two files');
    const [command, args, cwd, options] = mocks.run.mock.calls.at(-1)!;
    expect(String(command)).toMatch(/claude/i);
    expect(cwd).toBe(dir);
    expect(args).toEqual(
      expect.arrayContaining([
        '--permission-mode',
        'acceptEdits',
        '--strict-mcp-config',
        '--model',
        'sonnet',
        '--effort',
        'low',
      ])
    );
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,Edit,Write');
    expect(args.join(' ')).not.toMatch(/Bash|bypassPermissions|json-schema/);
    expect(options.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
  });
  it('lets Codex edit inside its workspace-write sandbox with the chosen model and effort', async () => {
    mocks.run.mockImplementationOnce(async (_: string, args: string[]) => {
      fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], 'done');
      return '';
    });
    const dir = fixture();
    const agent = (service(dir) as unknown as { agent: Agent }).agent.bind(service(dir));
    await agent('do it', dir, path.join(dir, 'out.txt'), false, {}, { model: 'gpt-5.6-luna', effort: 'low' }, 'codex');
    expect(mocks.run.mock.calls.at(-1)?.[1]).toEqual(
      expect.arrayContaining([
        '--sandbox',
        'workspace-write',
        '--model',
        'gpt-5.6-luna',
        'model_reasoning_effort="low"',
      ])
    );
  });
  it('re-checks every directly edited file against the patch rules', () => {
    const dir = fixture();
    expect(() =>
      assertEditableChanges(dir, ['packages/desktop/src/renderer/pages/x.tsx', 'tests/unit/x.test.ts', 'docs/a.md'])
    ).not.toThrow();
    expect(() => assertEditableChanges(dir, ['scripts/workbarn/Install-Candidate.ps1'])).toThrow(/governance/);
    expect(() =>
      assertEditableChanges(dir, ['packages/desktop/src/process/services/workbarn/IntegrationService.ts'])
    ).toThrow(/governance/);
    expect(() => assertEditableChanges(dir, ['package.json'])).toThrow(/Unsupported/);
    expect(() => assertEditableChanges(dir, ['packages/desktop/src/../../x.ts'])).toThrow(/outside/);
    expect(() => assertEditableChanges(dir, ['packages/desktop/src/node_modules/x.js'])).toThrow(/outside/);
  });
});
describe('per-task execution', () => {
  it('rejects unsupported efforts before launching a CLI', async () => {
    await expect(structuredCli('claude', 'test', {}, '.', 'ignored', '.', 'opus', 'ultra')).rejects.toThrow('effort');
  });
  it('keeps default model and effort unpinned', () => {
    expect(executionSelection('claude', {})).toEqual({ model: undefined, effort: undefined });
  });
  it('does not accept control characters in a model', () => {
    expect(() => executionSelection('codex', { model: 'gpt\nsecret' })).toThrow();
  });
  it('passes the exact Claude model and effort as separate arguments', async () => {
    mocks.run.mockResolvedValueOnce(JSON.stringify({ structured_output: { ok: true } }));
    const dir = fixture();
    await structuredCli('claude', 'request', {}, dir, path.join(dir, 'plan.json'), dir, 'sonnet', 'high');
    expect(mocks.run.mock.calls.at(-1)?.[1]).toEqual(expect.arrayContaining(['--model', 'sonnet', '--effort', 'high']));
  });
  it('passes Codex reasoning effort as a TOML string without changing user config', async () => {
    mocks.run.mockImplementationOnce(async (_: string, args: string[]) => {
      fs.writeFileSync(args[args.indexOf('--output-last-message') + 1], '{}');
      return '';
    });
    const dir = fixture();
    await structuredCli('codex', 'request', {}, dir, path.join(dir, 'plan.json'), dir, 'gpt-5.6-sol', 'xhigh');
    expect(mocks.run.mock.calls.at(-1)?.[1]).toEqual(
      expect.arrayContaining(['--ignore-user-config', '--model', 'gpt-5.6-sol', 'model_reasoning_effort="xhigh"'])
    );
  });
  it('persists task choices in the proposal and durable handoff', async () => {
    const dir = fixture(),
      memory = new MemoryStore(dir),
      state = new StateStore(path.join(dir, 'state'));
    try {
      const service = new SelfImprovement(dir, memory, state);
      await memory.register(dir);
      const task = await service.propose({
        request: 'integrate one module',
        engine: 'claude',
        model: 'sonnet',
        effort: 'high',
        plan: 'adapt one module',
        tests: ['existing paths still work'],
        replaces: [],
      });
      expect(state.read().features[0]).toMatchObject({
        implementationEngine: 'claude',
        implementationModel: 'sonnet',
        implementationEffort: 'high',
        decision: 'pending',
      });
      expect(JSON.parse(fs.readFileSync(path.join(service.directory, task.id, 'handoff.json'), 'utf8'))).toMatchObject({
        model: 'sonnet',
        effort: 'high',
      });
    } finally {
      memory.close();
    }
  });
  it('creates a queued task with the chosen model before dispatch', async () => {
    const dir = fixture(),
      memory = new MemoryStore(dir),
      service = new SelfImprovement(dir, memory, new StateStore(path.join(dir, 'state')));
    vi.spyOn(service, 'start').mockImplementation((id) => service.task(id));
    try {
      const task = await service.create('add module', 'codex', undefined, { model: 'gpt-5.6-sol', effort: 'high' });
      expect(service.task(task.id)).toMatchObject({ model: 'gpt-5.6-sol', effort: 'high', status: 'queued' });
    } finally {
      memory.close();
    }
  });
  it('includes execution changes in activation integrity without invalidating legacy receipts', () => {
    const feature = {
      id: 'one',
      commit: 'abc',
      plan: 'plan',
      tests: ['test'],
      replaces: [],
      replacementApproved: false,
    } as unknown as UpdateFeature;
    const legacy = createHash('sha256')
      .update(
        JSON.stringify([
          { id: 'one', commit: 'abc', plan: 'plan', tests: ['test'], replaces: [], replacementApproved: false },
        ])
      )
      .digest('hex');
    expect(selectionDigest([feature])).toBe(legacy);
    expect(selectionDigest([{ ...feature, implementationEffort: 'high' }])).not.toBe(legacy);
  });
});
describe('explicit project creation and existing sources', () => {
  it.each(['../escape', '..', 'CON', 'NUL.txt', 'bad|name', 'trailing.', 'a/b', ''])(
    'rejects unsafe folder name %s',
    async (name) => {
      const dir = fixture(),
        memory = new MemoryStore(dir);
      try {
        await expect(createProject(memory, dir, { mode: 'new', name }, (p) => p)).rejects.toThrow();
      } finally {
        memory.close();
      }
    }
  );
  it('creates a visible empty project and reopens the same scope without overwriting files', async () => {
    const dir = fixture(),
      memory = new MemoryStore(dir);
    try {
      const project = await createProject(memory, dir, { mode: 'new', name: 'module-project' }, (p) => p);
      fs.writeFileSync(path.join(project.workspace, 'CLAUDE.md'), 'existing rules');
      const reopened = await createProject(memory, dir, { mode: 'existing', root: project.workspace }, (p) => p);
      expect(reopened).toMatchObject({ id: project.id, sidebar: true });
      expect(fs.readFileSync(path.join(project.workspace, 'CLAUDE.md'), 'utf8')).toBe('existing rules');
    } finally {
      memory.close();
    }
  });
  it('refuses an existing project which has not been selected in the native picker', async () => {
    const dir = fixture(),
      memory = new MemoryStore(dir);
    try {
      await expect(
        createProject(memory, dir, { mode: 'existing', root: dir }, () => {
          throw Error('not selected');
        })
      ).rejects.toThrow('not selected');
    } finally {
      memory.close();
    }
  });
  it('does not overwrite an existing folder through the new-folder mode', async () => {
    const dir = fixture(),
      memory = new MemoryStore(dir);
    fs.mkdirSync(path.join(dir, 'existing'));
    try {
      await expect(createProject(memory, dir, { mode: 'new', name: 'existing' }, (p) => p)).rejects.toThrow(
        'already exists'
      );
    } finally {
      memory.close();
    }
  });
  it('hides a project without removing its memory or source folder', async () => {
    const dir = fixture(),
      memory = new MemoryStore(dir);
    try {
      const project = await createProject(memory, dir, { mode: 'new', name: 'keep' }, (p) => p);
      await memory.remember(project.id, { title: 'fact', text: 'retained', kind: 'fact' });
      await memory.register(project.workspace, { sidebar: false });
      expect(memory.project(project.id).sidebar).toBe(false);
      expect(memory.entries(project.id)).toHaveLength(1);
    } finally {
      memory.close();
    }
  });
});
