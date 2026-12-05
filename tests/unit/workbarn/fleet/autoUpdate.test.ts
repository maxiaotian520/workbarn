import {
  AUTO_UPDATE_TIMEOUT_MS,
  abortInFlight,
  applyUpdateResult,
  autoUpdateBlocker,
  deviceAutoUpdateView,
  emptyAutoUpdateState,
  planAutoUpdate,
  resumeAutoUpdate,
  sanitizeAutoUpdateState,
  supportsAutoUpdate,
  type AutoUpdateDevice,
  type AutoUpdateInput,
  type AutoUpdateState,
} from '@process/services/workbarn/fleet/autoUpdate';
import { FleetAiApi } from '@process/services/workbarn/fleet/aiApi';
import { HostKeyStore } from '@process/services/workbarn/fleet/keystore';
import { DeviceRegistry } from '@process/services/workbarn/fleet/registry';
import { FleetService } from '@process/services/workbarn/fleet/service';
import { FleetStore } from '@process/services/workbarn/fleet/store';
import type { OpStatus } from '@/common/fleet/types';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-11-05T12:00:00Z');
const STOCK = '0.3.0';

const dev = (id: string, over: Partial<AutoUpdateDevice> = {}): AutoUpdateDevice => ({
  id,
  status: 'online',
  agentVersion: '0.2.0',
  ...over,
});

function input(over: Partial<AutoUpdateInput> = {}): AutoUpdateInput {
  return {
    devices: [dev('a'), dev('b'), dev('c')],
    ops: [],
    stockVersion: STOCK,
    enabled: true,
    state: emptyAutoUpdateState(),
    now: NOW,
    ...over,
  };
}

/** Plan, then report what was sent. */
const step = (i: AutoUpdateInput) => planAutoUpdate(i);

describe('auto-update eligibility (rules.md §16.2)', () => {
  it('supports only parseable agents ≥ 0.2.0', () => {
    expect(supportsAutoUpdate('0.2.0')).toBe(true);
    expect(supportsAutoUpdate('0.10.1')).toBe(true);
    expect(supportsAutoUpdate('1.0.0')).toBe(true);
    expect(supportsAutoUpdate('0.1.9')).toBe(false);
    expect(supportsAutoUpdate('0.1.0')).toBe(false);
    expect(supportsAutoUpdate(undefined)).toBe(false);
    expect(supportsAutoUpdate('')).toBe(false);
    expect(supportsAutoUpdate('garbage')).toBe(false);
  });

  it('blocks each ineligible case with its reason', () => {
    const base = input();
    const why = (d: AutoUpdateDevice, over: Partial<AutoUpdateInput> = {}) =>
      autoUpdateBlocker(d, { ...base, ...over });
    expect(why(dev('a'))).toBeNull();
    expect(why(dev('a', { agentVersion: '0.1.0' }))).toBe('needs-reinstall');
    expect(why(dev('a', { agentVersion: undefined }))).toBe('needs-reinstall');
    expect(why(dev('a', { agentVersion: '0.3.0' }))).toBe('up-to-date');
    expect(why(dev('a', { agentVersion: '0.4.0' }))).toBe('up-to-date');
    expect(why(dev('a'), { stockVersion: null })).toBe('unknown-target');
    expect(why(dev('a'), { enabled: false })).toBe('disabled');
    expect(why(dev('a', { status: 'offline' }))).toBe('offline');
    expect(why(dev('a', { paused: true }))).toBe('paused');
    for (const status of ['sent', 'awaiting_approval'] as OpStatus[]) {
      expect(why(dev('a'), { ops: [{ deviceId: 'a', status }] })).toBe('busy');
    }
    // Finished ops and other devices' ops do not block.
    expect(
      why(dev('a'), {
        ops: [
          { deviceId: 'a', status: 'done' },
          { deviceId: 'b', status: 'sent' },
        ],
      })
    ).toBeNull();
    // A manual update still running for this device.
    expect(why(dev('a', { lastUpdate: { ok: false, pending: true, version: STOCK, at: NOW - 1000 } }))).toBe(
      'updating'
    );
    expect(
      why(dev('a', { lastUpdate: { ok: false, pending: true, version: STOCK, at: NOW - AUTO_UPDATE_TIMEOUT_MS } }))
    ).toBeNull();
  });

  it('numeric semver: 0.10.0 is newer than 0.9.0', () => {
    const plan = step(input({ devices: [dev('a', { agentVersion: '0.9.0' })], stockVersion: '0.10.0' }));
    expect(plan.send).toEqual({ deviceId: 'a', from: '0.9.0', to: '0.10.0' });
  });

  it('never auto-updates old (< 0.2.0) or unknown agents', () => {
    const plan = step(
      input({ devices: [dev('old', { agentVersion: '0.1.0' }), dev('unknown', { agentVersion: undefined })] })
    );
    expect(plan.send).toBeNull();
    expect(deviceAutoUpdateView(dev('old', { agentVersion: '0.1.0' }), input()).state).toBe('needs-reinstall');
  });

  it('does nothing when the switch is off or the stock version is unknown', () => {
    expect(step(input({ enabled: false })).send).toBeNull();
    expect(step(input({ stockVersion: null })).send).toBeNull();
    expect(deviceAutoUpdateView(dev('a'), input({ enabled: false })).state).toBe('disabled');
  });
});

