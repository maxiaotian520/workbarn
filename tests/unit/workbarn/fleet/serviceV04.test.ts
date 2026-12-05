import { HostKeyStore } from '@process/services/workbarn/fleet/keystore';
import { DeviceRegistry } from '@process/services/workbarn/fleet/registry';
import { FleetService, MAX_OPS, type AuditEvent } from '@process/services/workbarn/fleet/service';
import { opHash, type Approval, type Envelope } from '@process/services/workbarn/fleet/protocol';
import type { JsonValue } from '@/common/fleet/types';
import { describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-11-05T10:00:00Z');

function setup(opts: { online?: boolean; protectedPaths?: string[] } = {}) {
  const keystore = HostKeyStore.generate();
  const registry = new DeviceRegistry();
  const { device } = registry.enroll(registry.issueEnrollmentCode(NOW), 'PC-A', {}, NOW);
  const sent: Envelope[] = [];
  const audit: AuditEvent[] = [];
  let changes = 0;
  const svc = new FleetService(keystore, registry, {
    send: (_id, env) => {
      if (opts.online === false) return false;
      sent.push(env);
      return true;
    },
    protectedPaths: () => opts.protectedPaths ?? ['C:\\Users\\*\\OneDrive*', '*.pst'],
    audit: (e) => audit.push(e),
    onOpsChange: () => (changes += 1),
  });
  return { keystore, registry, svc, deviceId: device.id, sent, audit, changes: () => changes };
}

const bodyOf = (env: Envelope) => env.body as Record<string, JsonValue>;

describe('fleet v0.4: sending', () => {
  it('tier-0 ops are sent immediately when the device is online', () => {
    const { svc, deviceId, sent, audit } = setup();
    const op = svc.requestOp({
      deviceId,
      kind: 'disk_scan',
      params: {},
      reason: 'disk full?',
      nowMs: NOW,
      source: 'ai',
    });
    expect(op.tier).toBe(0);
    expect(op.status).toBe('sent');
    expect(op.sentMs).toBe(NOW);
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0]).approval).toBeNull();
    expect(bodyOf(sent[0]).kind).toBe('disk_scan');
    expect(audit.map((e) => e.type)).toEqual(['op.requested', 'op.sent']);
    expect(audit[0].source).toBe('ai');
  });

  it('tier-0 ops to an offline device fail with device-offline', () => {
    const { svc, deviceId, audit } = setup({ online: false });
    const op = svc.requestOp({ deviceId, kind: 'info', params: {}, reason: 'look', nowMs: NOW });
    expect(op.status).toBe('failed');
    expect(op.result).toEqual({ ok: false, error: 'device-offline' });
    expect(audit.at(-1)).toMatchObject({ type: 'op.failed', detail: 'device-offline' });
  });

  it('approved ops are dispatched with a signed approval; offline fails the op', () => {
    const { svc, deviceId, sent } = setup();
    const op = svc.requestOp({
      deviceId,
      kind: 'disk_cleanup',
      params: { categories: ['user_temp'] },
      reason: 'free space',
      nowMs: NOW,
    });
    expect(op.status).toBe('awaiting_approval');
    expect(sent).toHaveLength(0);
    svc.approve(op.opId, NOW);
    expect(svc.dispatch(op.opId, NOW)).toBe(true);
    expect(op.status).toBe('sent');
    const approval = bodyOf(sent[0]).approval as unknown as Approval;
    expect(approval.op_hash).toBe(opHash('disk_cleanup', op.params));

    const off = setup({ online: false });
    const op2 = off.svc.requestOp({
      deviceId: off.deviceId,
      kind: 'fs_delete',
      params: { path: 'C:\\Users\\w\\a' },
      reason: 'x',
      nowMs: NOW,
    });
    off.svc.approve(op2.opId, NOW);
    expect(off.svc.dispatch(op2.opId, NOW)).toBe(false);
    expect(op2.status).toBe('failed');
    expect(op2.result?.error).toBe('device-offline');
  });
});

