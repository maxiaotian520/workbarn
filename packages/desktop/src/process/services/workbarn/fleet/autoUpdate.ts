/**
 * Automatic agent updates (fleet/protocol/rules.md §16.2) — the pure
 * decision logic. The controller feeds it the live devices, ops, stock agent
 * version, the operator switch and the persisted state, then carries out what
 * it returns (send one signed agent.update, write audit events, save state).
 *
 * Rules:
 *  - a device is eligible when it is online, not paused, runs agent ≥ 0.2.0
 *    (older agents cannot update themselves: they need one manual reinstall)
 *    and older than the stock agent, has no op `sent` / `awaiting_approval`,
 *    no update in flight, and fewer than 2 failed auto attempts for the target;
 *  - at most ONE update is in flight across the fleet (serial rollout);
 *  - success: the device reconnects reporting the target version (or newer);
 *    failure: `agent.update.result` with ok:false, or no reconnect on the
 *    target version within 10 minutes;
 *  - 2 DIFFERENT devices failing the same target version halt auto-updates
 *    for that version until the operator resumes them.
 */

import { compareVersions } from '@/common/fleet/viewModel';
import type { AutoUpdateFailure, AutoUpdateHalt, DeviceAutoUpdateView } from '@/common/fleet/ipcTypes';
import type { AgentUpdateState, DeviceStatus, OpStatus } from '@/common/fleet/types';

/** Oldest agent that can update itself (remote update arrived in 0.2.0). */
export const AUTO_UPDATE_MIN_AGENT = '0.2.0';
/** No reconnect on the target version within this long → failed. */
export const AUTO_UPDATE_TIMEOUT_MS = 10 * 60_000;
/** Background re-check interval (also runs on every hello / heartbeat). */
export const AUTO_UPDATE_TICK_MS = 5 * 60_000;
/** Failed auto attempts per device and target version before giving up. */
export const AUTO_UPDATE_MAX_ATTEMPTS = 2;
/** Distinct devices failing one target version that halt the rollout. */
export const AUTO_UPDATE_HALT_DEVICES = 2;
/** Reason recorded when the device did not come back on the new version. */
export const AUTO_UPDATE_TIMEOUT_REASON = 'timeout';

export type AutoUpdateInFlight = {
  deviceId: string;
  from: string;
  to: string;
  startedMs: number;
  /** The agent reported `agent.update.result` ok:true; waiting for its reconnect. */
  resultOk?: boolean;
};

/** Persisted state (`<fleet dir>/auto-update.json`). */
export type AutoUpdateState = {
  inFlight: AutoUpdateInFlight | null;
  /** Failed auto attempts: target version → device id → count. */
  attempts: Record<string, Record<string, number>>;
  /** Devices that failed a version since it was last resumed (halt counter). */
  failedDevices: Record<string, { deviceId: string; reason: string }[]>;
  /** Last failed auto update per device. */
  lastFailure: Record<string, AutoUpdateFailure>;
  halted: AutoUpdateHalt | null;
};

export const emptyAutoUpdateState = (): AutoUpdateState => ({
  inFlight: null,
  attempts: {},
  failedDevices: {},
  lastFailure: {},
  halted: null,
});

/** What the planner needs to know about a device. */
export type AutoUpdateDevice = {
  id: string;
  status: DeviceStatus;
  agentVersion?: string;
  paused?: boolean;
  lastUpdate?: AgentUpdateState;
};

export type AutoUpdateInput = {
  devices: readonly AutoUpdateDevice[];
  ops: readonly { deviceId: string; status: OpStatus }[];
  /** Version of the stock agent exe; null when missing or unreadable. */
  stockVersion: string | null;
  /** settings.autoUpdateAgents */
  enabled: boolean;
  state: AutoUpdateState;
  now: number;
};

export type AutoUpdateEvent =
  | { type: 'agent.update.auto.done'; deviceId: string; from: string; to: string }
  | { type: 'agent.update.failed'; deviceId: string; from: string; to: string; reason: string }
  | { type: 'agent.update.halted'; version: string; reason: string };

export type AutoUpdateSend = { deviceId: string; from: string; to: string };

export type AutoUpdatePlan = {
  state: AutoUpdateState;
  events: AutoUpdateEvent[];
  /** Send the signed stock agent to this device now (state already marks it in flight). */
  send: AutoUpdateSend | null;
};

const SEMVER = /^\s*v?(\d+)\.(\d+)\.(\d+)/i;