describe('auto-update rollout', () => {
  it('updates one device at a time (serial rollout)', () => {
    const p1 = step(input());
    expect(p1.send).toEqual({ deviceId: 'a', from: '0.2.0', to: STOCK });
    expect(p1.state.inFlight).toMatchObject({ deviceId: 'a', to: STOCK, startedMs: NOW });
    // Next check while a is still updating: nothing else goes out.
    const p2 = step(input({ state: p1.state, now: NOW + 60_000 }));
    expect(p2.send).toBeNull();
    expect(p2.events).toEqual([]);
    expect(deviceAutoUpdateView(dev('a'), input({ state: p1.state }))).toMatchObject({
      state: 'updating',
      target: STOCK,
    });
    expect(deviceAutoUpdateView(dev('b'), input({ state: p1.state }))).toMatchObject({
      state: 'scheduled',
      target: STOCK,
    });
  });

  it('waits for a manual update in flight anywhere in the fleet', () => {
    const devices = [dev('a', { lastUpdate: { ok: false, pending: true, version: STOCK, at: NOW - 5000 } }), dev('b')];
    expect(step(input({ devices })).send).toBeNull();
  });

  it('success when the device reconnects on the target version; then the next device goes', () => {
    const p1 = step(input());
    const r = applyUpdateResult(p1.state, { deviceId: 'a', ok: true }, NOW + 5000);
    expect(r.events).toEqual([]);
    expect(r.state.inFlight?.resultOk).toBe(true);
    const p2 = step(
      input({ devices: [dev('a', { agentVersion: STOCK }), dev('b'), dev('c')], state: r.state, now: NOW + 20_000 })
    );
    expect(p2.events).toEqual([{ type: 'agent.update.auto.done', deviceId: 'a', from: '0.2.0', to: STOCK }]);
    expect(p2.send).toEqual({ deviceId: 'b', from: '0.2.0', to: STOCK });
  });

  it('no reconnect on the target version within 10 minutes → failed (timeout)', () => {
    const p1 = step(input({ devices: [dev('a')] }));
    const early = step(input({ devices: [dev('a')], state: p1.state, now: NOW + AUTO_UPDATE_TIMEOUT_MS - 1 }));
    expect(early.events).toEqual([]);
    expect(early.state.inFlight?.deviceId).toBe('a');
    const late = step(input({ devices: [dev('a')], state: p1.state, now: NOW + AUTO_UPDATE_TIMEOUT_MS }));
    expect(late.events[0]).toEqual({
      type: 'agent.update.failed',
      deviceId: 'a',
      from: '0.2.0',
      to: STOCK,
      reason: 'timeout',
    });
    expect(late.state.lastFailure.a).toEqual({ version: STOCK, reason: 'timeout', at: NOW + AUTO_UPDATE_TIMEOUT_MS });
    expect(late.state.attempts[STOCK].a).toBe(1);
    // One failure is retried (fewer than 2 attempts), here in the same step.
    expect(late.send).toEqual({ deviceId: 'a', from: '0.2.0', to: STOCK });
  });

  it('agent.update.result ok:false fails at once; results of other devices are ignored', () => {
    const p1 = step(input());
    expect(applyUpdateResult(p1.state, { deviceId: 'b', ok: false, error: 'x' }, NOW).events).toEqual([]);
    const r = applyUpdateResult(p1.state, { deviceId: 'a', ok: false, error: ' bad signature ' }, NOW + 1);
    expect(r.events).toEqual([
      { type: 'agent.update.failed', deviceId: 'a', from: '0.2.0', to: STOCK, reason: 'bad signature' },
    ]);
    expect(r.state.inFlight).toBeNull();
  });

  it('gives up on a device after 2 failed attempts for the same version', () => {
    let state: AutoUpdateState = emptyAutoUpdateState();
    const devices = [dev('a')];
    for (let i = 0; i < 2; i += 1) {
      const p = step(input({ devices, state }));
      expect(p.send?.deviceId).toBe('a');
      state = applyUpdateResult(p.state, { deviceId: 'a', ok: false, error: 'disk full' }, NOW).state;
    }
    expect(step(input({ devices, state })).send).toBeNull();
    expect(deviceAutoUpdateView(dev('a'), input({ devices, state }))).toMatchObject({
      state: 'gave-up',
      lastFailure: { version: STOCK, reason: 'disk full' },
    });
    // A newer stock version starts a fresh count.
    expect(step(input({ devices, state, stockVersion: '0.4.0' })).send?.to).toBe('0.4.0');
  });

  it('halts after 2 DIFFERENT devices fail the same version; resume clears it', () => {
    let state: AutoUpdateState = emptyAutoUpdateState();
    // a fails twice: same device, no halt.
    for (let i = 0; i < 2; i += 1) {
      const p = step(input({ devices: [dev('a')], state }));
      const r = applyUpdateResult(p.state, { deviceId: 'a', ok: false, error: 'e1' }, NOW);
      expect(r.events.some((e) => e.type === 'agent.update.halted')).toBe(false);
      state = r.state;
    }
    expect(state.halted).toBeNull();
    // b fails: second distinct device → halt.
    const pb = step(input({ state }));
    expect(pb.send?.deviceId).toBe('b');
    const rb = applyUpdateResult(pb.state, { deviceId: 'b', ok: false, error: 'e2' }, NOW + 7);
    expect(rb.events.map((e) => e.type)).toEqual(['agent.update.failed', 'agent.update.halted']);
    expect(rb.state.halted).toMatchObject({
      version: STOCK,
      at: NOW + 7,
      devices: [
        { deviceId: 'a', reason: 'e1' },
        { deviceId: 'b', reason: 'e2' },
      ],
    });
    expect(rb.state.halted?.reason).toContain('b: e2');
    // Halted: c is not touched; its view says so.
    expect(step(input({ state: rb.state })).send).toBeNull();
    expect(deviceAutoUpdateView(dev('c'), input({ state: rb.state })).state).toBe('halted');
    // Another version is not halted.
    expect(step(input({ state: rb.state, stockVersion: '0.4.0' })).send?.deviceId).toBe('a');

    // Resume: halt cleared, counter restarted; a stays given up, b gets its 2nd try first.
    const resumed = resumeAutoUpdate(rb.state);
    expect(resumed.halted).toBeNull();
    expect(resumed.failedDevices[STOCK]).toBeUndefined();
    expect(resumed.attempts[STOCK]).toEqual({ a: 2, b: 1 });
    const pr = step(input({ state: resumed }));
    expect(pr.send?.deviceId).toBe('b');
    // One more failure after the resume does not halt again by itself.
    const rr = applyUpdateResult(pr.state, { deviceId: 'b', ok: false, error: 'e3' }, NOW);
    expect(rr.state.halted).toBeNull();
  });

  it('timeouts count toward the halt as well', () => {
    let state: AutoUpdateState = emptyAutoUpdateState();
    let now = NOW;
    const p1 = step(input({ state, now }));
    expect(p1.send?.deviceId).toBe('a');
    now += AUTO_UPDATE_TIMEOUT_MS;
    const p2 = step(input({ state: p1.state, now })); // a timed out; a retried
    expect(p2.send?.deviceId).toBe('a');
    state = applyUpdateResult(p2.state, { deviceId: 'a', ok: false, error: 'x' }, now).state;
    const p3 = step(input({ state, now })); // a gave up → b
    expect(p3.send?.deviceId).toBe('b');
    now += AUTO_UPDATE_TIMEOUT_MS;
    const p4 = step(input({ state: p3.state, now }));
    expect(p4.events.map((e) => e.type)).toEqual(['agent.update.failed', 'agent.update.halted']);
    expect(p4.send).toBeNull();
  });

  it('a send that did not go out is undone without counting a failure', () => {
    const p1 = step(input());
    const s = abortInFlight(p1.state, 'a');
    expect(s.inFlight).toBeNull();
    expect(s.attempts).toEqual({});
  });

  it('a removed device in flight is forgotten', () => {
    const p1 = step(input());
    const p2 = step(input({ devices: [dev('b')], state: p1.state, now: NOW + 1 }));
    expect(p2.events).toEqual([]);
    expect(p2.send?.deviceId).toBe('b');
  });

  it('is pure: the input state is not modified', () => {
    const state = emptyAutoUpdateState();
    const snapshot = JSON.stringify(state);
    step(input({ state }));
    expect(JSON.stringify(state)).toBe(snapshot);
  });
});

