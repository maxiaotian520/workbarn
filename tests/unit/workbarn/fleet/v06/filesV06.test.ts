import { workbarnDataRoots } from '@process/services/workbarn/fleet/controller';
import { CHUNK_RAW_BYTES, prepareFilePush, streamFileChunks } from '@process/services/workbarn/fleet/files/filePush';
import { fleetOpContent } from '@process/services/workbarn/fleet/files/mcpImage';
import {
  __resetShotSweepForTests,
  processResultOutput,
  sweepShots,
} from '@process/services/workbarn/fleet/files/resultFiles';
import { HostKeyStore } from '@process/services/workbarn/fleet/keystore';
import { DeviceRegistry } from '@process/services/workbarn/fleet/registry';
import { FleetService } from '@process/services/workbarn/fleet/service';
import type { Envelope, JsonValue, PendingOp } from '@/common/fleet/types';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-12-04T10:00:00Z');
const dirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetv06-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  __resetShotSweepForTests();
});

const body = (e: Envelope) => e.body as Record<string, JsonValue>;
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

function pushStack(root: string) {
  const fleetDir = path.join(root, 'data', 'desktop', 'fleet');
  fs.mkdirSync(fleetDir, { recursive: true });
  const pushOpts = { forbiddenRoots: workbarnDataRoots(fleetDir) };
  const registry = new DeviceRegistry();
  const { device } = registry.enroll(registry.issueEnrollmentCode(NOW), 'PC-A', {}, NOW);
  registry.markSeen(device.id, NOW, { capabilities: ['files'] });
  const sent: Envelope[] = [];
  let online = true;
  const send = (e: Envelope): boolean => {
    if (!online) return false;
    sent.push(e);
    return true;
  };
  const svc = new FleetService(HostKeyStore.generate(), registry, {
    send: (_id, e) => send(e),
    now: () => NOW,
    preparePush: (params) => prepareFilePush(params, pushOpts),
    streamPush: (deviceId, params) => streamFileChunks(params, { deviceId, send, now: () => NOW }, pushOpts),
  });
  const push = (params: Record<string, unknown>) =>
    svc.requestOpAsync({
      deviceId: device.id,
      kind: 'file_push',
      params: params as JsonValue,
      reason: 'r',
      nowMs: NOW,
    });
  return { svc, sent, push, fleetDir, deviceId: device.id, goOffline: () => (online = false) };
}

