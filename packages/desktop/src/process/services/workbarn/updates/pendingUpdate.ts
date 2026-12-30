/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import fs from 'node:fs';
import path from 'node:path';
import type { PendingUpdate } from '@/common/platformTypes';

const read = (file: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * What `scripts/workbarn/Install-Candidate.ps1` left for the user: a release that is ready and starts next time
 * (`pending-release.json`), or why the last one was given up (`pending-release.failed.json`). Null when there is neither.
 */
export function readPendingUpdate(root: string): PendingUpdate | null {
  const platform = path.join(root, 'data', 'platform');
  const ready = read(path.join(platform, 'pending-release.json'));
  const release = text(ready?.release);
  if (ready && release) {
    const current = text(read(path.join(root, 'current-release.json'))?.path);
    const same = current && path.resolve(current).toLowerCase() === path.resolve(release).toLowerCase();
    if (!same && fs.existsSync(path.join(release, 'Workbarn.exe')))
      return { state: 'ready', runId: text(ready.runId), title: text(ready.title) };
  }
  const failed = read(path.join(platform, 'pending-release.failed.json'));
  if (!failed) return null;
  return { state: 'failed', runId: text(failed.runId), title: text(failed.title), error: text(failed.error) };
}
