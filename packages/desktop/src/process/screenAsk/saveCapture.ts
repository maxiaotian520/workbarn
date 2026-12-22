/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import fs from 'node:fs';
import path from 'node:path';

/** Names tried for one second's screenshots before giving up. */
const MAX_NAMES = 100;

const two = (value: number): string => String(value).padStart(2, '0');

/** `Screenshot 2026-12-21 141530` (local time; no characters Windows refuses in a file name). */
export function captureName(at: Date): string {
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  return `Screenshot ${day} ${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
}

/**
 * Writes a marked part of the screen as a PNG into `folder` and returns its path. An existing file is never
 * overwritten: the next free name (`… (2).png`) is taken.
 */
export async function saveCapture(folder: string, bytes: Buffer, at: Date = new Date()): Promise<string> {
  await fs.promises.mkdir(folder, { recursive: true });
  const name = captureName(at);
  for (let count = 1; count <= MAX_NAMES; count++) {
    const file = path.join(folder, count === 1 ? `${name}.png` : `${name} (${count}).png`);
    try {
      // eslint-disable-next-line no-await-in-loop -- each name is tried only when the one before is taken
      await fs.promises.writeFile(file, bytes, { flag: 'wx' });
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('No free file name for the screenshot.');
}
