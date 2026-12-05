import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CheckpointChange, ImprovementCheckpoint, RevertPreview, RevertResult } from '@/common/platformTypes';
import { atomicWrite, readJson } from '../memory/io';
import { inside } from '../processTools';

/** Runs git in one workspace and returns stdout as raw bytes (blobs must stay byte-exact). */
export type GitRunner = (args: string[], options?: { env?: Record<string, string>; input?: string }) => Promise<Buffer>;

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Workbarn',
  GIT_AUTHOR_EMAIL: 'workbarn@localhost',
  GIT_COMMITTER_NAME: 'Workbarn',
  GIT_COMMITTER_EMAIL: 'workbarn@localhost',
};
const REF_PREFIX = 'refs/workbarn/checkpoints/';
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function gitRunner(workspace: string, timeout = 5 * 60_000): GitRunner {
  return (args, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn('git', args, {
        cwd: workspace,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...options.env },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      let error = '';
      const timer = setTimeout(() => child.kill(), timeout);
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => {
        error = (error + chunk.toString()).slice(-4000);
      });
      child.on('error', (cause) => {
        clearTimeout(timer);
        reject(cause);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(chunks));
        else {
          const verb = args.find((arg, index) => !arg.startsWith('-') && args[index - 1] !== '-c') ?? 'command';
          reject(new Error(`git ${verb} failed (${code}): ${error.trim().slice(-1500)}`));
        }
      });
      child.stdin.end(options.input ?? '');
    });
}

const text = async (work: Promise<Buffer>): Promise<string> => (await work).toString('utf8').trim();

/**
 * Snapshot every non-ignored file (tracked and untracked) into a tree without touching the branch, the working tree,
 * the real index or the stash: a private index file is used, and attribute/eol filters are disabled so each blob is
 * the exact bytes on disk.
 */
export async function snapshotTree(git: GitRunner, indexFile: string): Promise<string> {
  const env = { GIT_INDEX_FILE: indexFile };
  if (!fs.existsSync(indexFile)) {
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    // Start from HEAD so tracked files that match an ignore rule are still covered.
    await git(['read-tree', 'HEAD'], { env }).catch((): undefined => undefined);
  }
  const empty = await text(git(['mktree']));
  await git(['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '--attr-source=' + empty, 'add', '-A'], {
    env,
  });
  return text(git(['write-tree'], { env }));
}

/**
 * The workspace must be the top of its own repository: a plain folder inside another repository would otherwise
 * snapshot (and later revert) that whole outer repository.
 */
export async function assertRepositoryRoot(git: GitRunner, workspace: string): Promise<void> {
  let top = '';
  try {
    top = await text(git(['rev-parse', '--show-toplevel']));
  } catch {
    throw new Error('The source workspace is not a git repository: ' + workspace);
  }
  const same = (value: string): string => fs.realpathSync(value).replaceAll('\\', '/').toLowerCase();
  if (!top || same(top) !== same(workspace))
    throw new Error('The source workspace is not the top folder of its git repository: ' + workspace);
}

async function head(git: GitRunner): Promise<string | null> {
  try {
    return (await text(git(['rev-parse', '--verify', '-q', 'HEAD']))) || null;
  } catch {
    return null;
  }
}

/** A commit for `tree` kept alive by `ref` (outside refs/heads, so no branch moves). */
export async function commitTree(
  git: GitRunner,
  tree: string,
  ref: string,
  message: string,
  parent?: string | null
): Promise<string> {
  const args = ['commit-tree', tree, '-m', message];
  if (parent) args.push('-p', parent);
  const commit = await text(git(args, { env: IDENTITY }));
  await git(['update-ref', ref, commit]);
  return commit;
}

type RawChange = CheckpointChange & { blob: string; mode: string };