describe('auto-update persistence and settings', () => {
  const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'fleet-auto-'));

  it('settings files without the key load autoUpdateAgents = true', () => {
    const dir = tmp();
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ protectedPaths: ['*.pst'], aiAccess: false }));
    expect(new FleetStore(dir).loadSettings({ protectedPaths: [], aiAccess: true, autoUpdateAgents: true })).toEqual({
      protectedPaths: ['*.pst'],
      aiAccess: false,
      autoUpdateAgents: true,
    });
  });

  it('round-trips the state (incl. halt) and survives a corrupt file', () => {
    const dir = tmp();
    const store = new FleetStore(dir);
    expect(store.loadAutoUpdate()).toEqual(emptyAutoUpdateState());
    let state = step(input()).state;
    state = applyUpdateResult(state, { deviceId: 'a', ok: false, error: 'e' }, NOW).state;
    state = step(input({ state })).state; // a retried
    state = applyUpdateResult(state, { deviceId: 'a', ok: false, error: 'e' }, NOW).state;
    state = step(input({ state })).state; // b
    state = applyUpdateResult(state, { deviceId: 'b', ok: false, error: 'e' }, NOW).state;
    expect(state.halted).not.toBeNull();
    store.saveAutoUpdate(state);
    expect(new FleetStore(dir).loadAutoUpdate()).toEqual(state);
    writeFileSync(path.join(dir, 'auto-update.json'), '{not json');
    expect(new FleetStore(dir).loadAutoUpdate()).toEqual(emptyAutoUpdateState());
    expect(sanitizeAutoUpdateState({ inFlight: { deviceId: 1 }, halted: 'x' })).toEqual(emptyAutoUpdateState());
  });

  it('the AI API cannot change settings or trigger an agent update', () => {
    const registry = new DeviceRegistry();
    const { device } = registry.enroll(registry.issueEnrollmentCode(NOW), 'PC-A', {}, NOW);
    const settings = { protectedPaths: [] as string[], aiAccess: true, autoUpdateAgents: true };
    const svc = new FleetService(HostKeyStore.generate(), registry, { send: () => true });
    const api = new FleetAiApi({ service: svc, settings: () => settings, now: () => NOW }, 'ab'.repeat(32));
    const call = (p: string, body: unknown) =>
      api.handle({ method: 'POST', path: p, authorization: `Bearer ${'ab'.repeat(32)}`, body: JSON.stringify(body) });
    for (const p of ['/settings', '/update', '/agent-update', '/autoUpdate', '/resume']) {
      expect(call(p, { autoUpdateAgents: false, deviceId: device.id }).status).toBe(404);
    }
    for (const kind of ['agent.update', 'agent_update', 'settings']) {
      expect(call('/request', { deviceId: device.id, kind, reason: 'x', params: {} }).status).toBe(400);
    }
    expect(settings.autoUpdateAgents).toBe(true);
    expect(registry.get(device.id)?.lastUpdate).toBeUndefined();
  });
});