/** True when the agent can be updated remotely: a parseable x.y.z ≥ 0.2.0. */
export function supportsAutoUpdate(agentVersion: string | undefined): boolean {
  return !!agentVersion && SEMVER.test(agentVersion) && compareVersions(agentVersion, AUTO_UPDATE_MIN_AGENT) >= 0;
}

const clone = (s: AutoUpdateState): AutoUpdateState => JSON.parse(JSON.stringify(s)) as AutoUpdateState;

const BUSY: ReadonlySet<OpStatus> = new Set<OpStatus>(['sent', 'awaiting_approval']);

/** A manual update sent within the timeout and still waiting for its result. */
const manualPending = (d: AutoUpdateDevice, now: number): boolean =>
  d.lastUpdate?.pending === true && now - d.lastUpdate.at < AUTO_UPDATE_TIMEOUT_MS;

/** Why `device` is not updated right now, or null when it is eligible. */
export function autoUpdateBlocker(device: AutoUpdateDevice, input: Omit<AutoUpdateInput, 'devices'>): string | null {
  const { stockVersion, state, now } = input;
  if (!supportsAutoUpdate(device.agentVersion)) return 'needs-reinstall';
  if (state.inFlight?.deviceId === device.id || manualPending(device, now)) return 'updating';
  if (!stockVersion) return 'unknown-target';
  if (compareVersions(device.agentVersion!, stockVersion) >= 0) return 'up-to-date';
  if (!input.enabled) return 'disabled';
  if (state.halted?.version === stockVersion) return 'halted';
  if ((state.attempts[stockVersion]?.[device.id] ?? 0) >= AUTO_UPDATE_MAX_ATTEMPTS) return 'gave-up';
  if (device.status !== 'online') return 'offline';
  if (device.paused) return 'paused';
  if (input.ops.some((o) => o.deviceId === device.id && BUSY.has(o.status))) return 'busy';
  return null;
}

/** Record a failed attempt of the in-flight update (mutates `s`). */
function fail(s: AutoUpdateState, reason: string, now: number, events: AutoUpdateEvent[]): void {
  const f = s.inFlight;
  if (!f) return;
  s.inFlight = null;
  const byDevice = (s.attempts[f.to] ??= {});
  byDevice[f.deviceId] = (byDevice[f.deviceId] ?? 0) + 1;
  s.lastFailure[f.deviceId] = { version: f.to, reason, at: now };
  events.push({ type: 'agent.update.failed', deviceId: f.deviceId, from: f.from, to: f.to, reason });
  const failed = (s.failedDevices[f.to] ??= []);
  const prior = failed.find((x) => x.deviceId === f.deviceId);
  if (prior) prior.reason = reason;
  else failed.push({ deviceId: f.deviceId, reason });
  if (failed.length >= AUTO_UPDATE_HALT_DEVICES && s.halted?.version !== f.to) {
    const summary = failed.map((x) => `${x.deviceId}: ${x.reason}`).join('; ');
    s.halted = { version: f.to, reason: summary, at: now, devices: failed.map((x) => ({ ...x })) };
    events.push({ type: 'agent.update.halted', version: f.to, reason: summary });
  }
}

/**
 * One planning step: settle the in-flight update (success by reported
 * version, failure by timeout), then — if nothing is in flight — pick the
 * first eligible device. Pure: returns a new state.
 */
export function planAutoUpdate(input: AutoUpdateInput): AutoUpdatePlan {
  const s = clone(input.state);
  const events: AutoUpdateEvent[] = [];
  const f = s.inFlight;
  if (f) {
    const d = input.devices.find((x) => x.id === f.deviceId);
    if (d?.agentVersion && SEMVER.test(d.agentVersion) && compareVersions(d.agentVersion, f.to) >= 0) {
      s.inFlight = null;
      events.push({ type: 'agent.update.auto.done', deviceId: f.deviceId, from: f.from, to: f.to });
    } else if (!d) {
      // Device removed meanwhile: forget it without counting a failure.
      s.inFlight = null;
    } else if (input.now - f.startedMs >= AUTO_UPDATE_TIMEOUT_MS) {
      fail(s, AUTO_UPDATE_TIMEOUT_REASON, input.now, events);
    }
  }
  if (s.inFlight || !input.enabled || !input.stockVersion) return { state: s, events, send: null };
  // Serial rollout also waits for a manual update that is still running.
  if (input.devices.some((d) => manualPending(d, input.now))) return { state: s, events, send: null };
  const ctx = { ...input, state: s };
  const next = input.devices.find((d) => autoUpdateBlocker(d, ctx) === null);
  if (!next) return { state: s, events, send: null };
  const send = { deviceId: next.id, from: next.agentVersion!, to: input.stockVersion };
  s.inFlight = { ...send, startedMs: input.now };
  return { state: s, events, send };
}

