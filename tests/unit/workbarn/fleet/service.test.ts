import { HostKeyStore } from '@process/services/workbarn/fleet/keystore';
import { DeviceRegistry } from '@process/services/workbarn/fleet/registry';
import { FleetService } from '@process/services/workbarn/fleet/service';
import { opHash, signingPayload, type Approval, type Envelope } from '@process/services/workbarn/fleet/protocol';
import { describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-10-20T10:00:00Z');

function setup() {
  const keystore = HostKeyStore.generate();
  const registry = new DeviceRegistry();
  const { device } = registry.enroll(registry.issueEnrollmentCode(NOW), 'PC-A', {}, NOW);
  const svc = new FleetService(keystore, registry);
  return { keystore, registry, svc, deviceId: device.id };
}

function approvalOf(env: Envelope): Approval {
  return (env.body as Record<string, unknown>).approval as Approval;
}

describe('fleet op flow', () => {
  it('a safe op is ready immediately and sent without an approval', () => {
    const { svc, deviceId } = setup();
    const op = svc.requestOp({
      deviceId,
      kind: 'fs_read',
      params: { path: 'C:\\x.ini' },
      reason: 'read config',
      nowMs: NOW,
    });
    expect(op.status).toBe('ready');
    const env = svc.buildEnvelope(op.opId, NOW);
    expect(env.type).toBe('op.request');
    expect(approvalOf(env)).toBeNull();
    expect(svc.getOp(op.opId)?.status).toBe('sent');
  });

  it('a risky op waits for approval and cannot be sent until approved', () => {
    const { svc, deviceId, keystore } = setup();
    const op = svc.requestOp({
      deviceId,
      kind: 'fs_delete',
      params: { path: 'C:\\users\\w\\a.txt' },
      reason: 'cleanup',
      nowMs: NOW,
    });
    expect(op.status).toBe('awaiting_approval');
    expect(svc.pendingApprovals()).toHaveLength(1);
    expect(() => svc.buildEnvelope(op.opId, NOW)).toThrow(/not ready/);

    svc.approve(op.opId, NOW);
    const env = svc.buildEnvelope(op.opId, NOW);
    const approval = approvalOf(env);
    expect(approval).toBeTruthy();
    // The minted approval is bound to this device + exact operation and signed
    // by the service's own key.
    expect(approval.device_id).toBe(deviceId);
    // fs_* params carry the host-injected protection list (empty here), and it is signed too.
    expect(approval.op_hash).toBe(opHash('fs_delete', { path: 'C:\\users\\w\\a.txt', protectedPaths: [] }));
    expect(approval.tier).toBe(1);
    expect(keystore.verifyHex(signingPayload(approval), approval.sig)).toBe(true);
  });

  it('a rejected op never becomes sendable', () => {
    const { svc, deviceId } = setup();
    const op = svc.requestOp({ deviceId, kind: 'cmd_run', params: { command: 'x' }, reason: 'fix', nowMs: NOW });
    svc.reject(op.opId);
    expect(svc.getOp(op.opId)?.status).toBe('rejected');
    expect(() => svc.buildEnvelope(op.opId, NOW)).toThrow();
  });

  it('records a result returned by the agent', () => {
    const { svc, deviceId } = setup();
    const op = svc.requestOp({ deviceId, kind: 'fs_read', params: { path: 'C:\\x' }, reason: 'r', nowMs: NOW });
    svc.buildEnvelope(op.opId, NOW);
    svc.handleAgentMessage(
      { v: 1, id: 'e', type: 'op.result', ts: 't', deviceId, body: { op_id: op.opId, ok: true, output: 'data' } },
      NOW
    );
    expect(svc.getOp(op.opId)?.status).toBe('done');
    expect(svc.getOp(op.opId)?.result?.output).toBe('data');
  });

  it('heartbeat marks the device seen', () => {
    const { svc, registry, deviceId } = setup();
    const later = NOW + 120_000;
    expect(registry.statusOf(deviceId, later)).toBe('offline');
    svc.handleAgentMessage(
      { v: 1, id: 'e', type: 'heartbeat', ts: 't', deviceId, body: { agentVersion: '0.1.0' } },
      later
    );
    expect(registry.statusOf(deviceId, later)).toBe('online');
    expect(registry.get(deviceId)?.agentVersion).toBe('0.1.0');
  });

  it('a tier-2 op needs the typed device name, then carries a tier-2 approval', () => {
    const { svc, deviceId, keystore } = setup();
    const op = svc.requestOp({
      deviceId,
      kind: 'cmd_run',
      params: { command: 'winget install Mozilla.Firefox' },
      reason: 'install',
      nowMs: NOW,
    });
    expect(op.tier).toBe(2);
    expect(op.status).toBe('awaiting_approval');
    expect(() => svc.approve(op.opId, NOW)).toThrow(/device name/);
    expect(() => svc.approve(op.opId, NOW, { deviceName: 'PC-B' })).toThrow(/device name/);
    svc.approve(op.opId, NOW, { deviceName: '  pc-a ' });
    const approval = approvalOf(svc.buildEnvelope(op.opId, NOW));
    expect(approval.tier).toBe(2);
    expect(keystore.verifyHex(signingPayload(approval), approval.sig)).toBe(true);
  });

  it('a forbidden (tier 3) op is blocked and can never be approved', () => {
    const { svc, deviceId } = setup();
    const op = svc.requestOp({
      deviceId,
      kind: 'cmd_run',
      params: { command: 'vssadmin delete shadows /all /quiet' },
      reason: 'x',
      nowMs: NOW,
    });
    expect(op.status).toBe('blocked');
    expect(op.blockedReason).toBe('delete-restore-points');
    expect(svc.pendingApprovals()).toHaveLength(0);
    expect(svc.recentBlocked()[0].opId).toBe(op.opId);
    expect(() => svc.approve(op.opId, NOW, { deviceName: 'PC-A' })).toThrow(/not awaiting/);
  });

  it('a paused device blocks change requests but still allows viewing', () => {
    const { svc, registry, deviceId } = setup();
    registry.setPaused(deviceId, true);
    const change = svc.requestOp({
      deviceId,
      kind: 'fs_delete',
      params: { path: 'C:\\users\\w\\a.txt' },
      reason: 'x',
      nowMs: NOW,
    });
    expect(change.status).toBe('blocked');
    expect(change.blockedReason).toBe('device-paused');
    const view = svc.requestOp({ deviceId, kind: 'fs_read', params: { path: 'C:\\x.ini' }, reason: 'x', nowMs: NOW });
    expect(view.status).toBe('ready');
  });

  it('a burst of change requests pauses the device (rules.md §11)', () => {
    const { svc, registry, deviceId } = setup();
    for (let i = 0; i < 5; i++) {
      const op = svc.requestOp({
        deviceId,
        kind: 'fs_delete',
        params: { path: `C:\\users\\w\\${i}.txt` },
        reason: 'x',
        nowMs: NOW + i,
      });
      expect(op.status).toBe('awaiting_approval');
    }
    const sixth = svc.requestOp({
      deviceId,
      kind: 'fs_delete',
      params: { path: 'C:\\users\\w\\6.txt' },
      reason: 'x',
      nowMs: NOW + 10,
    });
    expect(sixth.status).toBe('blocked');
    expect(sixth.blockedReason).toBe('rate-limit');
    expect(registry.get(deviceId)?.pausedReason).toBe('rate-limit');
    // Approving the earlier ones is refused while paused.
    expect(() => svc.approve(svc.pendingApprovals()[0].opId, NOW)).toThrow(/paused/);
  });

  it('writes audit events for request, approval and result', () => {
    const events: string[] = [];
    const keystore = HostKeyStore.generate();
    const registry = new DeviceRegistry();
    const { device } = registry.enroll(registry.issueEnrollmentCode(NOW), 'PC-A', {}, NOW);
    const svc = new FleetService(keystore, registry, { audit: (e) => events.push(e.type) });
    const op = svc.requestOp({
      deviceId: device.id,
      kind: 'fs_delete',
      params: { path: 'C:\\users\\w\\a.txt' },
      reason: 'x',
      nowMs: NOW,
    });
    svc.approve(op.opId, NOW);
    svc.buildEnvelope(op.opId, NOW);
    svc.handleAgentMessage(
      { v: 1, id: 'e', type: 'op.result', ts: 't', deviceId: device.id, body: { op_id: op.opId, ok: true, tier: 1 } },
      NOW
    );
    expect(events).toEqual(['op.requested', 'op.approved', 'op.done']);
  });

  it('heartbeat refreshes reported info (ip/account) and metrics', () => {
    const { svc, registry, deviceId } = setup();
    svc.handleAgentMessage(
      {
        v: 1,
        id: 'e',
        type: 'heartbeat',
        ts: 't',
        deviceId,
        body: {
          info: { ip: '192.168.1.5', account: 'wang', hostname: 'PC-WANG' },
          metrics: { cpu: 12, disk: 91 },
        } as never,
      },
      NOW + 1000
    );
    const d = registry.get(deviceId);
    expect(d?.info.ip).toBe('192.168.1.5');
    expect(d?.info.account).toBe('wang');
    expect(d?.metrics?.disk).toBe(91);
  });
});
