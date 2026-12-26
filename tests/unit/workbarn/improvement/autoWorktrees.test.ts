import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  addedLinesOf,
  classifyChanges,
  containsPython,
  detectTests,
  parseChanges,
  type ChangedFile,
} from '@process/services/workbarn/auto/review/risk';
import type { AutoTask } from '@process/services/workbarn/auto/types';
import {
  addWorktree,
  cleanOrphans,
  defaultGit,
  mergeTask,
  reviewDiff,
  type GitRun,
  type TestRun,
} from '@process/services/workbarn/auto/worktrees';

const file = (name: string, status: ChangedFile['status'] = 'M', added = 5, deleted = 1): ChangedFile => ({
  path: name,
  status,
  added,
  deleted,
});
const none = (): boolean => true;

describe('merge rules (risk.ts)', () => {
  it('needs the user for business data, ERP, migrations and deleted folders', () => {
    expect(classifyChanges([file('src/app.ts')], [], none).needsUser).toEqual([]);
    expect(classifyChanges([file('exports/customers.xlsx')], [], none).needsUser).toEqual(['business_data']);
    expect(classifyChanges([file('data/ledger.json')], [], none).needsUser).toEqual(['business_data']);
    expect(classifyChanges([file('integrations/odoo/sync.py')], [], none).needsUser).toEqual(['erp']);
    expect(classifyChanges([file('db/migrations/0004_add.py')], [], none).needsUser).toEqual(['database_migration']);
    expect(classifyChanges([file('schema/upgrade.sql')], [], none).needsUser).toEqual(['database_migration']);
    const gone = classifyChanges([file('old/a.ts', 'D'), file('kept/b.ts', 'D')], [], (folder) => folder === 'kept');
    expect(gone.needsUser).toEqual(['folder_deleted']);
    // Everything that needs the user is risky too.
    expect(gone.risky).toContain('folder_deleted');
  });

  it('asks for a review of security, permissions, concurrency and large changes', () => {
    expect(classifyChanges([file('src/auth/login.ts')], [], none).risky).toContain('security');
    expect(classifyChanges([file('src/a.ts')], ['const key = process.env.API_KEY; decrypt(x)'], none).risky).toContain(
      'security'
    );
    expect(classifyChanges([file('src/rbac/roles.ts')], [], none).risky).toContain('permissions');
    expect(classifyChanges([file('src/a.rs')], ['let m = Mutex::new(0);'], none).risky).toContain('concurrency');
    expect(classifyChanges([file('src/a.ts', 'M', 250, 51)], [], none)).toMatchObject({
      risky: ['large_change'],
      changedLines: 301,
    });
    expect(classifyChanges([file('src/a.ts', 'M', 250, 50)], [], none).risky).toEqual([]);
    // Lock files are not concurrency.
    expect(classifyChanges([file('bun.lock'), file('package-lock.json')], [], none).risky).toEqual([]);
  });

  it('parses git name-status and numstat output, renames included', () => {
    const files = parseChanges(
      'M\tsrc/a.ts\nR100\tsrc/old.ts\tsrc/new.ts\nD\tgone/x.ts\n',
      '3\t1\tsrc/a.ts\n0\t0\tsrc/{old.ts => new.ts}\n0\t7\tgone/x.ts\n'
    );
    expect(files).toEqual([
      { path: 'src/a.ts', status: 'M', added: 3, deleted: 1 },
      { path: 'src/new.ts', status: 'R', added: 0, deleted: 0 },
      { path: 'gone/x.ts', status: 'D', added: 0, deleted: 7 },
    ]);
    expect(addedLinesOf('+++ b/x\n+new line\n-old\n context')).toEqual(['new line']);
  });

  it('detects the test command', () => {
    const files = (map: Record<string, string>) => (name: string) => map[path.basename(name)] ?? null;
    const noPython = (): boolean => false;
    const pkg = JSON.stringify({ scripts: { test: 'vitest run' } });
    expect(detectTests('/p', files({ 'package.json': pkg, 'bun.lock': '' }))?.label).toBe('bun run test');
    expect(detectTests('/p', files({ 'package.json': pkg, 'pnpm-lock.yaml': '' }))?.label).toBe('pnpm test');
    expect(detectTests('/p', files({ 'package.json': pkg }))?.label).toBe('npm test');
    const npmDefault = JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } });
    expect(detectTests('/p', files({ 'package.json': npmDefault }), noPython)).toBeNull();
    expect(detectTests('/p', files({ 'Cargo.toml': '' }))?.label).toBe('cargo test');
    expect(detectTests('/p', files({ 'go.mod': '' }))?.label).toBe('go test ./...');
    expect(detectTests('/p', files({ 'pyproject.toml': '[tool.pytest.ini_options]' }))?.label).toBe(
      'python -m pytest -q'
    );
    expect(detectTests('/p', files({}), noPython)).toBeNull();
  });

  it('falls back to a check without tests: typecheck, lint, build, tsc, Python compile', () => {
    // Keyed by the path below the project (node_modules/typescript/package.json is not package.json).
    const files = (map: Record<string, string>) => (name: string) =>
      map[path.relative('/p', name).replace(/\\/g, '/')] ?? null;
    const noPython = (): boolean => false;
    const pkg = (scripts: Record<string, string>) => JSON.stringify({ scripts });
    const detect = (map: Record<string, string>, python = noPython) => detectTests('/p', files(map), python);
    expect(detect({ 'package.json': pkg({ lint: 'oxlint', typecheck: 'tsc', build: 'vite build' }) })).toMatchObject({
      label: 'npm run typecheck',
      kind: 'check',
    });
    expect(detect({ 'package.json': pkg({ lint: 'eslint .', build: 'x' }), 'bun.lock': '' })?.label).toBe(
      'bun run lint'
    );
    expect(detect({ 'package.json': pkg({ build: 'x' }), 'yarn.lock': '' })?.label).toBe('yarn build');
    expect(detect({ 'package.json': pkg({ build: 'x' }), 'pnpm-lock.yaml': '' })?.label).toBe('pnpm run build');
    // Real tests win over checks.
    expect(detect({ 'package.json': pkg({ test: 'vitest run', lint: 'x' }) })).toMatchObject({
      label: 'npm test',
      kind: 'tests',
    });
    const ts = { 'package.json': pkg({}), 'tsconfig.json': '{}', 'node_modules/typescript/package.json': '{}' };
    expect(detect(ts)).toMatchObject({ label: 'npx tsc --noEmit', kind: 'check' });
    expect(detect({ ...ts, 'bun.lock': '' })?.label).toBe('bunx tsc --noEmit');
    expect(detect({ ...ts, 'pnpm-lock.yaml': '' })?.label).toBe('pnpm exec tsc --noEmit');
    // tsconfig without TypeScript installed cannot run.
    expect(detect({ 'tsconfig.json': '{}' })).toBeNull();
    expect(detect({}, () => true)).toMatchObject({ label: 'python -m compileall -q .', kind: 'check' });
    expect(detect({ 'Cargo.toml': '' })).toMatchObject({ label: 'cargo test', kind: 'tests' });
  });

  it('finds Python files but not inside dependency folders', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-py-'));
    try {
      fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'a.py'), '');
      expect(containsPython(dir)).toBe(false);
      fs.mkdirSync(path.join(dir, 'src', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'pkg', 'main.py'), 'print(1)\n');
      expect(containsPython(dir)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('mergeTask with git mocked', () => {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-wt-'));
  afterAll(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const task = (): AutoTask => ({
    id: 't1',
    rootId: 'r',
    scope: 's',
    title: 'Parser',
    brand: 'codex',
    model: 'gpt',
    prompt: 'p',
    kind: 'code',
    dependsOn: [],
    state: 'done',
    createdAt: 1,
    worktree: { repo: '/repo', path: worktree, branch: 'auto/t1', base: 'base0', links: [], owner: 't1' },
  });
  /** A fake git whose diff shows `changes` (name-status lines) and whose merge succeeds unless `conflict`. */
  const fakeGit = (changes: string, options: { conflict?: boolean; diff?: string; head?: string } = {}) => {
    const calls: string[][] = [];
    const git: GitRun = async (args) => {
      calls.push(args);
      if (args[0] === 'status') return '';
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return `${options.head ?? 'head1'}\n`;
      if (args[0] === 'diff' && args.includes('--name-status')) return changes;
      if (args[0] === 'diff' && args.includes('--numstat'))
        return changes
          .split('\n')
          .filter(Boolean)
          .map((line) => `4\t1\t${line.split('\t').at(-1)}`)
          .join('\n');
      if (args[0] === 'diff') return options.diff ?? '';
      if (args.includes('merge') && args.includes('--no-ff') && options.conflict) throw new Error('CONFLICT');
      return '';
    };
    return { git, calls };
  };
  const passing: TestRun = vi.fn(async () => ({ passed: true, output: 'ok' }));
  const detect = () => ({ command: 'npm', args: ['test'], label: 'npm test' });

  it('merges after the tests pass and removes the worktree', async () => {
    const { git, calls } = fakeGit('M\tsrc/a.ts\n');
    const result = await mergeTask({ git, test: passing, detect }, task());
    expect(result).toMatchObject({ status: 'merged', tests: { command: 'npm test', passed: true } });
    expect(calls.some((args) => args.includes('--no-ff') && args.includes('auto/t1'))).toBe(true);
    expect(calls).toContainEqual(['worktree', 'remove', '--force', worktree]);
    expect(calls).toContainEqual(['branch', '-D', 'auto/t1']);
  });

  it('does not merge when the tests fail', async () => {
    const { git, calls } = fakeGit('M\tsrc/a.ts\n');
    const failing: TestRun = async () => ({ passed: false, output: '1 failed' });
    const result = await mergeTask({ git, test: failing, detect }, task());
    expect(result).toMatchObject({ status: 'tests_failed', tests: { passed: false, output: '1 failed' } });
    expect(calls.some((args) => args.includes('--no-ff'))).toBe(false);
  });

  it('reviews risky changes first, then waits for the user; both only for the current HEAD', async () => {
    const data = fakeGit('M\tdb/migrations/0001.sql\n');
    const merge = (git: GitRun, options = {}) => mergeTask({ git, test: passing, detect }, task(), options);
    // Everything that needs the user is risky: the review comes first.
    expect(await merge(data.git)).toMatchObject({
      status: 'review_required',
      risky: ['database_migration'],
      needsUser: ['database_migration'],
      head: 'head1',
    });
    const needsUser = await merge(data.git, { reviewedHead: 'head1' });
    expect(needsUser).toMatchObject({ status: 'needs_user', needsUser: ['database_migration'], head: 'head1' });
    expect(needsUser.message).toMatch(/Allow merge/);
    expect((await merge(data.git, { reviewedHead: 'head1', approvedHead: 'head1' })).status).toBe('merged');
    // The user's OK also stands for a review that asked for changes.
    expect((await merge(data.git, { approvedHead: 'head1' })).status).toBe('merged');
    // Approvals of an older HEAD count for nothing.
    expect((await merge(data.git, { reviewedHead: 'head0', approvedHead: 'head0' })).status).toBe('review_required');
    expect((await merge(data.git, { reviewedHead: 'head1', approvedHead: 'head0' })).status).toBe('needs_user');
    const risky = fakeGit('M\tsrc/auth/session.ts\n');
    expect(await merge(risky.git)).toMatchObject({ status: 'review_required', risky: ['security'] });
    expect((await merge(risky.git, { reviewedHead: 'head1' })).status).toBe('merged');
    expect((await merge(risky.git, { reviewedHead: 'stale' })).status).toBe('review_required');
  });

  it('undoes a conflicting merge; without tests or checks the change is untested and reviewed first', async () => {
    const conflict = fakeGit('M\tsrc/a.ts\n', { conflict: true });
    const result = await mergeTask({ git: conflict.git, test: passing, detect }, task());
    expect(result.status).toBe('conflict');
    expect(conflict.calls).toContainEqual(['merge', '--abort']);
    const untested = fakeGit('M\tsrc/a.ts\n');
    const noTests = { git: untested.git, test: passing, detect: (): null => null };
    expect(await mergeTask(noTests, task())).toMatchObject({ status: 'review_required', risky: ['untested'] });
    const merged = await mergeTask(noTests, task(), { reviewedHead: 'head1' });
    expect(merged).toMatchObject({ status: 'merged', tests: { command: null, passed: null } });
    expect(merged.message).toMatch(/review approved/);
  });

  it('reports which check ran when the project has no tests', async () => {
    const { git } = fakeGit('M\tsrc/a.ts\n');
    const check = () => ({
      command: 'npm',
      args: ['run', 'typecheck'],
      label: 'npm run typecheck',
      kind: 'check' as const,
    });
    const result = await mergeTask({ git, test: passing, detect: check }, task());
    expect(result).toMatchObject({
      status: 'merged',
      tests: { command: 'npm run typecheck', kind: 'check', passed: true },
    });
    expect(result.risky).toEqual([]);
    expect(result.message).toMatch(/check npm run typecheck/);
  });

  it('gives the review the diff, cut to size', async () => {
    const gitWith =
      (diff: string): GitRun =>
      async (args) =>
        args.includes('--stat') ? 'a.ts | 9 +++' : diff;
    const text = await reviewDiff(gitWith('x'.repeat(500)), task().worktree!, 200);
    expect(text.startsWith('a.ts | 9 +++')).toBe(true);
    expect(text.length).toBeLessThan(400);
    expect(text).toMatch(/diff truncated: \d+ more characters/);
    expect(await reviewDiff(gitWith('short'), task().worktree!)).toBe('a.ts | 9 +++\n\nshort');
  });

  it('only merges code tasks with a worktree', async () => {
    const { git } = fakeGit('');
    expect((await mergeTask({ git, test: passing }, { ...task(), kind: 'other', worktree: undefined })).status).toBe(
      'not_mergeable'
    );
  });
});

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasGit)('worktrees in a real repository', () => {
  // WORKBARN_TEST_TMP lets a run keep its scratch repositories next to the project; they are removed afterwards.
  const base = process.env.WORKBARN_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const repo = fs.mkdtempSync(path.join(base, 'auto-repo-'));
  afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

  it('creates a worktree, merges its work after the tests pass and cleans orphans', async () => {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    fs.mkdirSync(path.join(repo, 'node_modules'));
    git('add', '.');
    git('commit', '-q', '-m', 'init');

    const worktree = await addWorktree(defaultGit, repo, 'tA');
    expect(fs.existsSync(path.join(worktree.path, 'a.txt'))).toBe(true);
    expect(worktree.branch).toBe('auto/tA');
    // The project's installed dependencies are linked in, and .workbarn stays out of the project's status.
    expect(worktree.links).toHaveLength(1);
    expect(git('status', '--porcelain').trim()).toBe('');

    fs.writeFileSync(path.join(worktree.path, 'b.txt'), 'two\n');
    const task: AutoTask = {
      id: 'tA',
      rootId: 'r',
      scope: 's',
      title: 'Add b',
      brand: 'claude',
      model: 'm',
      prompt: 'p',
      kind: 'code',
      dependsOn: [],
      state: 'done',
      createdAt: 1,
      worktree,
    };
    const test: TestRun = vi.fn(async () => ({ passed: true, output: '' }));
    const result = await mergeTask(
      { git: defaultGit, test, detect: () => ({ command: 'x', args: [], label: 'x' }) },
      task
    );
    expect(result.status).toBe('merged');
    expect(test).toHaveBeenCalledOnce();
    expect(fs.readFileSync(path.join(repo, 'b.txt'), 'utf8')).toBe('two\n');
    expect(fs.existsSync(worktree.path)).toBe(false);
    expect(fs.existsSync(path.join(repo, 'node_modules'))).toBe(true);
    expect(git('branch', '--list', 'auto/tA').trim()).toBe('');

    const kept = await addWorktree(defaultGit, repo, 'tKeep');
    const orphan = await addWorktree(defaultGit, repo, 'tOrphan');
    const removed = await cleanOrphans(defaultGit, repo, new Set([path.resolve(kept.path)]));
    expect(removed.map((dir) => path.basename(dir))).toEqual(['tOrphan']);
    expect(fs.existsSync(orphan.path)).toBe(false);
    expect(fs.existsSync(kept.path)).toBe(true);
    expect(fs.existsSync(path.join(repo, 'node_modules'))).toBe(true);
  });
});