describe('fleet v0.6: file_push (messages.md §9.4, §9.7)', () => {
  it('fills sha256 / size / transferId from the host file, replacing caller values', async () => {
    const root = tmp();
    const src = path.join(root, 'setup.exe');
    const data = Buffer.from('hello fleet');
    fs.writeFileSync(src, data);
    const r = await prepareFilePush(
      { source: src, path: 'C:\\Users\\w\\Downloads\\setup.exe', sha256: 'bad', size: 1, transferId: 'mine' },
      { forbiddenRoots: [] }
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.params.sha256).toBe(sha(data));
    expect(r.params.size).toBe(data.length);
    expect(r.params.transferId).toMatch(/^[a-z0-9_-]{1,64}$/);
    expect(r.params.transferId).not.toBe('mine');
    expect(r.params.source).toBe(fs.realpathSync(src));
  });

  it('refuses a missing source, a source under the data folder and one over the limit', async () => {
    const root = tmp();
    const fleetDir = path.join(root, 'data', 'desktop', 'fleet');
    fs.mkdirSync(fleetDir, { recursive: true });
    expect(workbarnDataRoots(fleetDir)).toEqual([path.join(root, 'data')]);
    const secret = path.join(root, 'data', 'memory.db');
    fs.writeFileSync(secret, 'x');
    const big = path.join(root, 'big.bin');
    fs.writeFileSync(big, Buffer.alloc(32));
    const opts = { forbiddenRoots: workbarnDataRoots(fleetDir), maxBytes: 16 };
    const target = 'C:\\Users\\w\\a';
    expect(await prepareFilePush({ path: target }, opts)).toMatchObject({ ok: false, reason: 'push-source-missing' });
    expect(await prepareFilePush({ path: target, source: path.join(root, 'nope') }, opts)).toMatchObject({
      ok: false,
      reason: 'push-source-missing',
    });
    expect(await prepareFilePush({ path: target, source: secret }, opts)).toMatchObject({
      ok: false,
      reason: 'push-source-forbidden',
    });
    expect(await prepareFilePush({ path: target, source: big }, opts)).toMatchObject({
      ok: false,
      reason: 'push-source-too-large',
    });
    expect(await prepareFilePush({ source: big }, opts)).toMatchObject({ ok: false, reason: 'push-target-missing' });
  });

  it('a refused source becomes a blocked op with a clear error; nothing is sent', async () => {
    const root = tmp();
    const { push, sent, fleetDir } = pushStack(root);
    const op = await push({ source: path.join(fleetDir, 'ops.json'), path: 'C:\\Users\\w\\a' });
    expect(op).toMatchObject({ status: 'blocked', blockedReason: 'push-source-missing' });
    fs.writeFileSync(path.join(fleetDir, 'ops.json'), '{}');
    const op2 = await push({ source: path.join(fleetDir, 'ops.json'), path: 'C:\\Users\\w\\a' });
    expect(op2).toMatchObject({ status: 'blocked', blockedReason: 'push-source-forbidden' });
    expect(op2.result?.error).toMatch(/data folder/);
    expect(sent).toHaveLength(0);
  });

  it('a file_push that skipped host preparation is blocked', () => {
    const { svc, deviceId } = pushStack(tmp());
    const op = svc.requestOp({
      deviceId,
      kind: 'file_push',
      params: { source: 'C:\\x', path: 'C:\\Users\\w\\a', sha256: 'ab', size: 1, transferId: 't' },
      reason: 'r',
      nowMs: NOW,
    });
    expect(op).toMatchObject({ status: 'blocked', blockedReason: 'push-not-prepared' });
  });

  it('streams ordered file.chunk envelopes (<= 1 MiB each) right before the signed op', async () => {
    const root = tmp();
    const { push, sent, svc } = pushStack(root);
    const data = Buffer.alloc(CHUNK_RAW_BYTES * 2 + 1234);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    const src = path.join(root, 'payload.bin');
    fs.writeFileSync(src, data);
    const op = await push({ source: src, path: 'C:\\Users\\w\\payload.bin' });
    expect(op.tier).toBe(0);
    await svc.whenTransferred(op.opId);
    expect(sent.map((e) => e.type)).toEqual(['file.chunk', 'file.chunk', 'file.chunk', 'op.request']);
    const chunks = sent.slice(0, 3).map(body);
    const transferId = (op.params as Record<string, JsonValue>).transferId;
    expect(chunks.map((c) => c.offset)).toEqual([0, CHUNK_RAW_BYTES, CHUNK_RAW_BYTES * 2]);
    expect(chunks.every((c) => c.transferId === transferId)).toBe(true);
    const joined = Buffer.concat(chunks.map((c) => Buffer.from(String(c.data), 'base64')));
    expect(joined.equals(data)).toBe(true);
    expect(Math.max(...chunks.map((c) => Buffer.from(String(c.data), 'base64').length))).toBeLessThanOrEqual(
      CHUNK_RAW_BYTES
    );
    const request = body(sent[3]);
    expect(request.kind).toBe('file_push');
    expect((request.params as Record<string, JsonValue>).sha256).toBe(sha(data));
    expect(svc.getOp(op.opId)?.status).toBe('sent');
  });

  it('an empty file is one empty chunk', async () => {
    const root = tmp();
    const { push, sent, svc } = pushStack(root);
    const src = path.join(root, 'empty.txt');
    fs.writeFileSync(src, '');
    const op = await push({ source: src, path: 'C:\\Users\\w\\empty.txt' });
    await svc.whenTransferred(op.opId);
    expect(sent.map((e) => e.type)).toEqual(['file.chunk', 'op.request']);
    expect(body(sent[0])).toMatchObject({ offset: 0, data: '' });
  });

  it('a file changed after approval is not sent (op fails)', async () => {
    const root = tmp();
    const { push, sent, svc } = pushStack(root);
    const src = path.join(root, 'app.ini');
    fs.writeFileSync(src, 'a=1');
    const op = await push({ source: src, path: 'C:\\Users\\w\\app.ini', overwrite: true });
    expect(op).toMatchObject({ status: 'awaiting_approval', tier: 1 });
    fs.writeFileSync(src, 'a=2');
    svc.approve(op.opId, NOW);
    expect(svc.dispatch(op.opId, NOW)).toBe(true);
    await svc.whenTransferred(op.opId);
    expect(svc.getOp(op.opId)).toMatchObject({ status: 'failed' });
    expect(svc.getOp(op.opId)?.result?.error).toMatch(/push-source-changed/);
    expect(sent.some((e) => e.type === 'op.request')).toBe(false);
  });

  it('an offline device fails the transfer', async () => {
    const root = tmp();
    const { push, svc, goOffline } = pushStack(root);
    const src = path.join(root, 'a.txt');
    fs.writeFileSync(src, 'x');
    goOffline();
    const op = await push({ source: src, path: 'C:\\Users\\w\\a.txt' });
    await svc.whenTransferred(op.opId);
    expect(svc.getOp(op.opId)?.result?.error).toMatch(/device-offline/);
  });
});