/** Files that differ between the checkpoint and `current`, from the point of view "what changed since". */
export async function diffSince(git: GitRunner, checkpoint: string, current: string): Promise<RawChange[]> {
  const output = (await git(['diff-tree', '-r', '-z', '--no-renames', checkpoint, current])).toString('utf8');
  const parts = output.split('\0');
  const changes: RawChange[] = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const meta = parts[index].replace(/^:/, '').split(' ');
    const file = parts[index + 1];
    if (meta.length < 5 || !file) continue;
    const [oldMode, newMode, oldBlob, , letter] = meta;
    if (oldMode === '160000' || newMode === '160000') continue;
    const status: CheckpointChange['status'] = letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : 'modified';
    changes.push({ path: file, status, blob: oldBlob, mode: oldMode });
  }
  return changes.toSorted((a, b) => a.path.localeCompare(b.path));
}

/** Resolve a repository path to a file inside the workspace; refuses `.git`, escapes and linked parents. */
export function workspaceFile(workspace: string, relative: string): string {
  const parts = relative.split('/');
  if (!relative || path.isAbsolute(relative) || parts.some((part) => part === '..' || part.toLowerCase() === '.git'))
    throw new Error('Refusing to restore an unsafe path: ' + relative);
  const full = inside(workspace, path.join(workspace, ...parts));
  let parent = path.dirname(full);
  const base = path.resolve(workspace);
  while (parent.length > base.length) {
    if (fs.existsSync(parent) && fs.lstatSync(parent).isSymbolicLink())
      throw new Error('Refusing to restore through a link: ' + relative);
    parent = path.dirname(parent);
  }
  return full;
}

function removeEmptyParents(workspace: string, file: string): void {
  const base = path.resolve(workspace);
  let directory = path.dirname(file);
  while (directory.length > base.length && fs.existsSync(directory) && fs.readdirSync(directory).length === 0) {
    fs.rmdirSync(directory);
    directory = path.dirname(directory);
  }
}

