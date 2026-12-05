import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/** Explanation images are kept this many days unless the user asked to keep them (moved into `keep/`). */
export const EXPLAIN_IMAGE_MAX_AGE_DAYS = 15;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg']);
const DAY_MS = 24 * 60 * 60 * 1000;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const missing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/**
 * Deletes the explanation images directly inside `dir` whose modification time is more than `maxAgeDays` before
 * `now`, and returns the paths it deleted.
 *
 * Only regular image files (png / jpg / jpeg / webp / gif / svg) at the top level are considered: sub-folders
 * (including `keep/`, where images the user wants to keep live) and other files are never touched. An image exactly
 * `maxAgeDays` old is kept. A missing folder gives an empty list and is not created. Nothing here throws: a file that
 * cannot be read or deleted is logged as a warning and skipped.
 */
export async function sweepExplainImages(
  dir: string,
  now: Date,
  maxAgeDays: number = EXPLAIN_IMAGE_MAX_AGE_DAYS
): Promise<string[]> {
  const cutoff = now.getTime() - maxAgeDays * DAY_MS;
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (!missing(error)) console.warn('[explain-images] could not read', dir, message(error));
    return [];
  }
  const sweepOne = async (file: string): Promise<string | null> => {
    try {
      // Whole milliseconds, so a file exactly at the limit is not lost to sub-millisecond rounding.
      if ((await fs.stat(file)).mtime.getTime() >= cutoff) return null;
      await fs.unlink(file);
      return file;
    } catch (error) {
      if (!missing(error)) console.warn('[explain-images] could not delete', file, message(error));
      return null;
    }
  };
  const results = await Promise.all(
    entries
      // `isFile` is false for folders and links, so `keep/` and anything linked elsewhere stay as they are.
      .filter((entry) => entry.isFile() && IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => sweepOne(path.join(dir, entry.name)))
  );
  return results.filter((file): file is string => file !== null);
}
