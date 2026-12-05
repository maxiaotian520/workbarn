import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXPLAIN_IMAGE_MAX_AGE_DAYS,
  sweepExplainImages,
} from '@/process/services/workbarn/improvement/maintenance/explainImages';

const DAY_MS = 24 * 60 * 60 * 1000;
// Whole seconds, so every modification time set below is stored exactly by the file system.
const NOW = new Date('2026-12-01T12:00:00.000Z');

const folders: string[] = [];
const folder = async (): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'workbarn-explain-images-'));
  folders.push(dir);
  return dir;
};
/** Writes `file` and sets its modification time to `ageMs` before `NOW`. */
const aged = async (file: string, ageMs: number): Promise<string> => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, 'x');
  const time = new Date(NOW.getTime() - ageMs);
  await fs.utimes(file, time, time);
  return file;
};
const exists = (file: string): Promise<boolean> =>
  fs.stat(file).then(
    () => true,
    () => false
  );

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(folders.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('sweepExplainImages', () => {
  it('keeps images for 15 days by default', () => {
    expect(EXPLAIN_IMAGE_MAX_AGE_DAYS).toBe(15);
  });

  it('deletes images older than the limit and returns their paths', async () => {
    const dir = await folder();
    const names = ['a.png', 'b.jpg', 'c.jpeg', 'd.webp', 'e.gif', 'f.svg', 'G.PNG'];
    const old = await Promise.all(names.map((name) => aged(path.join(dir, name), 16 * DAY_MS)));

    const removed = await sweepExplainImages(dir, NOW);

    expect(removed.toSorted()).toEqual(old.toSorted());
    expect(await Promise.all(old.map(exists))).toEqual(old.map(() => false));
  });

  it('keeps images newer than the limit', async () => {
    const dir = await folder();
    const fresh = await aged(path.join(dir, 'fresh.png'), 0);
    const recent = await aged(path.join(dir, 'recent.png'), 14 * DAY_MS);

    expect(await sweepExplainImages(dir, NOW)).toEqual([]);
    expect(await exists(fresh)).toBe(true);
    expect(await exists(recent)).toBe(true);
  });

  it('never touches the keep folder or any other sub-folder', async () => {
    const dir = await folder();
    const kept = await aged(path.join(dir, 'keep', 'old.png'), 400 * DAY_MS);
    const nested = await aged(path.join(dir, 'other', 'deep', 'old.png'), 400 * DAY_MS);
    // A folder whose name looks like an image is still a folder.
    const inFolder = await aged(path.join(dir, 'folder.png', 'old.png'), 400 * DAY_MS);
    const old = await aged(path.join(dir, 'old.png'), 400 * DAY_MS);

    expect(await sweepExplainImages(dir, NOW)).toEqual([old]);
    expect(await exists(kept)).toBe(true);
    expect(await exists(nested)).toBe(true);
    expect(await exists(inFolder)).toBe(true);
  });

  it('keeps old files that are not images', async () => {
    const dir = await folder();
    const others = await Promise.all(
      ['notes.txt', 'data.json', 'page.html', 'png', 'image.png.bak'].map((name) =>
        aged(path.join(dir, name), 400 * DAY_MS)
      )
    );

    expect(await sweepExplainImages(dir, NOW)).toEqual([]);
    expect(await Promise.all(others.map(exists))).toEqual(others.map(() => true));
  });

  it('returns an empty list for a missing folder and does not create it', async () => {
    const dir = path.join(await folder(), 'explain-images');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await sweepExplainImages(dir, NOW)).toEqual([]);
    expect(await exists(dir)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps an image exactly at the limit and deletes one a second older', async () => {
    const dir = await folder();
    const boundary = await aged(path.join(dir, 'boundary.png'), 15 * DAY_MS);
    const justOver = await aged(path.join(dir, 'just-over.png'), 15 * DAY_MS + 1000);
    const justUnder = await aged(path.join(dir, 'just-under.png'), 15 * DAY_MS - 1000);

    expect(await sweepExplainImages(dir, NOW)).toEqual([justOver]);
    expect(await exists(boundary)).toBe(true);
    expect(await exists(justUnder)).toBe(true);
  });

  it('honours a custom limit', async () => {
    const dir = await folder();
    const threeDays = await aged(path.join(dir, 'three.png'), 3 * DAY_MS);
    const oneDay = await aged(path.join(dir, 'one.png'), DAY_MS);

    expect(await sweepExplainImages(dir, NOW, 2)).toEqual([threeDays]);
    expect(await exists(oneDay)).toBe(true);
  });

  it('logs a warning and carries on when one image cannot be deleted', async () => {
    const dir = await folder();
    const locked = await aged(path.join(dir, 'locked.png'), 30 * DAY_MS);
    const old = await aged(path.join(dir, 'old.png'), 30 * DAY_MS);
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, 'unlink').mockImplementation(async (file) => {
      if (String(file) === locked) throw Object.assign(new Error('file is in use'), { code: 'EBUSY' });
      await unlink(file);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await sweepExplainImages(dir, NOW)).toEqual([old]);
    expect(await exists(locked)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0].join(' ')).toContain('locked.png');
  });
});