const op = (
  kind: PendingOp['kind'],
  params: JsonValue = {}
): Pick<PendingOp, 'opId' | 'deviceId' | 'kind' | 'params'> => ({
  opId: 'op_abc_1',
  deviceId: 'dev_1_ab',
  kind,
  params,
});

describe('fleet v0.6: result files (messages.md §9.7)', () => {
  it('saves screenshots to shots/<opId>.jpg and drops the base64', () => {
    const fleetDir = tmp();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const output = JSON.stringify({ format: 'jpeg', width: 10, height: 5, data: jpeg.toString('base64') });
    const out = processResultOutput({ fleetDir, ...op('desk_screen'), output });
    const parsed = JSON.parse(out ?? '{}') as Record<string, unknown>;
    expect(parsed.data).toBeUndefined();
    expect(parsed.width).toBe(10);
    expect(parsed.image).toBe(path.join(fleetDir, 'shots', 'op_abc_1.jpg'));
    expect(fs.readFileSync(String(parsed.image)).equals(jpeg)).toBe(true);
  });

  it('ignores image / savedTo paths sent by the agent and non-image outputs', () => {
    const fleetDir = tmp();
    const fake = JSON.stringify({ done: 3, image: 'C:\\secret.jpg' });
    expect(JSON.parse(processResultOutput({ fleetDir, ...op('desk_input'), output: fake }) ?? '{}')).toEqual({
      done: 3,
    });
    expect(processResultOutput({ fleetDir, ...op('browser_do'), output: 'not json' })).toBe('not json');
    const info = JSON.stringify({ image: 'x', data: 'AAAA' });
    expect(processResultOutput({ fleetDir, ...op('info'), output: info })).toBe(info);
  });

  it('file_pull: offset 0 starts the file, the next chunk appends only at the current size', () => {
    const fleetDir = tmp();
    const params = { path: 'C:\\Users\\w\\Logs\\app.log' };
    const chunk = (offset: number, text: string): Record<string, unknown> =>
      JSON.parse(
        processResultOutput({
          fleetDir,
          ...op('file_pull', params),
          output: JSON.stringify({
            size: 6,
            offset,
            length: text.length,
            eof: false,
            data: Buffer.from(text).toString('base64'),
          }),
        }) ?? '{}'
      ) as Record<string, unknown>;
    const first = chunk(0, 'abc');
    const file = path.join(fleetDir, 'transfers', 'dev_1_ab', 'app.log');
    expect(first).toMatchObject({ savedTo: file, offset: 0 });
    expect(first.data).toBeUndefined();
    expect(chunk(3, 'def').savedTo).toBe(file);
    expect(fs.readFileSync(file, 'utf8')).toBe('abcdef');
    const wrong = chunk(10, 'zzz');
    expect(wrong.savedTo).toBeUndefined();
    expect(String(wrong.saveError)).toMatch(/offset-mismatch/);
    expect(fs.readFileSync(file, 'utf8')).toBe('abcdef');
  });

  it('sweeps shots older than 24 h', () => {
    const fleetDir = tmp();
    const shots = path.join(fleetDir, 'shots');
    fs.mkdirSync(shots);
    fs.writeFileSync(path.join(shots, 'op_old_1.jpg'), 'x');
    fs.writeFileSync(path.join(shots, 'op_new_1.jpg'), 'x');
    const old = (NOW - 25 * 3600_000) / 1000;
    fs.utimesSync(path.join(shots, 'op_old_1.jpg'), old, old);
    const recent = (NOW - 3600_000) / 1000;
    fs.utimesSync(path.join(shots, 'op_new_1.jpg'), recent, recent);
    expect(sweepShots(fleetDir, NOW)).toBe(1);
    expect(fs.readdirSync(shots)).toEqual(['op_new_1.jpg']);
  });

  it('the service stores the post-processed output (ops.json never holds the blob)', () => {
    const fleetDir = tmp();
    const registry = new DeviceRegistry();
    const { device } = registry.enroll(registry.issueEnrollmentCode(NOW), 'PC-A', {}, NOW);
    registry.markSeen(device.id, NOW, { capabilities: ['desk'] });
    const svc = new FleetService(HostKeyStore.generate(), registry, {
      send: () => true,
      processResult: (o, output) => processResultOutput({ fleetDir, ...o, output }),
    });
    const shot = svc.requestOp({ deviceId: device.id, kind: 'desk_screen', params: {}, reason: 'r', nowMs: NOW });
    svc.handleAgentMessage(
      {
        v: 1,
        id: 'e',
        type: 'op.result',
        ts: 't',
        deviceId: device.id,
        body: { op_id: shot.opId, ok: true, output: JSON.stringify({ format: 'jpeg', data: 'AQID' }) },
      },
      NOW
    );
    const stored = svc.getOp(shot.opId)?.result?.output ?? '';
    expect(stored).not.toContain('AQID');
    expect(JSON.parse(stored).image).toBe(path.join(fleetDir, 'shots', `${shot.opId}.jpg`));
  });
});