describe('fleet v0.4: protection list injection (rules.md §15.3)', () => {
  it('injects the current list before classification and signing, overwriting the caller', () => {
    const { svc, deviceId, sent } = setup({ protectedPaths: ['*.pst'] });
    const op = svc.requestOp({
      deviceId,
      kind: 'disk_cleanup',
      params: { categories: [], files: ['C:\\Users\\w\\Documents\\mail.pst'], protectedPaths: [] },
      reason: 'x',
      nowMs: NOW,
    });
    // The caller tried to send an empty list; the host's list wins → tier 3.
    expect((op.params as Record<string, JsonValue>).protectedPaths).toEqual(['*.pst']);
    expect(op.status).toBe('blocked');
    expect(op.blockedReason).toBe('operator-protected');

    const ok = svc.requestOp({
      deviceId,
      kind: 'fs_write',
      params: { path: 'C:\\Users\\w\\notes.txt', content: 'x', protectedPaths: ['evil'] },
      reason: 'x',
      nowMs: NOW,
    });
    expect((ok.params as Record<string, JsonValue>).protectedPaths).toEqual(['*.pst']);
    svc.approve(ok.opId, NOW);
    svc.dispatch(ok.opId, NOW);
    const approval = bodyOf(sent.at(-1)!).approval as unknown as Approval;
    // The signed hash covers the injected list.
    expect(approval.op_hash).toBe(
      opHash('fs_write', { path: 'C:\\Users\\w\\notes.txt', content: 'x', protectedPaths: ['*.pst'] })
    );
  });

  it('injects into fs_read and cmd_run too (agent 0.2.0); a protected fs_read is blocked', () => {
    const { svc, deviceId } = setup({ protectedPaths: ['*.pst'] });
    const read = svc.requestOp({
      deviceId,
      kind: 'fs_read',
      params: { path: 'C:\\Users\\w\\a.txt' },
      reason: 'x',
      nowMs: NOW,
    });
    expect(read.params).toEqual({ path: 'C:\\Users\\w\\a.txt', protectedPaths: ['*.pst'] });
    expect(read.tier).toBe(0);
    const pst = svc.requestOp({ deviceId, kind: 'fs_read', params: { path: 'D:\\m\\a.PST' }, reason: 'x', nowMs: NOW });
    expect(pst.blockedReason).toBe('operator-protected');
    const cmd = svc.requestOp({
      deviceId,
      kind: 'cmd_run',
      params: { command: 'gpupdate /force' },
      reason: 'x',
      nowMs: NOW,
    });
    expect((cmd.params as Record<string, JsonValue>).protectedPaths).toEqual(['*.pst']);
    expect(cmd.tier).toBe(1);
  });

  it('a device running a sent op stays online for up to 330 s without heartbeats', () => {
    const { svc, deviceId } = setup();
    svc.requestOp({ deviceId, kind: 'disk_scan', params: {}, reason: 'x', nowMs: NOW });
    expect(svc.deviceStatus(deviceId, NOW + 200_000)).toBe('online');
    expect(svc.deviceStatus(deviceId, NOW + 340_000)).toBe('offline');
    const idle = setup();
    expect(idle.svc.deviceStatus(idle.deviceId, NOW + 200_000)).toBe('offline');
  });

  it('a hello with the pending update version confirms the update', () => {
    const { svc, registry, deviceId } = setup();
    registry.setLastUpdate(deviceId, { ok: false, pending: true, version: '0.2.0', at: NOW });
    svc.handleAgentMessage(
      { v: 1, id: 'h', type: 'hello', ts: 't', deviceId, body: { agentVersion: '0.2.0' } },
      NOW + 9000
    );
    expect(registry.get(deviceId)?.lastUpdate).toEqual({ ok: true, version: '0.2.0', at: NOW + 9000 });
  });

  it('injects into disk_scan/fs_create too, but not into other kinds', () => {
    const { svc, deviceId } = setup({ protectedPaths: ['a'] });
    const scan = svc.requestOp({ deviceId, kind: 'disk_scan', params: null, reason: 'x', nowMs: NOW });
    expect(scan.params).toEqual({ protectedPaths: ['a'] });
    const create = svc.requestOp({
      deviceId,
      kind: 'fs_create',
      params: { path: 'C:\\Users\\w\\n.txt' },
      reason: 'x',
      nowMs: NOW,
    });
    expect((create.params as Record<string, JsonValue>).protectedPaths).toEqual(['a']);
    const list = svc.requestOp({ deviceId, kind: 'fs_list', params: { path: 'C:\\x' }, reason: 'x', nowMs: NOW });
    expect(list.params).toEqual({ path: 'C:\\x' });
  });

  it('cmd_run text mentioning a protected location is blocked', () => {
    const { svc, deviceId } = setup();
    const op = svc.requestOp({
      deviceId,
      kind: 'cmd_run',
      params: { command: 'Remove-Item C:\\Users\\w\\OneDrive\\big.zip' },
      reason: 'x',
      nowMs: NOW,
    });
    expect(op.blockedReason).toBe('operator-protected');
  });
});

