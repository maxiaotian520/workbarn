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

  it('says so when there is still too little space', () => {
    expect(clean('-DryRun', '-NeedFreeGB', '9999999').code).toBe(3);
  }, 60_000);
});
