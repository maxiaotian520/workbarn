import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { runCommand } from '../processTools';
import {
  addedLinesOf,
  classifyChanges,
  detectTests,
  parseChanges,
  type ChangedFile,
  type TestCommand,
} from './review/risk';
import type { AutoTask, AutoWorktree, MergeResult } from './types';

/**
 * Git worktrees of Auto code tasks: `<project>/.workbarn/worktrees/<taskId>` on branch `auto/<taskId>`, made from
 * the project's HEAD like `IntegrationService.prepare()` makes its staging checkout (`git worktree add`). A merge runs
 * the project's tests in the worktree first, merges only when they pass (and the merge rules in risk.ts allow it),
 * then removes the worktree and its branch. Worktrees no task knows are removed at start-up.
 */

export const WORKTREE_DIR = path.join('.workbarn', 'worktrees');
export const OUTPUT_DIR = path.join('.workbarn', 'auto-output');
const EXCLUDE_LINE = '/.workbarn/';
/** Dependency folders linked into a new worktree (when the project has them and git ignores them). */
const DEPENDENCY_DIRS = ['node_modules'];
const DEPENDENCY_PARENTS = ['packages', 'apps'];
const TEST_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_TAIL = 6000;
/** Most diff characters a cross-brand review prompt carries. */
export const REVIEW_DIFF_CHARS = 60_000;

/** Runs git in `cwd` and returns its output; rejects on a non-zero exit. */
export type GitRun = (args: string[], cwd: string) => Promise<string>;
/** Runs a test command; never rejects. */
export type TestRun = (test: TestCommand, cwd: string) => Promise<{ passed: boolean; output: string }>;

export type WorktreeDeps = {
  git: GitRun;
  test: TestRun;
  /** Test detection (risk.ts `detectTests`), replaceable in tests. */
  detect?: (dir: string) => TestCommand | null;
};

export const defaultGit: GitRun = (args, cwd) => runCommand('git', args, cwd, { timeout: 120_000 });

/** Runs a project's tests with CI=1 (no watch mode); output is the tail of stdout + stderr. */
export const defaultTest: TestRun = (test, cwd) =>
  new Promise((resolve) => {
    let output = '';
    const keep = (chunk: Buffer): void => {
      output = (output + chunk.toString()).slice(-OUTPUT_TAIL);
    };
    // npm, bun, pnpm and yarn are .cmd shims on Windows: they need a shell there.
    const child = spawn(test.command, test.args, {
      cwd,
      env: { ...process.env, CI: '1', ELECTRON_RUN_AS_NODE: undefined },
      windowsHide: true,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      child.kill();
      output += '\n[Workbarn] Tests timed out.';
    }, TEST_TIMEOUT_MS);
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ passed: false, output: `${output}\n${error.message}`.slice(-OUTPUT_TAIL) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ passed: code === 0, output });
    });
  });

/** The repository root of `dir`, or null when it is not inside a git repository. */
export async function repoRoot(git: GitRun, dir: string): Promise<string | null> {
  try {
    const top = (await git(['rev-parse', '--show-toplevel'], dir)).trim();
    return top ? path.resolve(top) : null;
  } catch {
    return null;
  }
}

