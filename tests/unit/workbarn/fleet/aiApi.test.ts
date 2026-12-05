import { AI_TIER0_PER_MINUTE, FleetAiApi } from '@process/services/workbarn/fleet/aiApi';
import { HostKeyStore } from '@process/services/workbarn/fleet/keystore';
import { DeviceRegistry } from '@process/services/workbarn/fleet/registry';
import { FleetService, type AuditEvent } from '@process/services/workbarn/fleet/service';
import type { FleetSettings } from '@/common/fleet/ipcTypes';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-11-05T10:00:00Z');

function setup() {
  const registry = new DeviceRegistry();
  const { device } = registry.enroll(registry.issueEnrollmentCode(NOW), 'PC-A', { hostname: 'pc-a' }, NOW);
  const audit: AuditEvent[] = [];
  const settings: FleetSettings = { protectedPaths: ['*.pst'], aiAccess: true, autoUpdateAgents: true };
  const svc = new FleetService(HostKeyStore.generate(), registry, {
    send: () => true,
    protectedPaths: () => settings.protectedPaths,
    audit: (e) => audit.push(e),
  });
  let now = NOW;
  const api = new FleetAiApi({ service: svc, settings: () => settings, now: () => now }, 'ab'.repeat(32));
  const auth = `Bearer ${'ab'.repeat(32)}`;
  const call = (path: string, body: unknown = {}, authorization: string | undefined = auth) =>
    api.handle({ method: 'POST', path, authorization, body: JSON.stringify(body) });
  return { api, svc, registry, deviceId: device.id, audit, settings, call, setNow: (n: number) => (now = n) };
}

let live: FleetAiApi | null = null;
afterEach(async () => {
  await live?.close();
  live = null;
});

describe('fleet AI API (rules.md §15.5)', () => {
  it('requires the bearer token and refuses browsers', () => {
    const { call, api } = setup();
    expect(call('/devices', {}, '').status).toBe(401);
    expect(call('/devices', {}, 'Basic abc').status).toBe(401);
    expect(call('/devices', {}, `Bearer ${'cd'.repeat(32)}`).status).toBe(401);
    expect(
      api.handle({
        method: 'POST',
        path: '/devices',
        authorization: `Bearer ${'ab'.repeat(32)}`,
        origin: 'http://evil',
        body: '',
      }).status
    ).toBe(403);
    expect(call('/devices').status).toBe(200);
  });

  it('is fully off (403 with a clear message) when the operator disables AI access', () => {
    const { call, settings, deviceId } = setup();
    settings.aiAccess = false;
    for (const path of ['/devices', '/request', '/op']) {
      const res = call(path, { deviceId, kind: 'info', reason: 'x' });
      expect(res.status).toBe(403);
      expect(String(res.body.error)).toMatch(/turned off/);
    }
  });

  it('lists devices with the documented fields', () => {
    const { call, deviceId } = setup();
    const res = call('/devices');
    const devices = res.body.devices as Record<string, unknown>[];
    expect(devices[0]).toMatchObject({ id: deviceId, name: 'PC-A', hostname: 'pc-a', online: true, paused: false });
    expect(Object.keys(devices[0]).toSorted()).toEqual(
      [
        'account',
        'agentVersion',
        'browserUntil',
        'capabilities',
        'deskUntil',
        'hostname',
        'id',
        'ip',
        'maintWindowUntil',
        'metrics',
        'name',
        'online',
        'paused',
        'tailscale',
      ].toSorted()
    );
  });

  it('records AI requests with source ai; tier >= 1 waits for the operator', () => {
    const { call, deviceId, audit, svc } = setup();
    const read = call('/request', { deviceId, kind: 'disk_scan', params: {}, reason: 'disk nearly full' });
    expect(read.body).toMatchObject({ status: 'sent', tier: 0, blockedReason: null });
    const clean = call('/request', {
      deviceId,
      kind: 'disk_cleanup',
      params: { categories: ['recycle_bin'] },
      reason: 'free',
    });
    expect(clean.body).toMatchObject({ status: 'awaiting_approval', tier: 2 });
    const protectedFile = call('/request', {
      deviceId,
      kind: 'fs_delete',
      params: { path: 'C:\\Users\\w\\a.pst', protectedPaths: [] },
      reason: 'x',
    });
    expect(protectedFile.body).toMatchObject({ status: 'blocked', tier: 3, blockedReason: 'operator-protected' });
    expect(
      audit.filter((e) => e.type.startsWith('op.requested') || e.type === 'op.blocked').every((e) => e.source === 'ai')
    ).toBe(true);
    const op = call('/op', { opId: String(read.body.opId) });
    expect(op.status).toBe(200);
    expect((op.body.op as { source: string }).source).toBe('ai');
    expect(svc.getOp(String(clean.body.opId))?.source).toBe('ai');
  });

  it('rejects unknown kinds, unknown devices, missing reasons and bad params', () => {
    const { call, deviceId } = setup();
    expect(call('/request', { deviceId, kind: 'format_disk', reason: 'x' }).status).toBe(400);
    expect(call('/request', { deviceId: 'dev_nope', kind: 'info', reason: 'x' }).status).toBe(404);
    expect(call('/request', { deviceId, kind: 'info', reason: '  ' }).status).toBe(400);
    expect(call('/request', { deviceId, kind: 'info', params: [1], reason: 'x' }).status).toBe(400);
    expect(call('/op', { opId: 'op_nope' }).status).toBe(404);
    expect(call('/approve', { opId: 'x' }).status).toBe(404);
    expect(call('/settings', {}).status).toBe(404);
  });

  it(`limits tier-0 AI requests to ${AI_TIER0_PER_MINUTE} per device per minute`, () => {
    const { call, deviceId, setNow } = setup();
    for (let i = 0; i < AI_TIER0_PER_MINUTE; i++) {
      expect(call('/request', { deviceId, kind: 'info', reason: 'x' }).status).toBe(200);
    }
    const limited = call('/request', { deviceId, kind: 'info', reason: 'x' });
    expect(limited.status).toBe(429);
    expect(limited.body.retryAfterSeconds).toBeGreaterThan(0);
    // Change requests are not counted against the read-only budget.
    expect(
      call('/request', { deviceId, kind: 'fs_delete', params: { path: 'C:\\Users\\w\\a' }, reason: 'x' }).status
    ).toBe(200);
    setNow(NOW + 61_000);
    expect(call('/request', { deviceId, kind: 'info', reason: 'x' }).status).toBe(200);
  });

  it('serves HTTP on 127.0.0.1 only', async () => {
    const { api } = setup();
    live = api;
    const port = await api.listen();
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: '/devices',
          method: 'POST',
          headers: { authorization: `Bearer ${'ab'.repeat(32)}`, 'content-type': 'application/json' },
        },
        (r) => {
          let body = '';
          r.on('data', (c) => (body += c));
          r.on('end', () => resolve({ status: r.statusCode ?? 0, body }));
        }
      );
      req.on('error', reject);
      req.end('{}');
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).devices).toHaveLength(1);
  });
});
