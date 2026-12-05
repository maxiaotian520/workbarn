/**
 * Host-side result handling for v0.6 (messages.md §9.7). Base64 blobs never
 * stay in op history (ops.json):
 *   - screenshots (`desk_screen`, `desk_input` with `screenshot`, `browser_do`
 *     `screenshot`) → `<fleet dir>\shots\<opId>.jpg`, `data` removed, `image` added;
 *     shots older than 24 h are deleted;
 *   - `file_pull` bytes → `<fleet dir>\transfers\<deviceId>\<file name>`
 *     (offset 0 starts the file, a later offset appends only when it equals the
 *     current size), `data` removed, `savedTo` added.
 */

import fs from 'node:fs';
import path from 'node:path';
import { IMAGE_KINDS } from '@/common/fleet/viewModelV06';
import type { JsonValue, Kind } from '@/common/fleet/types';

export { IMAGE_KINDS };
export const SHOTS_DIR = 'shots';
export const TRANSFERS_DIR = 'transfers';
export const SHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Old shots are swept at most this often. */
const SWEEP_EVERY_MS = 10 * 60 * 1000;
let lastSweep = 0;

export type ResultInput = {
  fleetDir: string | null;
  opId: string;
  deviceId: string;
  kind: Kind;
  params: JsonValue;
  output: string | undefined;
  nowMs?: number;
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A file-name-safe version of a name (Windows rules), never empty. */
export function safeFileName(name: string, fallback = 'file'): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*]/g, '_')
    .split('')
    .filter((ch) => ch.charCodeAt(0) >= 32)
    .join('')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 180);
  return cleaned && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(cleaned) ? cleaned : fallback;
}

/** Last segment of a Windows (or POSIX) path. */
function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? '';
}

/** Delete shots older than 24 h (best effort). */
export function sweepShots(fleetDir: string, nowMs: number = Date.now()): number {
  let removed = 0;
  const dir = path.join(fleetDir, SHOTS_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.toLowerCase().endsWith('.jpg')) continue;
    const file = path.join(dir, name);
    try {
      if (nowMs - fs.statSync(file).mtimeMs > SHOT_MAX_AGE_MS) {
        fs.rmSync(file, { force: true });
        removed += 1;
      }
    } catch {
      // ignore
    }
  }
  return removed;
}

function saveShot(o: Record<string, unknown>, input: ResultInput, now: number): void {
  const data = o.data as string;
  delete o.data;
  if (!input.fleetDir) {
    o.imageError = 'not-saved';
    return;
  }
  try {
    const dir = path.join(input.fleetDir, SHOTS_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${safeFileName(input.opId, 'op')}.jpg`);
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    o.image = file;
  } catch (e) {
    o.imageError = e instanceof Error ? e.message : String(e);
  }
  if (now - lastSweep > SWEEP_EVERY_MS) {
    lastSweep = now;
    sweepShots(input.fleetDir, now);
  }
}

function savePull(o: Record<string, unknown>, input: ResultInput): void {
  const data = o.data as string;
  delete o.data;
  if (!input.fleetDir) {
    o.saveError = 'not-saved';
    return;
  }
  const source = isObject(input.params) && typeof input.params.path === 'string' ? input.params.path : '';
  const name = safeFileName(baseName(source));
  const dir = path.join(input.fleetDir, TRANSFERS_DIR, safeFileName(input.deviceId, 'device'));
  const file = path.join(dir, name);
  const offset = typeof o.offset === 'number' && Number.isFinite(o.offset) ? o.offset : 0;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const bytes = Buffer.from(data, 'base64');
    if (offset === 0) {
      fs.writeFileSync(file, bytes);
    } else {
      const current = fs.existsSync(file) ? fs.statSync(file).size : -1;
      if (current !== offset) {
        o.saveError = `offset-mismatch: have ${Math.max(current, 0)} bytes, chunk starts at ${offset}`;
        return;
      }
      fs.appendFileSync(file, bytes);
    }
    o.savedTo = file;
  } catch (e) {
    o.saveError = e instanceof Error ? e.message : String(e);
  }
}

/** Post-process one op result output; returns the output to keep (unchanged
 *  for kinds and outputs that carry no blob). */
export function processResultOutput(input: ResultInput): string | undefined {
  const { output, kind } = input;
  if (typeof output !== 'string' || (!IMAGE_KINDS.has(kind) && kind !== 'file_pull')) return output;
  let o: unknown;
  try {
    o = JSON.parse(output);
  } catch {
    return output;
  }
  if (!isObject(o)) return output;
  // Paths are only ever added by the host; never trust ones the agent sent.
  delete o.image;
  delete o.savedTo;
  const now = input.nowMs ?? Date.now();
  if (IMAGE_KINDS.has(kind) && typeof o.data === 'string' && o.format === 'jpeg') {
    saveShot(o, input, now);
  } else if (kind === 'file_pull' && typeof o.data === 'string') {
    savePull(o, input);
  }
  return JSON.stringify(o);
}

/** Test-only: forget the last sweep time. */
export function __resetShotSweepForTests(): void {
  lastSweep = 0;
}
