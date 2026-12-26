/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPTS = path.resolve('scripts/workbarn');
let root = '';
const at = (...parts: string[]): string => path.join(root, ...parts);
const read = (...parts: string[]): string => fs.readFileSync(at(...parts), 'utf8');

function write(file: string, text = 'x'): void {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), text);
}

function powershell(...args: string[]): string {
  const run = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
    encoding: 'utf8',
    env: { ...process.env, WORKBARN_BUILD_CACHE: at('cache'), WORKBARN_E2E_TEST: '' },
  });
  if (run.status !== 0) throw new Error(run.stdout + run.stderr);
  return run.stdout;
}

/** Runs the installer's own function on the made-up platform folder. */
function save(candidate: string): string {
  const source = fs.readFileSync(path.join(SCRIPTS, 'Install-Candidate.ps1'), 'utf8');
  const body = source.match(/^function Save-BrowserProfile \{[\s\S]*?^\}/m)?.[0];
  if (!body) throw new Error('Save-BrowserProfile not found');
  write(
    'save.ps1',
    `$ErrorActionPreference='Stop'\n$platformRoot='${root}'\n$candidate='${at('releases', candidate)}'\n$RunId='run'\n${body}\nSave-BrowserProfile\nexit 0\n`
  );
  return powershell('-File', at('save.ps1'));
}

// Every case starts PowerShell a few times, which takes long on a busy computer.
describe.skipIf(process.platform !== 'win32')(
  'browser profile and a new Electron major version',
  { timeout: 60_000 },
  () => {
    beforeEach(() => {
      root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-profile-')));
      write('releases/old/version', '37.10.3');
      write('releases/patch/version', '37.10.9');
      write('releases/new/version', '45.8.2');
      // A harmless program that ends at once stands in for the desktop.
      fs.copyFileSync(
        path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'where.exe'),
        at('releases/old/Workbarn.exe')
      );
      write('current-release.json', JSON.stringify({ path: at('releases/old') }));
      write('data/desktop/Local State', 'key');
      write('data/desktop/Local Storage/leveldb/1.log', 'app');
      write('data/desktop/Partitions/browser/Network/Cookies', 'signed in');
      write('data/desktop/Partitions/browser/Cache/data_0', 'cache');
      write('data/desktop/Partitions/browser/Code Cache/js/0', 'cache');
      write('data/desktop/workbarn/state.json', 'before');
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

    it('is saved without its caches, and only when the major version changes', () => {
      save('patch');
      expect(fs.existsSync(at('data/backups/run'))).toBe(false);
      save('new');
      expect(read('data/backups/run/profile/Partitions/browser/Network/Cookies')).toBe('signed in');
      expect(read('data/backups/run/profile/Local State')).toBe('key');
      expect(read('data/backups/run/profile/Local Storage/leveldb/1.log')).toBe('app');
      expect(fs.readdirSync(at('data/backups/run/profile/Partitions/browser'))).toEqual(['Network']);
    });

    it('comes back with the data after a rollback', () => {
      save('new');
      write('data/backups/run/backup.json', '{}');
      write('data/backups/run/workbarn/state.json', 'before');
      write('data/desktop/Partitions/browser/Network/Cookies', 'converted');
      write('data/desktop/workbarn/state.json', 'after');
      write('current-release.json', JSON.stringify({ path: at('releases/old'), restoreFrom: at('data/backups/run') }));
      for (const name of ['Start-Platform.ps1', 'BuildEnvironment.ps1'])
        write(`scripts/workbarn/${name}`, fs.readFileSync(path.join(SCRIPTS, name), 'utf8'));
      powershell('-File', at('scripts/workbarn/Start-Platform.ps1'));
      expect(read('data/desktop/Partitions/browser/Network/Cookies')).toBe('signed in');
      expect(read('data/desktop/workbarn/state.json')).toBe('before');
      expect(JSON.parse(read('current-release.json'))).not.toHaveProperty('restoreFrom');
      const kept = fs.readdirSync(at('data/backups')).find((name) => name.startsWith('before-rollback-')) ?? '';
      expect(read('data/backups', kept, 'Partitions/browser/Network/Cookies')).toBe('converted');
    });
  }
);