/** Keeps `.workbarn/` (worktrees, outputs) out of the project's own `git status`. */
export async function excludeWorkbarn(git: GitRun, repo: string): Promise<void> {
  const common = (await git(['rev-parse', '--git-common-dir'], repo)).trim();
  const file = path.join(path.resolve(repo, common), 'info', 'exclude');
  const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (current.split(/\r?\n/).includes(EXCLUDE_LINE)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${EXCLUDE_LINE}\n`);
}

async function ignored(git: GitRun, dir: string, relative: string): Promise<boolean> {
  try {
    await git(['check-ignore', '-q', relative], dir);
    return true;
  } catch {
    return false;
  }
}

/** Links the project's installed dependencies into the worktree, so the worker and the tests can use them. */
async function linkDependencies(git: GitRun, repo: string, worktree: string): Promise<string[]> {
  const candidates = [...DEPENDENCY_DIRS];
  for (const parent of DEPENDENCY_PARENTS) {
    const dir = path.join(repo, parent);
    if (!fs.existsSync(dir)) continue;
    for (const child of fs.readdirSync(dir, { withFileTypes: true }))
      if (child.isDirectory()) for (const name of DEPENDENCY_DIRS) candidates.push(path.join(parent, child.name, name));
  }
  const links: string[] = [];
  for (const relative of candidates) {
    const source = path.join(repo, relative);
    const target = path.join(worktree, relative);
    if (!fs.existsSync(source) || fs.existsSync(target) || !fs.existsSync(path.dirname(target))) continue;
    // A trailing slash: the folder does not exist in the worktree yet, and `node_modules/` rules match folders only.
    if (!(await ignored(git, worktree, `${relative.replace(/\\/g, '/')}/`))) continue;
    try {
      fs.symlinkSync(source, target, 'junction');
      links.push(target);
    } catch {
      // Without the link the worker installs dependencies itself.
    }
  }
  return links;
}

/** Creates the worktree of a code task in the project's repository. */
export async function addWorktree(git: GitRun, repo: string, taskId: string): Promise<AutoWorktree> {
  const base = (await git(['rev-parse', 'HEAD'], repo)).trim();
  const target = path.join(repo, WORKTREE_DIR, taskId);
  const branch = `auto/${taskId}`;
  await excludeWorkbarn(git, repo);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  await git(['worktree', 'add', '-b', branch, target, base], repo);
  const links = await linkDependencies(git, repo, target);
  return { repo, path: target, branch, base, links, owner: taskId };
}

/** Removes the dependency links, then the worktree and its branch. Never follows a link into the project. */
export async function removeWorktree(git: GitRun, worktree: AutoWorktree): Promise<void> {
  for (const link of worktree.links) {
    try {
      if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
    } catch {
      // Already gone.
    }
  }
  if (worktree.links.some((link) => fs.existsSync(link)))
    throw new Error(`Could not remove the dependency links of ${worktree.path}; the worktree is kept.`);
  try {
    await git(['worktree', 'remove', '--force', worktree.path], worktree.repo);
  } catch {
    if (fs.existsSync(worktree.path)) fs.rmSync(worktree.path, { recursive: true, force: true });
    await git(['worktree', 'prune'], worktree.repo).catch((): string => '');
  }
  await git(['branch', '-D', worktree.branch], worktree.repo).catch((): string => '');
}

/** Commits what the worker left uncommitted, so the branch carries all of its work. */
async function commitPending(git: GitRun, worktree: AutoWorktree, title: string): Promise<void> {
  const status = (await git(['status', '--porcelain'], worktree.path)).trim();
  if (!status) return;
  await git(['add', '-A'], worktree.path);
  await git(
    ['-c', 'user.name=Workbarn Auto', '-c', 'user.email=auto@workbarn.local', 'commit', '-m', `auto: ${title}`],
    worktree.path
  );
}

/** The files the task changed since its base, with line counts. */
export async function changedFiles(git: GitRun, worktree: AutoWorktree): Promise<ChangedFile[]> {
  const range = [worktree.base, 'HEAD'];
  const [nameStatus, numstat] = await Promise.all([
    git(['diff', '--name-status', '-M', ...range], worktree.path),
    git(['diff', '--numstat', '-M', ...range], worktree.path),
  ]);
  return parseChanges(nameStatus, numstat);
}

/** A short diff summary for `auto_result` (uncommitted work included). */
export async function diffSummary(git: GitRun, worktree: AutoWorktree): Promise<string> {
  const committed = await git(['diff', '--stat', worktree.base, 'HEAD'], worktree.path).catch((): string => '');
  const pending = await git(['status', '--short'], worktree.path).catch((): string => '');
  return [committed.trim(), pending.trim() ? `Not committed yet:\n${pending.trim()}` : ''].filter(Boolean).join('\n\n');
}

/**
 * The change of a code task for its cross-brand review: the diff stat, then the full diff since the base, cut at
 * `limit` characters (the reviewer can read the rest in the worktree).
 */
export async function reviewDiff(git: GitRun, worktree: AutoWorktree, limit = REVIEW_DIFF_CHARS): Promise<string> {
  const stat = (await git(['diff', '--stat', worktree.base, 'HEAD'], worktree.path).catch((): string => '')).trim();
  const diff = await git(['diff', worktree.base, 'HEAD'], worktree.path).catch((): string => '');
  const room = Math.max(0, limit - stat.length);
  const cut =
    diff.length > room
      ? `${diff.slice(0, room)}\n[diff truncated: ${diff.length - room} more characters; run git diff ${worktree.base.slice(0, 12)} HEAD in the worktree for the rest]`
      : diff;
  return [stat, cut.trim()].filter(Boolean).join('\n\n');
}

export type MergeOptions = {
  /** The branch HEAD the user allowed on the progress card ("Allow merge"); counts only while HEAD is unchanged. */
  approvedHead?: string;
  /** The branch HEAD a cross-brand review approved (`VERDICT: APPROVE`); counts only while HEAD is unchanged. */
  reviewedHead?: string;
};

/**
 * Merges a finished code task: commit what is left → classify (risk.ts) and find the tests or a fallback check (none
 * makes the change risky: `untested`) → ask for a cross-brand review of risky changes whose HEAD no review approved
 * and the user did not allow → refuse needs-user changes the user did not allow → run the tests / check in the
 * worktree → `git merge --no-ff` into the project's current branch (aborted on conflicts) → remove the worktree and
 * its branch. Approvals are tied to the branch HEAD: any new commit needs a new review / a new OK.
 */
export async function mergeTask(deps: WorktreeDeps, task: AutoTask, options: MergeOptions = {}): Promise<MergeResult> {
  const worktree = task.worktree;
  if (task.kind !== 'code' || !worktree)
    return { status: 'not_mergeable', message: 'Only code tasks have a worktree to merge.' };
  if (!fs.existsSync(worktree.path))
    return { status: 'not_mergeable', message: `The worktree ${worktree.path} no longer exists.` };
  const { git } = deps;
  await commitPending(git, worktree, task.title);
  const files = await changedFiles(git, worktree);
  if (!files.length) {
    await removeWorktree(git, worktree);
    return { status: 'nothing_to_merge', message: 'The task changed nothing; its worktree was removed.' };
  }
  const head = (await git(['rev-parse', 'HEAD'], worktree.path)).trim();
  const diff = await git(['diff', '-U0', worktree.base, 'HEAD'], worktree.path).catch((): string => '');
  const { needsUser, risky, changedLines } = classifyChanges(files, addedLinesOf(diff.slice(0, 4_000_000)), (folder) =>
    fs.existsSync(path.join(worktree.path, folder))
  );
  const testCommand = (deps.detect ?? detectTests)(worktree.path);
  if (!testCommand) risky.push('untested');
  const facts = { needsUser, risky, changedFiles: files.length, changedLines, head };
  const approved = !!options.approvedHead && options.approvedHead === head;
  const reviewed = !!options.reviewedHead && options.reviewedHead === head;
  if (risky.length && !reviewed && !approved)
    return {
      status: 'review_required',
      message: `Risky change (${risky.join(', ')}): another brand reviews it before it is merged.`,
      ...facts,
    };
  if (needsUser.length && !approved)
    return {
      status: 'needs_user',
      message: `Not merged automatically: the change touches ${needsUser.join(', ')}. Only the user can allow it: tell them to click "Allow merge" (or "Don't merge") on this task in the progress card above the chat. Do not ask them to confirm in the chat.`,
      ...facts,
    };
  if (testCommand) {
    const run = await deps.test(testCommand, worktree.path);
    if (!run.passed)
      return {
        status: 'tests_failed',
        message: `${testCommand.label} failed in the worktree; nothing was merged. Fix it in the task (or a new one) and try again.`,
        tests: { command: testCommand.label, kind: testCommand.kind ?? 'tests', passed: false, output: run.output },
        ...facts,
      };
  }
  const tests: NonNullable<MergeResult['tests']> = testCommand
    ? { command: testCommand.label, kind: testCommand.kind ?? 'tests', passed: true }
    : {
        command: null,
        passed: null,
        output:
          'No test or check command found (package.json test / typecheck / lint / build, tsconfig, Cargo, Go, pytest, Python files).',
      };
  try {
    await git(['symbolic-ref', '-q', 'HEAD'], worktree.repo);
  } catch {
    return {
      status: 'conflict',
      message: 'The project is on a detached HEAD; check out a branch first.',
      tests,
      ...facts,
    };
  }
  try {
    await git(
      [
        '-c',
        'user.name=Workbarn Auto',
        '-c',
        'user.email=auto@workbarn.local',
        'merge',
        '--no-ff',
        '-m',
        `Merge auto task: ${task.title}`,
        worktree.branch,
      ],
      worktree.repo
    );
  } catch (error) {
    await git(['merge', '--abort'], worktree.repo).catch((): string => '');
    return {
      status: 'conflict',
      message: `Merge failed and was undone: ${(error as Error).message.slice(-1500)}`,
      tests,
      ...facts,
    };
  }
  await removeWorktree(git, worktree);
  const how = !testCommand
    ? ` without tests (${approved ? 'the user allowed it' : 'the cross-brand review approved it'})`
    : testCommand.kind === 'check'
      ? ` after the check ${testCommand.label} passed (the project has no tests)`
      : ` after ${testCommand.label} passed`;
  return {
    status: 'merged',
    message: `Merged ${worktree.branch} into the project${how}; the worktree was removed.`,
    tests,
    ...facts,
  };
}

/** Removes the worktrees under `<repo>/.workbarn/worktrees` that no task keeps (left over from a crash). */
export async function cleanOrphans(git: GitRun, repo: string, keep: ReadonlySet<string>): Promise<string[]> {
  const dir = path.join(repo, WORKTREE_DIR);
  if (!fs.existsSync(dir)) return [];
  const removed: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const target = path.join(dir, entry.name);
    if (keep.has(path.resolve(target))) continue;
    const links = [...DEPENDENCY_DIRS, ...DEPENDENCY_PARENTS.flatMap((parent) => listLinks(target, parent))]
      .map((relative) => path.join(target, relative))
      .filter((link) => {
        try {
          return fs.lstatSync(link).isSymbolicLink();
        } catch {
          return false;
        }
      });
    try {
      await removeWorktree(git, {
        repo,
        path: target,
        branch: `auto/${entry.name}`,
        base: '',
        links,
        owner: entry.name,
      });
      removed.push(target);
    } catch (error) {
      console.warn('[AutoWorkers] Could not remove an orphan worktree:', target, error);
    }
  }
  await git(['worktree', 'prune'], repo).catch((): string => '');
  return removed;
}

function listLinks(worktree: string, parent: string): string[] {
  const dir = path.join(worktree, parent);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((child) => child.isDirectory())
    .flatMap((child) => DEPENDENCY_DIRS.map((name) => path.join(parent, child.name, name)));
}