describe('fleet v0.4: history and results', () => {
  it('keeps at most MAX_OPS ops, dropping the oldest finished first', () => {
    const { svc, deviceId } = setup({ online: false });
    const waiting = svc.requestOp({
      deviceId,
      kind: 'fs_delete',
      params: { path: 'C:\\Users\\w\\a' },
      reason: 'x',
      nowMs: NOW,
    });
    for (let i = 0; i < MAX_OPS + 20; i++) {
      svc.requestOp({ deviceId, kind: 'info', params: {}, reason: 'x', nowMs: NOW + 1 + i });
    }
    expect(svc.allOps()).toHaveLength(MAX_OPS);
    // The unfinished op survives even though it is the oldest.
    expect(svc.getOp(waiting.opId)).toBeDefined();
    const list = svc.opsForDevice(deviceId);
    expect(list[0].createdMs).toBeGreaterThan(list[1].createdMs);
  });

  it('restores history and accepts results only from the owning device', () => {
    const a = setup();
    const op = a.svc.requestOp({ deviceId: a.deviceId, kind: 'info', params: {}, reason: 'x', nowMs: NOW });
    const restored = new FleetService(HostKeyStore.generate(), a.registry, { initialOps: a.svc.allOps() });
    expect(restored.getOp(op.opId)?.status).toBe('sent');
    restored.handleAgentMessage(
      { v: 1, id: 'e', type: 'op.result', ts: 't', deviceId: 'dev_other', body: { op_id: op.opId, ok: true } },
      NOW
    );
    expect(restored.getOp(op.opId)?.status).toBe('sent');
    restored.handleAgentMessage(
      {
        v: 1,
        id: 'e',
        type: 'op.result',
        ts: 't',
        deviceId: a.deviceId,
        body: { op_id: op.opId, ok: true, output: '{}' },
      },
      NOW + 5
    );
    expect(restored.getOp(op.opId)).toMatchObject({ status: 'done', doneMs: NOW + 5 });
  });

  it('records agent.update.result on the device and in the audit log', () => {
    const { svc, registry, deviceId, audit } = setup();
    svc.handleAgentMessage(
      { v: 1, id: 'e', type: 'agent.update.result', ts: 't', deviceId, body: { ok: true, version: '0.2.1' } },
      NOW
    );
    expect(registry.get(deviceId)?.lastUpdate).toEqual({ ok: true, version: '0.2.1', at: NOW });
    svc.handleAgentMessage(
      { v: 1, id: 'e', type: 'agent.update.result', ts: 't', deviceId, body: { ok: false, error: 'bad sig' } },
      NOW + 1
    );
    expect(registry.get(deviceId)?.lastUpdate).toMatchObject({ ok: false, error: 'bad sig' });
    expect(audit.filter((e) => e.type === 'agent.update.result')).toHaveLength(2);
  });

  it('heartbeat info with only tailscale keeps the other fields', () => {
    const { svc, registry, deviceId } = setup();
    svc.handleAgentMessage(
      { v: 1, id: 'e', type: 'heartbeat', ts: 't', deviceId, body: { info: { hostname: 'PC-W', ip: '10.0.0.2' } } },
      NOW
    );
    svc.handleAgentMessage(
      {
        v: 1,
        id: 'e',
        type: 'heartbeat',
        ts: 't',
        deviceId,
        body: { info: { tailscale: 'needs-login' }, metrics: { disk: 93, diskFreeGB: 4.2 } },
      },
      NOW + 1
    );
    const d = registry.get(deviceId)!;
    expect(d.info).toMatchObject({ hostname: 'PC-W', ip: '10.0.0.2', tailscale: 'needs-login' });
    expect(d.metrics).toEqual({ disk: 93, diskFreeGB: 4.2 });
  });
});
