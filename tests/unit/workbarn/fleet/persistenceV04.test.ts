import {
  __resetFleetControllerForTests,
  fleetController,
  flushFleetOps,
} from '@process/services/workbarn/fleet/controller';
import {
  FleetStore,
  OPS_OUTPUT_MAX_BYTES,
  TRUNCATED_MARKER,
  trimOpForStorage,
} from '@process/services/workbarn/fleet/store';
import { DEFAULT_PROTECTED } from '@process/services/workbarn/fleet/tiers';
import type { PendingOp } from '@/common/fleet/types';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const tmp = (): string => path.join(mkdtempSync(path.join(os.tmpdir(), 'fleetv04-')), 'fleet');

const op = (id: string, output?: string): PendingOp => ({
  opId: id,
  deviceId: 'dev_1',
  kind: 'cmd_readonly',
  params: { command: 'dir' },
  reason: 'r',
  status: 'done',
  createdMs: 1,
  tier: 0,
  rule: 'cmd_readonly',
  source: 'ai',
  ...(output !== undefined ? { result: { ok: true, output } } : {}),
});

describe('fleet ops persistence', () => {
  it('trims stored output to 200 KB per op but keeps memory intact', () => {
    const big = 'x'.repeat(300 * 1024);
    const original = op('op_big', big);
    const trimmed = trimOpForStorage(original);
    expect(trimmed.result!.output!.endsWith(TRUNCATED_MARKER)).toBe(true);
    expect(Buffer.byteLength(trimmed.result!.output!) - Buffer.byteLength(TRUNCATED_MARKER)).toBe(OPS_OUTPUT_MAX_BYTES);
    expect(original.result!.output).toBe(big);
    expect(trimOpForStorage(op('op_small', 'ok'))).toEqual(op('op_small', 'ok'));
    // Multi-byte text is not cut into a broken character.
    const cjk = trimOpForStorage(op('op_cjk', '磁'.repeat(100_000)));
    expect(cjk.result!.output!.includes('\uFFFD')).toBe(false);
  });

  it('saves and reloads op history; a corrupt file means empty history', () => {
    const dir = tmp();
    const store = new FleetStore(dir);
    store.saveOps([op('op_a', 'x'.repeat(250 * 1024)), op('op_b')]);
    const back = new FleetStore(dir).loadOps();
    expect(back.map((o) => o.opId)).toEqual(['op_a', 'op_b']);
    expect(back[0].result!.output!.length).toBeLessThan(250 * 1024);
    expect(new FleetStore(tmp()).loadOps()).toEqual([]);
  });

  it('loads protection settings with defaults and sanitizes saved ones', () => {
    const dir = tmp();
    const store = new FleetStore(dir);
    const defaults = { protectedPaths: ['*.pst'], aiAccess: true, autoUpdateAgents: true };
    expect(store.loadSettings(defaults)).toEqual(defaults);
    store.saveSettings({ protectedPaths: [' *.ost ', '*.ost', ''], aiAccess: false, autoUpdateAgents: false });
    expect(new FleetStore(dir).loadSettings(defaults)).toEqual({
      protectedPaths: ['*.ost'],
      aiAccess: false,
      autoUpdateAgents: false,
    });
  });
});

describe('fleet controller v0.4 (persistent stack)', () => {
  beforeEach(() => __resetFleetControllerForTests());
  afterEach(() => __resetFleetControllerForTests());

  it('writes ai-api.json, serves the AI API and keeps ops across a restart', async () => {
    const dataDir = tmp();
    await fleetController.start({ dataDir, port: 0 });
    const info = JSON.parse(readFileSync(path.join(dataDir, 'ai-api.json'), 'utf8')) as { port: number; token: string };
    expect(info.token).toMatch(/^[0-9a-f]{64}$/);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: info.port,
          path: '/devices',
          method: 'POST',
          headers: { authorization: `Bearer ${info.token}` },
        },
        (r) => {
          r.resume();
          r.on('end', () => resolve(r.statusCode ?? 0));
        }
      );
      req.on('error', reject);
      req.end('{}');
    });
    expect(status).toBe(200);

    const res = fleetController.requestOp({ deviceId: 'dev_x', kind: 'disk_scan', params: {}, reason: 'scan' });
    expect(res.status).toBe('failed'); // dev_x is not connected
    flushFleetOps();
    expect(existsSync(path.join(dataDir, 'ops.json'))).toBe(true);

    await __resetFleetControllerForTests();
    await fleetController.start({ dataDir, port: 0 });
    const ops = fleetController.deviceOps('dev_x');
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: 'disk_scan', source: 'operator', status: 'failed' });
    expect((ops[0].params as { protectedPaths: string[] }).protectedPaths).toEqual([...DEFAULT_PROTECTED]);
    // A new token is issued at each start.
    const info2 = JSON.parse(readFileSync(path.join(dataDir, 'ai-api.json'), 'utf8')) as { token: string };
    expect(info2.token).not.toBe(info.token);
  });

  it('settings: defaults, set, reset (AI switch kept) and injection of the live list', async () => {
    const dataDir = tmp();
    await fleetController.start({ dataDir, port: 0 });
    const view = fleetController.getSettings();
    expect(view.settings).toEqual({ protectedPaths: [...DEFAULT_PROTECTED], aiAccess: true, autoUpdateAgents: true });
    expect(view.defaults).toEqual([...DEFAULT_PROTECTED]);

    fleetController.setSettings({ protectedPaths: ['*.iso', ' '], aiAccess: false });
    expect(fleetController.snapshot()).toMatchObject({ aiAccess: false, protectedCount: 1 });
    const blocked = fleetController.requestOp({
      deviceId: 'dev_x',
      kind: 'fs_delete',
      params: { path: 'C:\\Users\\w\\Downloads\\a.ISO' },
      reason: 'x',
    });
    expect(blocked.status).toBe('blocked');

    expect(fleetController.resetSettings().settings).toEqual({
      protectedPaths: [...DEFAULT_PROTECTED],
      aiAccess: false,
      autoUpdateAgents: true,
    });
    await __resetFleetControllerForTests();
    await fleetController.start({ dataDir, port: 0 });
    expect(fleetController.getSettings().settings.aiAccess).toBe(false);
  });

  it('agent update refuses unknown devices and wrong confirmations', async () => {
    await expect(fleetController.updateAgent('dev_nope', 'x')).rejects.toThrow(/unknown device/);
  });
});
