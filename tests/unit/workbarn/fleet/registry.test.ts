import { DeviceRegistry, OFFLINE_AFTER_MS } from '@process/services/workbarn/fleet/registry';
import { describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-10-20T10:00:00Z');

describe('device registry enrollment', () => {
  it('enrolls with a valid code and assigns an id', () => {
    const r = new DeviceRegistry();
    const code = r.issueEnrollmentCode(NOW);
    const { device: d } = r.enroll(code, 'PC-front-wang', { hostname: 'PC-WANG', os: 'Win11' }, NOW);
    expect(d.id).toMatch(/^dev_1_/);
    expect(r.list()).toHaveLength(1);
    expect(r.get(d.id)?.info.hostname).toBe('PC-WANG');
  });

  it('rejects an unknown code', () => {
    const r = new DeviceRegistry();
    expect(() => r.enroll('nope', 'x', {}, NOW)).toThrow(/unknown/);
  });

  it('a code is one-time: the second use is rejected', () => {
    const r = new DeviceRegistry();
    const code = r.issueEnrollmentCode(NOW);
    r.enroll(code, 'a', {}, NOW);
    expect(() => r.enroll(code, 'b', {}, NOW)).toThrow();
    expect(r.list()).toHaveLength(1);
  });

  it('rejects an expired code', () => {
    const r = new DeviceRegistry();
    const code = r.issueEnrollmentCode(NOW, 1000);
    expect(() => r.enroll(code, 'a', {}, NOW + 2000)).toThrow(/expired/);
  });
});

describe('device status and updates', () => {
  it('reports online when seen recently and offline when stale', () => {
    const r = new DeviceRegistry();
    const code = r.issueEnrollmentCode(NOW);
    const { device: d } = r.enroll(code, 'a', {}, NOW);
    expect(r.statusOf(d.id, NOW)).toBe('online');
    expect(r.statusOf(d.id, NOW + OFFLINE_AFTER_MS + 1)).toBe('offline');

    r.markSeen(d.id, NOW + OFFLINE_AFTER_MS + 1, { agentVersion: '0.1.0', metrics: { cpu: 23 } });
    expect(r.statusOf(d.id, NOW + OFFLINE_AFTER_MS + 2)).toBe('online');
    expect(r.get(d.id)?.agentVersion).toBe('0.1.0');
    expect(r.get(d.id)?.metrics?.cpu).toBe(23);
  });

  it('removes a device', () => {
    const r = new DeviceRegistry();
    const { device: d } = r.enroll(r.issueEnrollmentCode(NOW), 'a', {}, NOW);
    expect(r.remove(d.id)).toBe(true);
    expect(r.list()).toHaveLength(0);
  });

  it('renames a device and ignores blank names', () => {
    const r = new DeviceRegistry();
    const { device: d } = r.enroll(r.issueEnrollmentCode(NOW), 'old', {}, NOW);
    expect(r.rename(d.id, '  PC-reception  ')).toBe(true);
    expect(r.get(d.id)?.name).toBe('PC-reception');
    expect(r.rename(d.id, '   ')).toBe(false);
    expect(r.rename('ghost', 'x')).toBe(false);
  });

  it('records an operator-set email', () => {
    const r = new DeviceRegistry();
    const { device: d } = r.enroll(r.issueEnrollmentCode(NOW), 'a', {}, NOW);
    expect(r.setEmail(d.id, ' wang@corp.com ')).toBe(true);
    expect(r.get(d.id)?.email).toBe('wang@corp.com');
  });
});

describe('device registry persistence', () => {
  it('round trips enrolled devices through JSON', () => {
    const r = new DeviceRegistry();
    const { device: d } = r.enroll(r.issueEnrollmentCode(NOW), 'a', { os: 'Win11' }, NOW);
    const back = DeviceRegistry.fromJSON(r.toJSON());
    expect(back.list()).toHaveLength(1);
    expect(back.get(d.id)?.info.os).toBe('Win11');
  });

  it('corrupt stored data yields an empty registry, not a crash', () => {
    const back = DeviceRegistry.fromJSON('not json');
    expect(back.list()).toHaveLength(0);
  });

  it('an unused enrollment code survives a restart; only its hash is stored', () => {
    const r = new DeviceRegistry();
    const code = r.issueEnrollmentCode(NOW);
    const json = r.toJSON();
    expect(json).not.toContain(code);
    const back = DeviceRegistry.fromJSON(json);
    expect(back.enroll(code, 'a', {}, NOW).device.name).toBe('a');
  });
});

describe('device identity (rules.md §12)', () => {
  it('enrollment returns a secret that verifies; only its hash is kept', () => {
    const r = new DeviceRegistry();
    const { device, secret } = r.enroll(r.issueEnrollmentCode(NOW), 'a', {}, NOW);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(r.verifySecret(device.id, secret)).toBe(true);
    expect(r.verifySecret(device.id, 'wrong')).toBe(false);
    expect(r.verifySecret(device.id, undefined)).toBe(false);
    expect(r.verifySecret('ghost', secret)).toBe(false);
    expect(r.toJSON()).not.toContain(secret);
    // Still verifies after a restart.
    expect(DeviceRegistry.fromJSON(r.toJSON()).verifySecret(device.id, secret)).toBe(true);
  });

  it('a failed identity check is flagged until the device is seen again', () => {
    const r = new DeviceRegistry();
    const { device } = r.enroll(r.issueEnrollmentCode(NOW), 'a', {}, NOW);
    expect(r.markAuthFailed(device.id, NOW)).toBe(true);
    expect(r.get(device.id)?.authFailedAt).toBe(NOW);
    r.markSeen(device.id, NOW + 1);
    expect(r.get(device.id)?.authFailedAt).toBeUndefined();
    expect(r.markAuthFailed('ghost', NOW)).toBe(false);
  });

  it('pause and resume a device', () => {
    const r = new DeviceRegistry();
    const { device } = r.enroll(r.issueEnrollmentCode(NOW), 'a', {}, NOW);
    expect(r.setPaused(device.id, true, 'rate-limit')).toBe(true);
    expect(r.get(device.id)?.pausedReason).toBe('rate-limit');
    r.setPaused(device.id, false);
    expect(r.get(device.id)?.paused).toBe(false);
    expect(r.get(device.id)?.pausedReason).toBeUndefined();
  });
});
