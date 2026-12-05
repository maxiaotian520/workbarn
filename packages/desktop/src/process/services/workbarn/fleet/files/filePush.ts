/**
 * Host side of `file_push` (messages.md §9.4, §9.7): the AI or operator names
 * a host file in `source`; before classification the host reads it, refuses
 * anything under Workbarn's own data folder, larger than 1 GiB or missing,
 * and fills in `sha256`, `size` and `transferId`. On dispatch the bytes go out
 * as `file.chunk` envelopes (≤ 1 MiB raw each) on the same connection, right
 * before the signed `op.request`. The bytes are hashed again while streaming;
 * if the file changed since it was approved, the op is not sent.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import rules from '../tierRules.json';
import type { Envelope, JsonValue } from '@/common/fleet/types';

/** Largest file the agent accepts (tiers.json `v06.pushMaxBytes`, 1 GiB). */
export const PUSH_MAX_BYTES: number = rules.v06.pushMaxBytes;
/** Raw bytes per `file.chunk` (base64 on the wire). */
export const CHUNK_RAW_BYTES = 1024 * 1024;
/** Pause streaming while more than this much is queued on the socket. */
const BACKLOG_LIMIT = 8 * 1024 * 1024;
/** Give up when the socket does not drain for this long. */
const STALL_MS = 120_000;

export type PushError =
  | 'push-target-missing'
  | 'push-source-missing'
  | 'push-source-forbidden'
  | 'push-source-too-large'
  | 'push-source-changed'
  | 'device-offline';

export type PushPrepared =
  | { ok: true; params: Record<string, JsonValue> }
  | { ok: false; reason: PushError; message: string };

export type PushOptions = {
  /** Folders a source must never come from (Workbarn's data folder). */
  forbiddenRoots: readonly string[];
  /** Size limit (default PUSH_MAX_BYTES; tests lower it). */
  maxBytes?: number;
};

const isObject = (v: JsonValue): v is Record<string, JsonValue> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const fail = (reason: PushError, message: string): { ok: false; reason: PushError; message: string } => ({
  ok: false,
  reason,
  message,
});

const norm = (p: string): string => {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
};

function isUnder(child: string, root: string): boolean {
  const c = norm(child);
  const r = norm(root);
  return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

async function realOrResolved(p: string): Promise<string> {
  try {
    return await fs.promises.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

type SourceCheck = { ok: true; real: string; size: number } | { ok: false; reason: PushError; message: string };

/** Resolve `source` (following links) and check it may be pushed. */
export async function checkSource(source: unknown, opts: PushOptions): Promise<SourceCheck> {
  if (typeof source !== 'string' || !source.trim() || !path.isAbsolute(source.trim())) {
    return fail('push-source-missing', 'file_push needs `source`: an absolute path of a file on this (host) computer.');
  }
  const given = source.trim();
  let real: string;
  try {
    real = await fs.promises.realpath(given);
  } catch {
    return fail('push-source-missing', `The source file does not exist: ${given}`);
  }
  for (const root of opts.forbiddenRoots) {
    const r = await realOrResolved(root);
    if (isUnder(given, root) || isUnder(real, r)) {
      return fail('push-source-forbidden', 'Files from Workbarn’s own data folder cannot be pushed to a device.');
    }
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(real);
  } catch {
    return fail('push-source-missing', `The source file cannot be read: ${given}`);
  }
  if (!stat.isFile()) return fail('push-source-missing', `The source is not a file: ${given}`);
  if (stat.size > (opts.maxBytes ?? PUSH_MAX_BYTES)) {
    return fail('push-source-too-large', `The source file is larger than 1 GiB (${stat.size} bytes).`);
  }
  return { ok: true, real, size: stat.size };
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Fill in `source` (resolved), `sha256`, `size` and a fresh `transferId`;
 *  anything the caller supplied for those is replaced. */
export async function prepareFilePush(params: JsonValue, opts: PushOptions): Promise<PushPrepared> {
  const p = isObject(params) ? params : {};
  if (typeof p.path !== 'string' || !p.path.trim()) {
    return fail('push-target-missing', 'file_push needs `path`: where to put the file on the device.');
  }
  const src = await checkSource(p.source, opts);
  if ('reason' in src) return src;
  const sha256 = await sha256File(src.real);
  const { sha256: _s, size: _z, transferId: _t, ...rest } = p;
  return {
    ok: true,
    params: { ...rest, source: src.real, sha256, size: src.size, transferId: `t_${randomBytes(8).toString('hex')}` },
  };
}

export type StreamTarget = {
  deviceId: string;
  /** Ordered write to the device's connection; false when it is offline. */
  send: (env: Envelope) => boolean;
  /** Bytes still queued on the device's socket (0 when unknown). */
  backlog?: () => number;
  now?: () => number;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The `file.chunk` envelope (messages.md §9.4). */
export function chunkEnvelope(
  deviceId: string,
  transferId: string,
  offset: number,
  data: Buffer,
  nowMs: number
): Envelope {
  return {
    v: 1,
    id: `chunk_${transferId}_${offset}`,
    type: 'file.chunk',
    ts: new Date(nowMs).toISOString().slice(0, 19) + 'Z',
    deviceId,
    body: { transferId, offset, data: data.toString('base64') },
  };
}

/** Stream the approved file as `file.chunk` envelopes. Fails (nothing more
 *  is sent) when the device goes offline or the file no longer matches the
 *  approved size / SHA-256. An empty file is sent as one empty chunk. */
export async function streamFileChunks(
  params: JsonValue,
  target: StreamTarget,
  opts: PushOptions
): Promise<{ ok: true } | { ok: false; reason: PushError; message: string }> {
  const p = isObject(params) ? params : {};
  const transferId = typeof p.transferId === 'string' ? p.transferId : '';
  const size = typeof p.size === 'number' ? p.size : -1;
  const expected = typeof p.sha256 === 'string' ? p.sha256.toLowerCase() : '';
  const src = await checkSource(p.source, opts);
  if ('reason' in src) return src;
  if (src.size !== size || !transferId || !expected) {
    return fail('push-source-changed', 'The source file changed after it was approved.');
  }
  const now = target.now ?? Date.now;
  const hash = createHash('sha256');
  const fh = await fs.promises.open(src.real, 'r');
  try {
    let offset = 0;
    do {
      const len = Math.min(CHUNK_RAW_BYTES, size - offset);
      const buf = Buffer.alloc(len);
      const { bytesRead } = len > 0 ? await fh.read(buf, 0, len, offset) : { bytesRead: 0 };
      if (bytesRead !== len) return fail('push-source-changed', 'The source file changed while it was being sent.');
      hash.update(buf);
      // The last chunk is only sent once the whole file matched the approval.
      if (offset + len >= size && hash.copy().digest('hex') !== expected) {
        return fail('push-source-changed', 'The source file changed after it was approved.');
      }
      if (!target.send(chunkEnvelope(target.deviceId, transferId, offset, buf, now()))) {
        return fail('device-offline', 'The device went offline during the transfer.');
      }
      offset += len;
      const waitStart = Date.now();
      while ((target.backlog?.() ?? 0) > BACKLOG_LIMIT) {
        if (Date.now() - waitStart > STALL_MS) return fail('device-offline', 'The device stopped receiving data.');
        await sleep(25);
      }
    } while (offset < size);
  } finally {
    await fh.close();
  }
  return { ok: true };
}
