import { HostKeyStore } from '@process/services/workbarn/fleet/keystore';
import { DeviceRegistry } from '@process/services/workbarn/fleet/registry';
import {
  FleetService,
  RATE_LIMIT,
  WINDOW_RATE_LIMIT,
  type AuditEvent,
} from '@process/services/workbarn/fleet/service';
import type { Envelope, JsonValue } from '@/common/fleet/types';
import { describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-12-04T10:00:00Z');
const ALL = ['desk', 'user_run', 'jobs', 'files', 'browser_do'];
const MIN = 60_000;

function env(type: string, deviceId: string, body: Record<string, unknown>): Envelope {
  return { v: 1, id: 'e', type, ts: 't', deviceId, body: body as JsonValue };
}

function setup(opts: { capabilities?: string[] | null } = {}) {
  const registry = new DeviceRegistry();
  const { device } = registry.enroll(registry.issueEnrollmentCode(NOW), 'PC-A', {}, NOW);
  const sent: Envelope[] = [];
  const audit: AuditEvent[] = [];
  const svc = new FleetService(HostKeyStore.generate(), registry, {
    send: (_id, e) => {
      sent.push(e);
      return true;
    },
    audit: (e) => audit.push(e),
  });
  if (opts.capabilities !== null) {
    svc.handleAgentMessage(
      env('hello', device.id, { agentVersion: '0.3.0', capabilities: opts.capabilities ?? ALL }),
      NOW
    );
  }
  const req = (kind: string, params: Record<string, unknown> = {}, nowMs = NOW, source: 'ai' | 'operator' = 'ai') =>
    svc.requestOp({
      deviceId: device.id,
      kind: kind as never,
      params: params as JsonValue,
      reason: 'r',
      nowMs,
      source,
    });
  const openWindow = (minutes = 30, at = NOW) => {
    const op = req('maint_window', { minutes }, at, 'operator');
    svc.approve(op.opId, at);
    return op;
  };
  return { registry, svc, deviceId: device.id, sent, audit, req, openWindow };
}

describe('fleet v0.6: capabilities', () => {
  it('stores capabilities and session times from hello / heartbeat', () => {
    const { registry, svc, deviceId } = setup();
    expect(registry.get(deviceId)?.capabilities).toEqual(ALL);
    svc.handleAgentMessage(
      env('heartbeat', deviceId, { capabilities: ALL, info: { deskUntil: 1_800_000_000, browserUntil: 0 } }),
      NOW
    );
    expect(registry.get(deviceId)?.info).toMatchObject({ deskUntil: 1_800_000_000 });
    expect(registry.get(deviceId)?.info.browserUntil).toBeUndefined();
    // A v0.6 heartbeat whose info has no deskUntil means the session ended.
    svc.handleAgentMessage(env('heartbeat', deviceId, { capabilities: ALL, info: { hostname: 'pc' } }), NOW);
    expect(registry.get(deviceId)?.info.deskUntil).toBeUndefined();
    // A heartbeat without capabilities keeps them; a hello without them clears them.
    svc.handleAgentMessage(env('heartbeat', deviceId, {}), NOW);
    expect(registry.get(deviceId)?.capabilities).toEqual(ALL);
    svc.handleAgentMessage(env('hello', deviceId, { agentVersion: '0.2.2' }), NOW);
    expect(registry.get(deviceId)?.capabilities).toEqual([]);
  });

  it('blocks v0.6 kinds with agent-too-old when the capability is missing', () => {
    const { req, sent } = setup({ capabilities: ['desk'] });
    expect(req('desk_screen')).toMatchObject({ status: 'sent' });
    for (const kind of ['user_run', 'job_status', 'file_pull', 'browser_do']) {
      expect(req(kind, { command: 'x', jobId: 'j', path: 'C:\\Users\\w\\a', action: 'read' }), kind).toMatchObject({
        status: 'blocked',
        blockedReason: 'agent-too-old',
      });
    }
    // Older kinds and maint_window need no capability.
    expect(req('info').status).toBe('sent');
    expect(req('maint_window', { minutes: 30 }).status).toBe('awaiting_approval');
    expect(sent.map((e) => (e.body as Record<string, JsonValue>).kind)).toEqual(['desk_screen', 'info']);
  });

  it('a device that never reported capabilities gets agent-too-old', () => {
    const { req } = setup({ capabilities: null });
    expect(req('desk_start', { minutes: 10 })).toMatchObject({ status: 'blocked', blockedReason: 'agent-too-old' });
  });

  it('tracks the remote session from desk_start / desk_stop results', () => {
    const { req, svc, deviceId, registry } = setup();
    const start = req('desk_start', { minutes: 15 });
    svc.approve(start.opId, NOW);
    svc.dispatch(start.opId, NOW);
    svc.handleAgentMessage(
      env('op.result', deviceId, { op_id: start.opId, ok: true, output: '{"until":1800000900,"user":"W\\\\w"}' }),
      NOW
    );
    expect(registry.get(deviceId)?.info.deskUntil).toBe(1_800_000_900);
    const stop = req('desk_stop');
    svc.handleAgentMessage(env('op.result', deviceId, { op_id: stop.opId, ok: true, output: 'stopped' }), NOW);
    expect(registry.get(deviceId)?.info.deskUntil).toBeUndefined();
  });

  it('a paused device refuses desk_input and browser_do but still allows desk_stop', () => {
    const { req, registry, deviceId } = setup();
    registry.setPaused(deviceId, true);
    expect(req('desk_input', { actions: [] })).toMatchObject({ status: 'blocked', blockedReason: 'device-paused' });
    expect(req('browser_do', { action: 'read' })).toMatchObject({ status: 'blocked', blockedReason: 'device-paused' });
    expect(req('desk_stop').status).toBe('sent');
    expect(req('desk_screen').status).toBe('sent');
  });
});

describe('fleet v0.6: maintenance window (messages.md §9.6)', () => {
  it('approving maint_window opens the window, finishes the op and sends nothing', () => {
    const { openWindow, registry, deviceId, sent, audit, svc } = setup();
    const op = openWindow(45);
    expect(svc.getOp(op.opId)).toMatchObject({ status: 'done', result: { ok: true } });
    expect(registry.get(deviceId)?.maintWindow).toEqual({ startedMs: NOW, untilMs: NOW + 45 * MIN });
    expect(sent).toHaveLength(0);
    expect(audit.map((e) => e.type)).toContain('maint.window.opened');
    expect(() => svc.buildEnvelope(op.opId, NOW)).toThrow();
  });

  it('clamps the window to 5..60 minutes (default 30)', () => {
    const a = setup();
    a.openWindow(500);
    expect(a.registry.get(a.deviceId)?.maintWindow?.untilMs).toBe(NOW + 60 * MIN);
    const b = setup();
    const op = b.req('maint_window', {}, NOW, 'operator');
    b.svc.approve(op.opId, NOW);
    expect(b.registry.get(b.deviceId)?.maintWindow?.untilMs).toBe(NOW + 30 * MIN);
    const c = setup();
    c.openWindow(1);
    expect(c.registry.get(c.deviceId)?.maintWindow?.untilMs).toBe(NOW + 5 * MIN);
  });

  it('inside the window tier 1 is auto-approved and sent; tier 2 waits; tier 3 stays blocked', () => {
    const { openWindow, req, sent, audit } = setup();
    openWindow(30);
    const t1 = req('user_run', { command: 'git pull' }, NOW + 1000);
    expect(t1).toMatchObject({ status: 'sent', tier: 1, windowed: true });
    expect((sent[0].body as Record<string, JsonValue>).approval).not.toBeNull();
    expect(audit.find((e) => e.type === 'op.approved' && e.opId === t1.opId)?.detail).toBe('window');
    expect(req('cmd_run', { command: 'winget install X' }, NOW + 2000)).toMatchObject({
      status: 'awaiting_approval',
      tier: 2,
    });
    expect(req('cmd_run', { command: 'format D: /q' }, NOW + 3000)).toMatchObject({ status: 'blocked', tier: 3 });
    // A new window request is never approved by the window itself.
    expect(req('maint_window', { minutes: 60 }, NOW + 4000).status).toBe('awaiting_approval');
  });

  it('expires on time and can be ended by the operator', () => {
    const a = setup();
    a.openWindow(10);
    expect(a.req('user_run', { command: 'x' }, NOW + 10 * MIN + 1).status).toBe('awaiting_approval');
    expect(a.registry.get(a.deviceId)?.maintWindow).toBeUndefined();
    expect(a.audit.map((e) => e.type)).toContain('maint.window.expired');

    const b = setup();
    b.openWindow(30);
    expect(b.svc.endMaintWindow(b.deviceId, NOW + MIN)).toBe(true);
    expect(b.svc.endMaintWindow(b.deviceId, NOW + MIN)).toBe(false);
    expect(b.audit.find((e) => e.type === 'maint.window.ended')?.source).toBe('operator');
    expect(b.req('user_run', { command: 'x' }, NOW + 2 * MIN).status).toBe('awaiting_approval');
  });

  it('a paused device stays paused inside a window', () => {
    const { openWindow, req, registry, deviceId } = setup();
    openWindow(30);
    registry.setPaused(deviceId, true);
    expect(req('user_run', { command: 'x' }, NOW + 1000)).toMatchObject({
      status: 'blocked',
      blockedReason: 'device-paused',
    });
  });

  it(`windowed tier-1 ops skip the ${RATE_LIMIT}/min pause, but more than ${WINDOW_RATE_LIMIT}/min still pauses`, () => {
    const { openWindow, req, registry, deviceId } = setup();
    // Opened earlier, so the maint_window op itself is outside the rate window.
    openWindow(30, NOW - 2 * MIN);
    for (let i = 0; i < WINDOW_RATE_LIMIT; i++) {
      expect(req('user_run', { command: `echo ${i}` }, NOW + 1000 + i).status, `#${i}`).toBe('sent');
    }
    expect(registry.get(deviceId)?.paused).toBeFalsy();
    expect(req('user_run', { command: 'one more' }, NOW + 2000)).toMatchObject({
      status: 'blocked',
      blockedReason: 'rate-limit',
    });
    expect(registry.get(deviceId)).toMatchObject({ paused: true, pausedReason: 'rate-limit' });
  });

  it('tier-2 requests inside a window still count towards the normal burst limit', () => {
    const { openWindow, req } = setup();
    openWindow(30, NOW - 2 * MIN);
    for (let i = 0; i < 10; i++) req('user_run', { command: `echo ${i}` }, NOW + 1000 + i);
    for (let i = 0; i < RATE_LIMIT; i++) {
      expect(req('cmd_run', { command: `Unknown-Thing ${i}` }, NOW + 2000 + i).status).toBe('awaiting_approval');
    }
    expect(req('cmd_run', { command: 'Unknown-Thing x' }, NOW + 3000).blockedReason).toBe('rate-limit');
  });
});
