/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/** The real script, run by Windows PowerShell on a made-up platform folder. */
const SCRIPT = path.resolve('scripts/workbarn/Clean-Leftovers.ps1');
let root = '';
const at = (...parts: string[]): string => path.join(root, ...parts);
const exists = (...parts: string[]): boolean => fs.existsSync(at(...parts));

function write(file: string, text = 'x'): void {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), text);
}

/** Windows keeps the creation time apart from the modification time; both decide what is old. */
function age(hours: Record<string, number>): void {
  const lines = Object.entries(hours).map(
    ([name, value]) =>
      `$i=Get-Item -LiteralPath '${at(name)}' -Force; $t=(Get-Date).AddHours(-${value}); $i.CreationTime=$t; $i.LastWriteTime=$t`
  );
  execFileSync('powershell.exe', ['-NoProfile', '-Command', lines.join('\n')]);
}

function clean(...args: string[]): { code: number | null; out: string } {
  const run = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-PlatformRoot', root, '-SkipTasks', ...args],
    { encoding: 'utf8' }
  );
  return { code: run.status, out: run.stdout + run.stderr };
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });

describe.skipIf(process.platform !== 'win32')('Clean-Leftovers.ps1', () => {
  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'clean-leftovers-')));
    for (const name of ['current', 'previous', 'failed', 'fresh', 'installers']) write(`releases/${name}/Workbarn.exe`);
    for (const name of ['r1', 'r2', 'r3', 'r4']) write(`data/backups/${name}/backup.json`, '{}');
    write('data/backups/made-by-hand/notes.txt');
    const runs = ['r1', 'r2', 'r3', 'r4'].map((id) => ({ id, release: at('releases', id) }));
    runs.push({ id: 'current', release: at('releases/current') }, { id: 'previous', release: at('releases/previous') });
    write('data/platform/updates.json', JSON.stringify({ runs }));
    write('current-release.json', JSON.stringify({ path: at('releases/current'), previous: at('releases/previous') }));
    age({
      'releases/current': 99,
      'releases/previous': 99,
      'releases/failed': 99,
      'releases/installers': 99,
      'data/backups/r1': 96,
      'data/backups/r2': 72,
      'data/backups/r3': 48,
      'data/backups/r4': 30,
      'data/backups/made-by-hand': 999,
    });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('removes abandoned releases and old install backups, and keeps everything in use or hand-made', () => {
    const { code, out } = clean();
    expect(code, out).toBe(0);
    expect(out).not.toContain('skipped');
    expect(fs.readdirSync(at('releases')).toSorted()).toEqual(['current', 'fresh', 'installers', 'previous']);
    expect(fs.readdirSync(at('data/backups')).toSorted()).toEqual(['made-by-hand', 'r3', 'r4']);
    expect(fs.readFileSync(at('data/platform/cleanup.log'), 'utf8')).toContain('unregistered release: 1');
  }, 60_000);

  it('keeps the backup the current release rolls back to, however old', () => {
    write('current-release.json', JSON.stringify({ path: at('releases/current'), backup: at('data/backups/r1') }));
    clean();
    expect(exists('data/backups/r1')).toBe(true);
    expect(exists('data/backups/r2')).toBe(false);
  }, 60_000);

  it('only lists with -DryRun', () => {
    const { out } = clean('-DryRun');
    expect(out).toContain('unregistered release: 1');
    expect(exists('releases/failed')).toBe(true);
    expect(exists('data/backups/r1')).toBe(true);
    expect(exists('data/platform/cleanup.log')).toBe(false);
  }, 60_000);

  it('leaves releases and backups alone when the list of runs cannot be read', () => {
    write('data/platform/updates.json', '{ broken');
    const { code, out } = clean();
    expect(code).toBe(0);
    expect(out).toContain('left alone');
    expect(exists('releases/failed')).toBe(true);
    expect(exists('data/backups/r1')).toBe(true);
  }, 60_000);

  it('removes the folders tests made, not the recent ones, reports or other folders', () => {
    for (const name of ['memory-unit-Ab12Cd', 'apps-unit-Zz9yX8', 'gui-profile/one', 'weekly-report'])
      write(`reports/${name}/f`);
    write('reports/gui-validation-one.json', '{}');
    age({ 'reports/memory-unit-Ab12Cd': 9, 'reports/gui-profile/one': 30, 'reports/weekly-report': 99 });
    clean();
    expect(exists('reports/memory-unit-Ab12Cd')).toBe(false);
    expect(exists('reports/gui-profile/one')).toBe(false);
    expect(exists('reports/apps-unit-Zz9yX8')).toBe(true);
    expect(exists('reports/weekly-report')).toBe(true);
    expect(exists('reports/gui-validation-one.json')).toBe(true);
  }, 60_000);

  it('removes merged worktrees without following their links, and keeps unfinished work', () => {
    write('.gitignore', '.tmp/\nnode_modules\ndata/\nreleases/\ncurrent-release.json\n');
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'add', '.gitignore');
    git(root, 'commit', '-q', '-m', 'one');
    for (const name of ['done', 'edited', 'ahead']) git(root, 'worktree', 'add', '-q', '--detach', `.tmp/${name}`);
    write('node_modules/dep/index.js');
    fs.symlinkSync(at('node_modules'), at('.tmp/done/node_modules'), 'junction');
    write('.tmp/edited/new.txt');
    write('.tmp/ahead/new.txt');
    git(at('.tmp/ahead'), 'add', 'new.txt');
    git(at('.tmp/ahead'), 'commit', '-q', '-m', 'two');
    write('.tmp/build-old.log');
    write('.tmp/someones-notes/keep.txt');
    age({ '.tmp/done': 72, '.tmp/edited': 72, '.tmp/ahead': 72, '.tmp/build-old.log': 72, '.tmp/someones-notes': 72 });
    const { out } = clean();
    expect(exists('.tmp/done'), out).toBe(false);
    expect(exists('node_modules/dep/index.js')).toBe(true);
    expect(exists('.tmp/edited/new.txt')).toBe(true);
    expect(exists('.tmp/ahead/new.txt')).toBe(true);
    expect(exists('.tmp/build-old.log')).toBe(false);
    expect(exists('.tmp/someones-notes/keep.txt')).toBe(true);
  }, 90_000);

  it('once a week also clears the temporary folder and test profiles, and keeps chat pictures', () => {
    const temp = 'data/desktop/temporary';
    for (const name of [
      'workbarn-release-Ab12Cd',
      'busy-inside',
      'someones-work',
      'old-work',
      'workbarn',
      'explain-images',
    ])
      write(`${temp}/${name}/f`);
    const profile = 'data/artifacts/platform/inbox/gui-profile-menu';
    write(`${profile}/Local State`);
    write(`${profile}/GPUCache/f`);
    write('data/artifacts/platform/inbox/notes/keep.md');
    const old: Record<string, number> = {
      [`${temp}/workbarn-release-Ab12Cd/f`]: 48,
      [`${temp}/workbarn-release-Ab12Cd`]: 48,
    };
    for (const name of ['old-work', 'workbarn', 'explain-images'])
      old[`${temp}/${name}/f`] = old[`${temp}/${name}`] = 999;
    age({
      ...old,
      [`${temp}/busy-inside`]: 999,
      [`${temp}/someones-work`]: 48,
      [profile]: 999,
      'data/artifacts/platform/inbox/notes': 999,
    });

    clean('-Weekly', 'Never');
    expect(exists(temp, 'old-work')).toBe(true);
    clean('-NeedFreeGB', '0.001');
    expect(exists(temp, 'old-work')).toBe(true);

    const { out } = clean();
    expect(out).not.toContain('skipped');
    expect(fs.readdirSync(at(temp)).toSorted()).toEqual(['busy-inside', 'explain-images', 'someones-work', 'workbarn']);
    expect(exists(profile)).toBe(false);
    expect(exists('data/artifacts/platform/inbox/notes/keep.md')).toBe(true);
    const reports = fs.readdirSync(at('data/platform/weekly-scan')).filter((name) => name.endsWith('.md'));
    expect(reports).toHaveLength(1);
    expect(fs.readFileSync(at('data/platform/weekly-scan', reports[0]), 'utf8')).toContain('临时目录里的旧文件：2 个');

    // Done for this week: the next run leaves the deep part out.
    write(`${temp}/old-work/f`);
    age({ [`${temp}/old-work/f`]: 999, [`${temp}/old-work`]: 999 });
    clean();
    expect(exists(temp, 'old-work')).toBe(true);
    // Last done before this week's Monday: due again.
    write('data/platform/weekly-clean.json', JSON.stringify({ lastRun: '2020-01-06T03:00:00' }));
    clean();
    expect(exists(temp, 'old-work')).toBe(false);
  }, 120_000);

  it('removes folders with paths longer than Windows normally allows', () => {
    const deep = path.join(at('releases/failed'), ...Array.from({ length: 6 }, () => 'd'.repeat(60)));
    fs.mkdirSync(`\\\\?\\${deep}`, { recursive: true });
    fs.writeFileSync(`\\\\?\\${path.join(deep, 'f')}`, 'x');
    age({ 'releases/failed': 99 });
    const { out } = clean('-Weekly', 'Never');
    expect(exists('releases/failed'), out).toBe(false);
  }, 60_000);

  it('reports source files nothing uses and copies, without removing them', () => {
    const src = 'packages/desktop/src';
    const body = Array.from({ length: 50 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    write(`${src}/index.ts`, "import { v1 } from '@/used';\nimport './copy';\nconsole.log(v1);\n");
    write(`${src}/used.ts`, body);
    write(`${src}/copy.ts`, body);
    write(`${src}/orphan.ts`, 'export const orphan = 1;\n');
    write(`${src}/tested.ts`, 'export const tested = 1;\n');
    write('tests/unit/a.test.ts', "import { tested } from '@/tested';\nconsole.log(tested);\n");
    write('scripts/build.js', "build('packages/desktop/src/index.ts');\n");
    git(root, 'init', '-q', '-b', 'main');
    execFileSync(process.execPath, [path.resolve('scripts/workbarn/weekly-scan.mjs'), root]);
    const name = fs.readdirSync(at('data/platform/weekly-scan')).find((file) => file.endsWith('.md')) ?? '';
    const report = fs.readFileSync(at('data/platform/weekly-scan', name), 'utf8');
    expect(report).toContain(`没有任何文件用到：1 个\n\n- \`${src}/orphan.ts\``);
    expect(report).toContain(`只有测试用到：1 个\n\n- \`${src}/tested.ts\``);
    expect(report).toContain(`\`${src}/copy.ts\` = \`${src}/used.ts\``);
    expect(exists(src, 'orphan.ts')).toBe(true);
  }, 60_000);

  it('says so when there is still too little space', () => {
    expect(clean('-DryRun', '-NeedFreeGB', '9999999').code).toBe(3);
  }, 60_000);
});