const withImage = (kind: string, image: string) => ({
  op: { kind, result: { ok: true, output: JSON.stringify({ image }) } },
});

describe('fleet v0.6: fleet_op MCP content', () => {
  it('returns the screenshot as image content next to the JSON text', () => {
    const fleetDir = tmp();
    const shots = path.join(fleetDir, 'shots');
    fs.mkdirSync(shots);
    const file = path.join(shots, 'op_abc_1.jpg');
    fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff]));
    const value = {
      op: {
        opId: 'op_abc_1',
        kind: 'desk_screen',
        status: 'done',
        result: { ok: true, output: JSON.stringify({ image: file }) },
      },
    };
    const content = fleetOpContent(value);
    expect(content).toHaveLength(2);
    expect(content[0]).toEqual({ type: 'text', text: JSON.stringify(value) });
    expect(content[1]).toEqual({
      type: 'image',
      data: Buffer.from([0xff, 0xd8, 0xff]).toString('base64'),
      mimeType: 'image/jpeg',
    });
  });

  it('only inlines shots/op_*.jpg of image kinds', () => {
    const fleetDir = tmp();
    const other = path.join(fleetDir, 'secret.jpg');
    fs.writeFileSync(other, 'x');
    expect(fleetOpContent(withImage('desk_screen', other))).toHaveLength(1);
    expect(fleetOpContent(withImage('info', path.join(fleetDir, 'shots', 'op_x.jpg')))).toHaveLength(1);
    // A swept (missing) shot falls back to text only.
    expect(fleetOpContent(withImage('desk_screen', path.join(fleetDir, 'shots', 'op_gone_1.jpg')))).toHaveLength(1);
    expect(
      fleetOpContent({ op: { kind: 'desk_screen', result: { ok: false, error: 'no-desk-session' } } })
    ).toHaveLength(1);
  });
});