/** Puts every changed file back as it was in the checkpoint and deletes files the checkpoint did not have. */
export async function restoreChanges(
  git: GitRunner,
  workspace: string,
  changes: RawChange[]
): Promise<{ restored: number; deleted: number }> {
  // Deletions first: on a case-insensitive disk a renamed-case file must be removed before the old name is written.
  const planned = changes
    .map((change) => ({ change, file: workspaceFile(workspace, change.path) }))
    .toSorted((a, b) => Number(b.change.status === 'added') - Number(a.change.status === 'added'));
  let restored = 0;
  let deleted = 0;
  for (const { change, file } of planned) {
    if (change.status === 'added') {
      if (fs.existsSync(file) || isLink(file)) {
        fs.rmSync(file, { force: true });
        removeEmptyParents(workspace, file);
      }
      deleted++;
      continue;
    }
    const content = await git(['cat-file', 'blob', change.blob]);
    if (isLink(file) || (fs.existsSync(file) && fs.statSync(file).isDirectory()))
      fs.rmSync(file, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    restored++;
  }
  return { restored, deleted };
}

function isLink(file: string): boolean {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

const sameRelease = (left: string | null | undefined, right: string | null | undefined): boolean =>
  Boolean(left && right && path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase());

/** Release choice offered next to a file revert; the existing rollback can only select the previous release. */
export function releaseChoice(
  checkpoint: ImprovementCheckpoint | null,
  current: string | null,
  previous: string | null
): RevertPreview['release'] {
  const recorded = checkpoint?.release ?? null;
  if (!recorded || sameRelease(recorded, current)) return { current, previous, canSwitch: false, reason: 'same' };
  if (sameRelease(recorded, previous)) return { current, previous, canSwitch: true, reason: 'previous' };
  return { current, previous, canSwitch: false, reason: 'unavailable' };
}

/**
 * Source checkpoints for improvement conversations. Metadata lives in `checkpoints.json`; the snapshots themselves are
 * commits under `refs/workbarn/checkpoints/` in the source workspace's repository.
 */
export class CheckpointService {
  readonly file: string;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    readonly directory: string,
    private readonly deps: { git?: (workspace: string) => GitRunner; now?: () => Date } = {}
  ) {
    this.file = path.join(directory, 'checkpoints.json');
  }
  private git(workspace: string): GitRunner {
    return (this.deps.git ?? gitRunner)(workspace);
  }
  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
  /** One git operation at a time: they share the private index files. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch((): undefined => undefined);
    return next;
  }
  /** Private index per workspace, outside the workspace so it is never snapshotted itself. */
  indexFile(workspace: string): string {
    const name = createHash('sha1').update(path.resolve(workspace).toLowerCase()).digest('hex').slice(0, 16) + '.index';
    const preferred = path.join(this.directory, 'snapshot-index', name);
    const relative = path.relative(path.resolve(workspace), preferred);
    const within = !relative.startsWith('..') && !path.isAbsolute(relative);
    return within ? path.join(os.tmpdir(), 'workbarn-snapshot-index', name) : preferred;
  }
  all(): Record<string, ImprovementCheckpoint> {
    const saved = readJson<unknown>(this.file, {});
    return saved && typeof saved === 'object' && !Array.isArray(saved)
      ? (saved as Record<string, ImprovementCheckpoint>)
      : {};
  }
  get(conversationId: string): ImprovementCheckpoint | null {
    return this.all()[validId(conversationId)] ?? null;
  }
  private save(checkpoint: ImprovementCheckpoint): void {
    fs.mkdirSync(this.directory, { recursive: true });
    atomicWrite(this.file, { ...this.all(), [checkpoint.conversationId]: checkpoint });
  }
  /** Idempotent per conversation: the first checkpoint is the one a revert goes back to. */
  async create(input: {
    conversationId: string;
    categoryId: string;
    workspace: string;
    release: string | null;
  }): Promise<ImprovementCheckpoint> {
    const conversationId = validId(input.conversationId);
    return this.serial(async () => {
      const existing = this.all()[conversationId];
      if (existing) return existing;
      if (!fs.existsSync(input.workspace)) throw new Error('The active source workspace was not found.');
      const git = this.git(input.workspace);
      await assertRepositoryRoot(git, input.workspace);
      const tree = await snapshotTree(git, this.indexFile(input.workspace));
      const commit = await commitTree(
        git,
        tree,
        REF_PREFIX + conversationId,
        'Workbarn checkpoint for conversation ' + conversationId,
        await head(git)
      );
      const checkpoint: ImprovementCheckpoint = {
        conversationId,
        categoryId: input.categoryId,
        commit,
        workspace: input.workspace,
        release: input.release,
        createdAt: this.now().toISOString(),
      };
      this.save(checkpoint);
      return checkpoint;
    });
  }
  async preview(
    conversationId: string,
    releases: { current: string | null; previous: string | null }
  ): Promise<RevertPreview> {
    const checkpoint = this.get(conversationId);
    const release = releaseChoice(checkpoint, releases.current, releases.previous);
    if (!checkpoint) return { checkpoint, changes: [], current: null, release };
    return this.serial(async () => {
      const git = this.git(checkpoint.workspace);
      await assertRepositoryRoot(git, checkpoint.workspace);
      const current = await snapshotTree(git, this.indexFile(checkpoint.workspace));
      const changes = (await diffSince(git, checkpoint.commit, current)).map(({ path: file, status }) => ({
        path: file,
        status,
      }));
      return { checkpoint, changes, current, release };
    });
  }
  /** Restores the files changed since the checkpoint; refused when the files changed after the preview. */
  async revert(conversationId: string, expected: unknown): Promise<RevertResult> {
    const checkpoint = this.get(conversationId);
    if (!checkpoint) throw new Error('This conversation has no checkpoint.');
    return this.serial(async () => {
      const git = this.git(checkpoint.workspace);
      await assertRepositoryRoot(git, checkpoint.workspace);
      const current = await snapshotTree(git, this.indexFile(checkpoint.workspace));
      if (typeof expected !== 'string' || expected !== current)
        throw new Error('The files changed after the preview. Open the revert preview again.');
      const beforeRevert = await commitTree(
        git,
        current,
        REF_PREFIX + checkpoint.conversationId + '-before-revert',
        'Workbarn files before reverting conversation ' + checkpoint.conversationId,
        checkpoint.commit
      );
      const result = await restoreChanges(git, checkpoint.workspace, await diffSince(git, checkpoint.commit, current));
      this.save({ ...checkpoint, revertedAt: this.now().toISOString(), beforeRevert });
      return { ...result, beforeRevert };
    });
  }
}

function validId(value: unknown): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new Error('Invalid conversation.');
  return value;
}
