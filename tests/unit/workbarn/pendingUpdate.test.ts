/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPendingUpdate } from '@/process/services/workbarn/updates/pendingUpdate';
import { releaseStamp } from '@/process/services/workbarn/releaseSafety';

let root = '';
const at = (...parts: string[]): string => path.join(root, ...parts);
const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), text);
};

describe('an update that waits for the next start', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-update-'));
    write('releases/new/Workbarn.exe', 'x');
    write('current-release.json', JSON.stringify({ path: at('releases/old') }));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  const ready = (release = at('releases/new')): void =>
    write('data/platform/pending-release.json', JSON.stringify({ runId: 'new', release, title: 'Faster' }));

  it('is reported once it is ready, and not when nothing waits', () => {
    expect(readPendingUpdate(root)).toBeNull();
    ready();
    expect(readPendingUpdate(root)).toEqual({ state: 'ready', runId: 'new', title: 'Faster' });
  });

  it('is not reported when that release already runs or is gone', () => {
    ready();
    write('current-release.json', JSON.stringify({ path: at('releases/new') }));
    expect(readPendingUpdate(root)).toBeNull();
    ready(at('releases/missing'));
    expect(readPendingUpdate(root)).toBeNull();
  });

  it('says why the last one was given up, until a newer one is ready', () => {
    write(
      'data/platform/pending-release.failed.json',
      JSON.stringify({ runId: 'bad', title: 'T', error: 'no window' })
    );
    expect(readPendingUpdate(root)).toEqual({ state: 'failed', runId: 'bad', title: 'T', error: 'no window' });
    ready();
    expect(readPendingUpdate(root)?.state).toBe('ready');
  });

  it('survives a damaged file', () => {
    write('data/platform/pending-release.json', '{');
    expect(readPendingUpdate(root)).toBeNull();
  });

  it('notices a file that changed, came or went after the full check', async () => {
    const release = at('releases/new');
    const before = await releaseStamp(release);
    expect(await releaseStamp(release)).toBe(before);
    write('releases/new/extra.js', 'x');
    expect(await releaseStamp(release)).not.toBe(before);
    fs.rmSync(at('releases/new/extra.js'));
    expect(await releaseStamp(release)).toBe(before);
    write('releases/new/Workbarn.exe', 'longer');
    expect(await releaseStamp(release)).not.toBe(before);
  });
});

describe('the install scripts', () => {
  const script = (name: string): string => fs.readFileSync(path.resolve('scripts/workbarn', name), 'utf8');

  it('have no way to close the Workbarn in use', () => {
    const install = script('Install-Candidate.ps1');
    expect(install).not.toMatch(/CloseMainWindow|workbarn-allow-close|taskkill/i);
    // The only processes ended: the new release that failed, and a backend whose window is gone.
    const stops = install.split('\n').filter((line) => /Stop-Process/.test(line));
    expect(stops).toHaveLength(2);
    expect(stops[0]).toContain('$left');
    expect(stops[1]).toContain("'workbarncore'");
  });

  it('build shared helper programs into the release, not into the runtime folder in use', () => {
    expect(script('Build-Platform.ps1')).not.toMatch(/--outfile=runtime\//);
  });
});
