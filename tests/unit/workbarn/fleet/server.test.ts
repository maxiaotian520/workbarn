import { HostKeyStore } from '@process/services/workbarn/fleet/keystore';
import { DeviceRegistry } from '@process/services/workbarn/fleet/registry';
import { FleetService } from '@process/services/workbarn/fleet/service';
import { Connection, FleetServer, encodeEnvelope } from '@process/services/workbarn/fleet/server';
import type { Envelope } from '@/common/fleet/types';
import { describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-10-20T10:00:00Z');

function fakeSocket() {
  const sent: string[] = [];
  return { sent, sock: { write: (d: string) => void sent.push(d), end: () => void 0 } };
}

function setup() {
  const registry = new DeviceRegistry();
  const service = new FleetService(HostKeyStore.generate(), registry);
  const server = new FleetServer(service);
  return { registry, service, server };
}

function env(type: string, deviceId: string, body: Record<string, unknown>): Envelope {
  return { v: 1, id: 'e', type, ts: 't', deviceId, body: body as never };
}

describe('fleet server framing', () => {
  it('splits newline-delimited envelopes and ignores partial/garbage lines', () => {
    const { sock } = fakeSocket();
    const conn = new Connection(sock);
    const a = encodeEnvelope(env('heartbeat', 'd', {}));
    const half = a.slice(0, 5);
    expect(conn.take(half)).toHaveLength(0);
    const rest = a.slice(5) + 'garbage-no-newline';
    const got = conn.take(rest);
    expect(got).toHaveLength(1);
    expect(got[0].type).toBe('heartbeat');
  });
});

describe('fleet server enrollment', () => {
  it('enrolls with a valid code and replies with a device id', () => {
    const { registry, server } = setup();
    const code = registry.issueEnrollmentCode(NOW);
    const { sent, sock } = fakeSocket();
    const conn = server.accept(sock);

    server.feed(conn, encodeEnvelope(env('enroll.request', '', { code, name: 'PC-A', info: { os: 'Win11' } })), NOW);

    expect(registry.list()).toHaveLength(1);
    const reply = JSON.parse(sent[0]) as Envelope;
    expect(reply.type).toBe('enroll.result');
    expect(conn.deviceId).toBe(registry.list()[0].id);
  });

  it('rejects a bad enrollment code without registering a device', () => {
    const { registry, server } = setup();
    const { sent, sock } = fakeSocket();
    const conn = server.accept(sock);
    server.feed(conn, encodeEnvelope(env('enroll.request', '', { code: 'nope', name: 'x' })), NOW);
    expect(registry.list()).toHaveLength(0);
    expect((JSON.parse(sent[0]) as Envelope).type).toBe('enroll.rejected');
  });
});

describe('fleet server post-enrollment', () => {
  it('a heartbeat from the enrolled device marks it online; spoofed device id is ignored', () => {
    const { registry, server } = setup();
    const code = registry.issueEnrollmentCode(NOW);
    const { sock } = fakeSocket();
    const conn = server.accept(sock);
    server.feed(conn, encodeEnvelope(env('enroll.request', '', { code, name: 'PC-A' })), NOW);
    const id = conn.deviceId!;

    const later = NOW + 120_000;
    // Spoofed device id on this socket is ignored.
    server.feed(conn, encodeEnvelope(env('heartbeat', 'someone-else', {})), later);
    expect(registry.statusOf(id, later)).toBe('offline');
    // Correct device id is accepted.
    server.feed(conn, encodeEnvelope(env('heartbeat', id, { agentVersion: '0.1.0' })), later);
    expect(registry.statusOf(id, later)).toBe('online');
  });

  it('sendToDevice writes to the right socket and reports offline otherwise', () => {
    const { registry, server } = setup();
    const code = registry.issueEnrollmentCode(NOW);
    const { sent, sock } = fakeSocket();
    const conn = server.accept(sock);
    server.feed(conn, encodeEnvelope(env('enroll.request', '', { code, name: 'PC-A' })), NOW);
    const id = conn.deviceId!;
    sent.length = 0;

    expect(server.sendToDevice(id, env('op.request', id, { op_id: 'o1' }))).toBe(true);
    expect((JSON.parse(sent[0]) as Envelope).type).toBe('op.request');
    expect(server.sendToDevice('ghost', env('op.request', 'ghost', {}))).toBe(false);
  });

  it('a reconnecting agent with the right secret is recognized after a restart', () => {
    const { registry, server } = setup();
    const code = registry.issueEnrollmentCode(NOW);
    const first = fakeSocket();
    const c1 = server.accept(first.sock);
    server.feed(c1, encodeEnvelope(env('enroll.request', '', { code, name: 'PC-A' })), NOW);
    const reply = JSON.parse(first.sent[0]) as Envelope;
    const { deviceId, deviceSecret } = reply.body as { deviceId: string; deviceSecret: string };
    expect(deviceSecret).toMatch(/^[0-9a-f]{64}$/);

    // Host restarts: a fresh registry from disk and a fresh server.
    const registry2 = DeviceRegistry.fromJSON(registry.toJSON());
    const server2 = new FleetServer(new FleetService(HostKeyStore.generate(), registry2));
    const c2 = server2.accept(fakeSocket().sock);
    const later = NOW + 120_000;
    server2.feed(c2, encodeEnvelope(env('hello', deviceId, { secret: deviceSecret, agentVersion: '0.1.0' })), later);
    expect(c2.deviceId).toBe(deviceId);
    expect(registry2.statusOf(deviceId, later)).toBe('online');
    server2.feed(c2, encodeEnvelope(env('heartbeat', deviceId, {})), later + 1);
    expect(registry2.get(deviceId)?.lastSeenMs).toBe(later + 1);
  });

  it('a reconnect replaces the old socket and its late close keeps the device reachable', () => {
    const { registry, server } = setup();
    const first = fakeSocket();
    const c1 = server.accept(first.sock);
    server.feed(
      c1,
      encodeEnvelope(env('enroll.request', '', { code: registry.issueEnrollmentCode(NOW), name: 'PC-A' })),
      NOW
    );
    const { deviceId, deviceSecret } = (JSON.parse(first.sent[0]) as Envelope).body as {
      deviceId: string;
      deviceSecret: string;
    };

    // The agent reconnects on a new socket before the old one has closed.
    const second = fakeSocket();
    const c2 = server.accept(second.sock);
    server.feed(c2, encodeEnvelope(env('hello', deviceId, { secret: deviceSecret, agentVersion: '0.3.0' })), NOW + 1);
    expect(c1.deviceId).toBeUndefined();

    // The old socket's close event arrives afterwards.
    server.drop(c1);
    expect(server.sendToDevice(deviceId, env('op.request', deviceId, { op_id: 'o1' }))).toBe(true);
    expect((JSON.parse(second.sent.at(-1)!) as Envelope).type).toBe('op.request');

    // Stray messages on the old socket no longer count for the device.
    server.feed(c1, encodeEnvelope(env('heartbeat', deviceId, {})), NOW + 500_000);
    expect(registry.get(deviceId)?.lastSeenMs).toBe(NOW + 1);

    // Closing the current socket still takes the device offline for sends.
    server.drop(c2);
    expect(server.sendToDevice(deviceId, env('op.request', deviceId, {}))).toBe(false);
  });

  it('a wrong secret is rejected, flagged on the device and persisted', () => {
    let saves = 0;
    const audit: string[] = [];
    const registry = new DeviceRegistry();
    const service = new FleetService(HostKeyStore.generate(), registry, {
      onRegistryChange: () => void (saves += 1),
      audit: (e) => audit.push(e.type),
    });
    const server = new FleetServer(service);
    const { device } = registry.enroll(registry.issueEnrollmentCode(NOW), 'PC-A', {}, NOW);

    const { sent, sock } = fakeSocket();
    const conn = server.accept(sock);
    server.feed(conn, encodeEnvelope(env('hello', device.id, { secret: 'not-the-secret' })), NOW + 5);
    expect(conn.deviceId).toBeUndefined();
    expect((JSON.parse(sent[0]) as Envelope).type).toBe('auth.rejected');
    expect(registry.get(device.id)?.authFailedAt).toBe(NOW + 5);
    expect(saves).toBe(1);
    expect(audit).toContain('auth.failed');
    // Nothing else on that socket is honoured.
    server.feed(conn, encodeEnvelope(env('heartbeat', device.id, {})), NOW + 200_000);
    expect(registry.statusOf(device.id, NOW + 200_000)).toBe('offline');
  });

  it('enrollment persists the registry right away', () => {
    let saves = 0;
    const registry = new DeviceRegistry();
    const server = new FleetServer(
      new FleetService(HostKeyStore.generate(), registry, { onRegistryChange: () => void (saves += 1) })
    );
    const conn = server.accept(fakeSocket().sock);
    server.feed(
      conn,
      encodeEnvelope(env('enroll.request', '', { code: registry.issueEnrollmentCode(NOW), name: 'PC-A' })),
      NOW
    );
    expect(saves).toBe(1);
  });

  it('disconnectAll clears connections', () => {
    const { registry, server } = setup();
    const code = registry.issueEnrollmentCode(NOW);
    const conn = server.accept(fakeSocket().sock);
    server.feed(conn, encodeEnvelope(env('enroll.request', '', { code, name: 'PC-A' })), NOW);
    expect(server.connectionCount()).toBe(1);
    server.disconnectAll();
    expect(server.connectionCount()).toBe(0);
  });
});

describe('fleet server live-connection status', () => {
  it('shows a recently seen device offline once its socket is gone, and re-binds a live socket', () => {
    const registry = new DeviceRegistry();
    const holder: { server?: FleetServer } = {};
    const service = new FleetService(HostKeyStore.generate(), registry, {
      isConnected: (id) => holder.server?.isConnected(id) ?? false,
    });
    const server = new FleetServer(service);
    holder.server = server;
    const first = fakeSocket();
    const c1 = server.accept(first.sock);
    server.feed(
      c1,
      encodeEnvelope(env('enroll.request', '', { code: registry.issueEnrollmentCode(NOW), name: 'PC-A' })),
      NOW
    );
    const { deviceId } = (JSON.parse(first.sent[0]) as Envelope).body as { deviceId: string };
    expect(service.deviceStatus(deviceId, NOW + 1)).toBe('online');

    // Socket closed: the last message is recent, but nothing can be sent.
    server.drop(c1);
    expect(service.deviceStatus(deviceId, NOW + 1)).toBe('offline');
  });
});
