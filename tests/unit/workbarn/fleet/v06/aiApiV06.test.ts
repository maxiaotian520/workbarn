import { AI_INTERACTIVE_PER_MINUTE, AI_TIER0_PER_MINUTE, FleetAiApi } from '@process/services/workbarn/fleet/aiApi';
import { prepareFilePush } from '@process/services/workbarn/fleet/files/filePush';
import { HostKeyStore } from '@process/services/workbarn/fleet/keystore';
import { DeviceRegistry } from '@process/services/workbarn/fleet/registry';
import { FleetService } from '@process/services/workbarn/fleet/service';
import type { FleetSettings } from '@/common/fleet/ipcTypes';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-12-04T10:00:00Z');
const TOKEN = 'ab'.repeat(32);

function setup() {
  const registry = new DeviceRegistry();
  const { device } = registry.enroll(registry.issueEnrollmentCode(NOW), 'PC-A', {}, NOW);
  registry.markSeen(device.id, NOW, { capabilities: ['desk', 'user_run', 'jobs', 'files', 'browser_do'] });
  const settings: FleetSettings = { protectedPaths: [], aiAccess: true, autoUpdateAgents: true };
  const svc = new FleetService(HostKeyStore.generate(), registry, {
    send: () => true,
    protectedPaths: () => settings.protectedPaths,
    preparePush: (params) => prepareFilePush(params, { forbiddenRoots: [] }),
    streamPush: async () => ({ ok: true }),
  });
  let now = NOW;
  const api = new FleetAiApi({ service: svc, settings: () => settings, now: () => now }, TOKEN);
  const req = (body: unknown) => ({
    method: 'POST',
    path: '/request',
    authorization: `Bearer ${TOKEN}`,
    body: JSON.stringify(body),
  });
  const call = (kind: string, params: Record<string, unknown> = {}) =>
    api.handle(req({ deviceId: device.id, kind, params, reason: 'x' }));
  return { api, svc, registry, deviceId: device.id, call, req, setNow: (n: number) => (now = n) };
}

describe('fleet AI API v0.6', () => {
  it(`allows ${AI_INTERACTIVE_PER_MINUTE}/min for interactive kinds, separate from the ${AI_TIER0_PER_MINUTE}/min budget`, () => {
    const { call, setNow } = setup();
    for (let i = 0; i < AI_INTERACTIVE_PER_MINUTE; i++) {
      const kind = ['desk_screen', 'desk_input', 'browser_do', 'job_status', 'file_pull'][i % 5];
      expect(call(kind, { jobId: 'j', path: 'C:\\Users\\w\\a.log', action: 'read' }).status, `#${i}`).toBe(200);
    }
    const limited = call('desk_screen');
    expect(limited.status).toBe(429);
    expect(String(limited.body.error)).toMatch(/120/);
    // The general read-only budget is untouched...
    for (let i = 0; i < AI_TIER0_PER_MINUTE; i++) expect(call('info').status).toBe(200);
    // ...and still capped at 30.
    expect(call('info').status).toBe(429);
    setNow(NOW + 61_000);
    expect(call('desk_screen').status).toBe(200);
  });

  it('lists capabilities, session times and the maintenance window', () => {
    const { api, registry, deviceId } = setup();
    registry.patchInfo(deviceId, { deskUntil: 1_800_000_000 });
    registry.setMaintWindow(deviceId, { startedMs: NOW, untilMs: NOW + 600_000 });
    const res = api.handle({ method: 'POST', path: '/devices', authorization: `Bearer ${TOKEN}`, body: '{}' });
    expect((res.body.devices as Record<string, unknown>[])[0]).toMatchObject({
      capabilities: ['desk', 'user_run', 'jobs', 'files', 'browser_do'],
      deskUntil: 1_800_000_000,
      browserUntil: null,
      maintWindowUntil: new Date(NOW + 600_000).toISOString(),
    });
  });

  it('reports a window auto-approval to the AI', () => {
    const { svc, call, deviceId } = setup();
    const w = svc.requestOp({ deviceId, kind: 'maint_window', params: { minutes: 30 }, reason: 'r', nowMs: NOW });
    svc.approve(w.opId, NOW);
    const res = call('user_run', { command: 'git pull' });
    expect(res.body).toMatchObject({ status: 'sent', tier: 1, approvedBy: 'maintenance-window' });
  });

  it('file_push goes through handleAsync, which reads the host source first', async () => {
    const { api, req, deviceId, svc } = setup();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetv06-api-'));
    try {
      const src = path.join(dir, 'tool.zip');
      fs.writeFileSync(src, 'zip');
      const sync = api.handle(
        req({ deviceId, kind: 'file_push', params: { source: src, path: 'C:\\x' }, reason: 'x' })
      );
      expect(sync.status).toBe(400);
      const res = await api.handleAsync(
        req({ deviceId, kind: 'file_push', params: { source: src, path: 'C:\\Users\\w\\tool.zip' }, reason: 'x' })
      );
      expect(res.status).toBe(200);
      const op = svc.getOp(String(res.body.opId));
      expect(op?.params).toMatchObject({ size: 3, source: fs.realpathSync(src) });
      const missing = await api.handleAsync(
        req({ deviceId, kind: 'file_push', params: { source: path.join(dir, 'nope'), path: 'C:\\x' }, reason: 'x' })
      );
      expect(missing.body).toMatchObject({ status: 'blocked', blockedReason: 'push-source-missing' });
      expect(String(missing.body.error)).toMatch(/does not exist/);
      // Auth is checked before any file is read.
      const unauth = await api.handleAsync({ ...req({ deviceId, kind: 'file_push' }), authorization: 'Bearer 00' });
      expect(unauth.status).toBe(401);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
