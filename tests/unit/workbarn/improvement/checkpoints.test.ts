import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ImprovementCheckpoint } from '@/common/platformTypes';
import { CheckpointService, releaseChoice, workspaceFile } from '@/process/services/workbarn/improvement/checkpoints';

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};
const BINARY = Buffer.from([0, 1, 2, 0x0d, 0x0a, 0xff, 0xfe, 0, 0x0a, 0x80, 0x0d]);
const CRLF = Buffer.from('first\r\nsecond\r\n');

let repo: string;
let data: string;
const git = (...args: string[]): string =>
  execFileSync('git', args, {
    cwd: repo,
    env: { ...process.env, ...IDENTITY },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'ignore'],
  }).trim();
const write = (relative: string, content: string | Buffer): void => {
  const file = path.join(repo, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const read = (relative: string): Buffer => fs.readFileSync(path.join(repo, relative));
const exists = (relative: string): boolean => fs.existsSync(path.join(repo, relative));

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-checkpoint-repo-'));
  data = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-checkpoint-data-'));
  git('init', '-q');
  write('.gitattributes', '* text=auto eol=lf\n*.bin binary\n');
  write('.gitignore', 'ignored/\n');
  write('src/app.ts', 'export const value = 1;\n');
  write('src/old.ts', 'export const old = true;\n');
  write('notes.txt', CRLF);
  write('image.bin', BINARY);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  // Untracked at checkpoint time, and ignored content that must never be touched.
  write('draft.md', 'untracked draft\n');
  write('ignored/cache.txt', 'cache v1');
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

const service = (): CheckpointService => new CheckpointService(data, { now: () => new Date('2026-11-04T10:00:00Z') });
const checkpoint = (id = 'conv-1'): Promise<ImprovementCheckpoint> =>
  service().create({ conversationId: id, categoryId: 'workbarn', workspace: repo, release: 'R1' });
const releases = { current: 'R2', previous: 'R1' };

describe('source checkpoints', () => {
  it('leaves the branch, working tree, index and stash untouched', async () => {
    const head = git('rev-parse', 'HEAD');
    const status = git('status', '--porcelain');
    const index = fs.readFileSync(path.join(repo, '.git', 'index'));
    await checkpoint();
    const indexAfter = fs.readFileSync(path.join(repo, '.git', 'index'));
    expect([git('rev-parse', 'HEAD'), git('status', '--porcelain'), git('stash', 'list')]).toEqual([head, status, '']);
    expect(indexAfter.equals(index)).toBe(true);
  });

  it('keeps the snapshot alive under refs/workbarn/checkpoints', async () => {
    const created = await checkpoint();
    expect(git('rev-parse', 'refs/workbarn/checkpoints/conv-1')).toBe(created.commit);
  });

  it('records the release and is idempotent per conversation', async () => {
    const first = await checkpoint();
    write('src/app.ts', 'changed');
    const second = await checkpoint();
    expect(second).toEqual(first);
    expect(first.release).toBe('R1');
  });

  it('lists added, modified and deleted files since the checkpoint', async () => {
    await checkpoint();
    write('src/app.ts', 'export const value = 2;\n');
    fs.rmSync(path.join(repo, 'src/old.ts'));
    write('src/feature/new.ts', 'export {};\n');
    const preview = await service().preview('conv-1', releases);
    expect(preview.changes).toEqual([
      { path: 'src/app.ts', status: 'modified' },
      { path: 'src/feature/new.ts', status: 'added' },
      { path: 'src/old.ts', status: 'deleted' },
    ]);
  });

  it('restores modified, deleted and untracked files and removes new ones', async () => {
    await checkpoint();
    write('src/app.ts', 'broken');
    fs.rmSync(path.join(repo, 'src/old.ts'));
    write('draft.md', 'rewritten');
    write('src/feature/new.ts', 'export {};\n');
    const preview = await service().preview('conv-1', releases);
    const result = await service().revert('conv-1', preview.current);
    expect(result).toMatchObject({ restored: 3, deleted: 1 });
    expect([read('src/app.ts').toString(), read('src/old.ts').toString(), read('draft.md').toString()]).toEqual([
      'export const value = 1;\n',
      'export const old = true;\n',
      'untracked draft\n',
    ]);
    expect(exists('src/feature')).toBe(false);
  });

  it('restores binary and CRLF content byte for byte', async () => {
    await checkpoint();
    write('image.bin', Buffer.from([9, 9, 9]));
    write('notes.txt', 'first\nchanged\n');
    const preview = await service().preview('conv-1', releases);
    await service().revert('conv-1', preview.current);
    expect(read('image.bin').equals(BINARY)).toBe(true);
    expect(read('notes.txt').equals(CRLF)).toBe(true);
  });

  it('never touches ignored files', async () => {
    await checkpoint();
    write('ignored/cache.txt', 'cache v2');
    write('src/app.ts', 'changed');
    const preview = await service().preview('conv-1', releases);
    await service().revert('conv-1', preview.current);
    expect(read('ignored/cache.txt').toString()).toBe('cache v2');
  });

  it('keeps the files from before the revert under a separate ref', async () => {
    await checkpoint();
    write('src/app.ts', 'after');
    const preview = await service().preview('conv-1', releases);
    const result = await service().revert('conv-1', preview.current);
    expect(git('show', `${result.beforeRevert}:src/app.ts`)).toBe('after');
    expect(service().get('conv-1')?.revertedAt).toBe('2026-11-04T10:00:00.000Z');
  });

  it('refuses to revert when files changed after the preview', async () => {
    await checkpoint();
    write('src/app.ts', 'first change');
    const preview = await service().preview('conv-1', releases);
    write('src/app.ts', 'second change');
    await expect(service().revert('conv-1', preview.current)).rejects.toThrow(/changed after the preview/);
    expect(read('src/app.ts').toString()).toBe('second change');
  });

  it('reports a missing checkpoint instead of failing the preview', async () => {
    const preview = await service().preview('unknown', releases);
    expect(preview).toMatchObject({ checkpoint: null, changes: [], current: null });
  });

  it('rejects a revert without a checkpoint and an invalid conversation id', async () => {
    await expect(service().revert('unknown', 'x')).rejects.toThrow(/no checkpoint/);
    await expect(
      service().create({ conversationId: '../x', categoryId: 'other', workspace: repo, release: null })
    ).rejects.toThrow(/Invalid conversation/);
  });

  it('refuses a folder that is not the top of its own repository, without writing to the outer one', async () => {
    const inner = path.join(repo, 'src');
    await expect(
      service().create({ conversationId: 'conv-2', categoryId: 'other', workspace: inner, release: null })
    ).rejects.toThrow(/top folder of its git repository/);
    expect(git('for-each-ref', 'refs/workbarn')).toBe('');
  });
});

describe('restore path safety', () => {
  it('refuses paths that leave the workspace or enter .git', () => {
    expect(() => workspaceFile(os.tmpdir(), '../outside.txt')).toThrow(/unsafe/);
    expect(() => workspaceFile(os.tmpdir(), '.git/config')).toThrow(/unsafe/);
  });
});

describe('release choice', () => {
  const base = { conversationId: 'c', categoryId: 'other', commit: 'x', workspace: 'w', createdAt: '' };
  it('offers the switch only when the recorded release is the previous one', () => {
    expect(releaseChoice({ ...base, release: 'D:/r/a' }, 'D:/r/b', 'D:/r/a').reason).toBe('previous');
  });
  it('says nothing changed when the same release still runs', () => {
    expect(releaseChoice({ ...base, release: 'D:/r/a' }, 'D:/r/a', null)).toMatchObject({
      reason: 'same',
      canSwitch: false,
    });
  });
  it('refuses when the recorded release is older than the previous one', () => {
    expect(releaseChoice({ ...base, release: 'D:/r/a' }, 'D:/r/c', 'D:/r/b')).toMatchObject({
      reason: 'unavailable',
      canSwitch: false,
    });
  });
});