/** An `agent.update.result` arrived. ok:false fails the in-flight update of
 *  that device; ok:true is noted and success still waits for the reconnect.
 *  Results of manual updates (not in flight here) change nothing. */
export function applyUpdateResult(
  state: AutoUpdateState,
  result: { deviceId: string; ok: boolean; error?: string },
  now: number
): { state: AutoUpdateState; events: AutoUpdateEvent[] } {
  if (state.inFlight?.deviceId !== result.deviceId) return { state, events: [] };
  const s = clone(state);
  const events: AutoUpdateEvent[] = [];
  if (result.ok) s.inFlight!.resultOk = true;
  else fail(s, (result.error ?? '').trim().slice(0, 300) || 'failed', now, events);
  return { state: s, events };
}

/** The send itself did not go out (socket gone): undo the in-flight mark
 *  without counting a failure. */
export function abortInFlight(state: AutoUpdateState, deviceId: string): AutoUpdateState {
  if (state.inFlight?.deviceId !== deviceId) return state;
  return { ...clone(state), inFlight: null };
}

/** Operator pressed "继续自动升级": clear the halt and restart its counter
 *  (per-device attempt limits stay). */
export function resumeAutoUpdate(state: AutoUpdateState): AutoUpdateState {
  if (!state.halted) return state;
  const s = clone(state);
  delete s.failedDevices[s.halted!.version];
  s.halted = null;
  return s;
}

/** Card / drawer state of one device. */
export function deviceAutoUpdateView(
  device: AutoUpdateDevice,
  input: Omit<AutoUpdateInput, 'devices'>
): DeviceAutoUpdateView {
  const blocker = autoUpdateBlocker(device, input);
  const lastFailure = input.state.lastFailure[device.id];
  const extra = lastFailure ? { lastFailure } : {};
  const target = input.stockVersion ?? undefined;
  switch (blocker) {
    case 'needs-reinstall':
    case 'up-to-date':
    case 'unknown-target':
    case 'disabled':
      return { state: blocker, ...extra };
    case 'updating':
      return {
        state: 'updating',
        target:
          input.state.inFlight?.deviceId === device.id
            ? input.state.inFlight.to
            : (device.lastUpdate?.version ?? target),
        ...extra,
      };
    case 'halted':
    case 'gave-up':
      return { state: blocker, target, ...extra };
    default:
      // Eligible now, or waiting for the device to be online / idle / unpaused.
      return { state: 'scheduled', target, ...extra };
  }
}

/** Anything unreadable becomes the empty state. */
export function sanitizeAutoUpdateState(raw: unknown): AutoUpdateState {
  const s = emptyAutoUpdateState();
  if (!raw || typeof raw !== 'object') return s;
  const r = raw as Partial<AutoUpdateState>;
  const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const f = r.inFlight;
  if (f && str(f.deviceId) && str(f.from) && str(f.to) && num(f.startedMs)) {
    s.inFlight = {
      deviceId: f.deviceId,
      from: f.from,
      to: f.to,
      startedMs: f.startedMs,
      ...(f.resultOk ? { resultOk: true } : {}),
    };
  }
  if (r.attempts && typeof r.attempts === 'object') {
    for (const [v, byDev] of Object.entries(r.attempts)) {
      if (!byDev || typeof byDev !== 'object') continue;
      for (const [d, n] of Object.entries(byDev)) if (num(n)) (s.attempts[v] ??= {})[d] = n;
    }
  }
  if (r.failedDevices && typeof r.failedDevices === 'object') {
    for (const [v, list] of Object.entries(r.failedDevices)) {
      if (!Array.isArray(list)) continue;
      s.failedDevices[v] = list
        .filter((x) => x && str(x.deviceId))
        .map((x) => ({ deviceId: x.deviceId, reason: String(x.reason ?? '') }));
    }
  }
  if (r.lastFailure && typeof r.lastFailure === 'object') {
    for (const [d, x] of Object.entries(r.lastFailure)) {
      if (x && str(x.version) && num(x.at))
        s.lastFailure[d] = { version: x.version, reason: String(x.reason ?? ''), at: x.at };
    }
  }
  const h = r.halted;
  if (h && str(h.version) && num(h.at)) {
    s.halted = {
      version: h.version,
      reason: String(h.reason ?? ''),
      at: h.at,
      devices: Array.isArray(h.devices)
        ? h.devices
            .filter((x) => x && str(x.deviceId))
            .map((x) => ({ deviceId: x.deviceId, reason: String(x.reason ?? '') }))
        : [],
    };
  }
  return s;
}
