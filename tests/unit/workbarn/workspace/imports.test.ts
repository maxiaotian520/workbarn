import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '@/process/services/workbarn/memory/MemoryStore';
import {
  claudeRoots,
  developmentSources,
  importDevelopmentMemory,
} from '@/process/services/workbarn/workspace/legacyMemory';
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
async function fixture(): Promise<{
  root: string;
  workspace: string;
  home: string;
  store: MemoryStore;
  project: Awaited<ReturnType<MemoryStore['register']>>;
  claude: string;
  codex: string;
  directory: string;
}> {
  const root = fs.mkdtempSync(path.join(process.cwd(), 'reports/import-unit-'));
  const workspace = path.join(root, 'source');
  fs.mkdirSync(workspace);
  const home = path.join(root, 'home');
  const claude = path.join(home, '.claude/projects', workspace.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(path.join(claude, 'memory'), { recursive: true });
  fs.writeFileSync(path.join(claude, 'memory/MEMORY.md'), 'PROJECT_DECISION: keep original service.');
  const codex = path.join(home, '.codex/sessions/2026/10/15');
  fs.mkdirSync(codex, { recursive: true });
  const store = new MemoryStore(root);
  stores.push(store);
  return {
    root,
    workspace,
    home,
    store,
    project: await store.register(workspace),
    claude,
    codex,
    directory: path.join(root, 'data/apps/imports/test'),
  };
}
describe('portable development history import', () => {
  it('makes Claude memory available to Codex and preserves original files', async () => {
    const { store, project, home, directory, claude } = await fixture();
    const original = fs.readFileSync(path.join(claude, 'memory/MEMORY.md'), 'utf8');
    await importDevelopmentMemory(store, project, directory, home);
    expect(store.context(project.id, 'Codex PROJECT_DECISION')).toContain('PROJECT_DECISION');
    expect(fs.readFileSync(path.join(claude, 'memory/MEMORY.md'), 'utf8')).toBe(original);
  });
  it('archives exact-workspace conversations while excluding unrelated projects', async () => {
    const { store, project, workspace, home, directory, codex } = await fixture();
    for (const [name, cwd] of [
      ['yes', workspace],
      ['no', path.join(workspace, 'other')],
    ])
      fs.writeFileSync(
        path.join(codex, name + '.jsonl'),
        [
          JSON.stringify({ type: 'session_meta', payload: { cwd } }),
          JSON.stringify({
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: name === 'yes' ? 'CORRECT_SCOPE' : 'FOREIGN_SCOPE' }],
            },
          }),
        ].join('\n')
      );
    await importDevelopmentMemory(store, project, directory, home);
    expect(store.context(project.id, 'scope')).toContain('CORRECT_SCOPE');
    expect(store.context(project.id, 'scope')).not.toContain('FOREIGN_SCOPE');
    expect(store.records(project.id)).toHaveLength(1);
  });
  it('also finds conversations run on another Claude Code login (Workbarn extra accounts)', async () => {
    const { root, workspace, home } = await fixture();
    const folder = path.join(
      root,
      'data/platform/accounts/claude-two/projects',
      workspace.replace(/[^A-Za-z0-9]/g, '-')
    );
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'second.jsonl'), JSON.stringify({ type: 'user', cwd: workspace }) + '\n');
    const roots = claudeRoots(root, home);
    expect(roots).toEqual([
      path.join(home, '.claude/projects'),
      path.join(root, 'data/platform/accounts/claude-two/projects'),
    ]);
    const found = developmentSources(workspace, home, roots).filter((source) => source.kind === 'claude');
    expect(found.map((source) => path.basename(source.path))).toEqual(['second.jsonl']);
    // The user's own login alone does not see it.
    expect(developmentSources(workspace, home).some((source) => source.path.endsWith('second.jsonl'))).toBe(false);
  });
  it('redacts secrets in both imported memory and normalized history', async () => {
    const { store, project, workspace, home, directory, claude } = await fixture();
    fs.writeFileSync(
      path.join(claude, 'session.jsonl'),
      JSON.stringify({
        type: 'user',
        cwd: workspace,
        uuid: 'message',
        message: { role: 'user', content: 'password=secret_value_123' },
      })
    );
    await importDevelopmentMemory(store, project, directory, home);
    expect(JSON.stringify(store.record(project.id, store.records(project.id)[0].id))).not.toContain('secret_value_123');
    expect(store.context(project.id, 'password')).not.toContain('secret_value_123');
  });
  it('does not duplicate unchanged imports or overwrite manual memory edits', async () => {
    const { store, project, home, directory } = await fixture();
    await importDevelopmentMemory(store, project, directory, home);
    const entry = store.entries(project.id)[0];
    await store.edit(project.id, entry.id, entry.revision, { text: 'MANUAL' }, true);
    await importDevelopmentMemory(store, project, directory, home);
    expect(store.view(project.id).total).toBe(1);
    expect(store.entries(project.id)[0].text).toBe('MANUAL');
  });
  it('does not read CLI authentication files', async () => {
    const { home, workspace } = await fixture();
    fs.writeFileSync(path.join(home, '.claude/credentials.json'), 'SECRET');
    expect(developmentSources(workspace, home).some((source) => source.path.endsWith('credentials.json'))).toBe(false);
  });
  it('skips malformed history lines and keeps valid messages', async () => {
    const { store, project, workspace, home, directory, claude } = await fixture();
    fs.writeFileSync(
      path.join(claude, 'session.jsonl'),
      JSON.stringify({ type: 'user', cwd: workspace, uuid: 'm', message: { role: 'user', content: 'VALID' } }) +
        '\n{"partial'
    );
    const result = await importDevelopmentMemory(store, project, directory, home);
    expect(result.messages).toBe(1);
    expect(store.context(project.id, 'valid')).toContain('VALID');
  });
});
