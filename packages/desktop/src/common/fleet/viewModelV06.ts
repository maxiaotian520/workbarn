/**
 * Presentation logic for the v0.6 fleet features (messages.md §9): remote
 * desktop sessions, commands as the employee, background jobs, file transfer,
 * clean-browser control and maintenance windows. Pure (no Node / DOM), shared
 * by the renderer and tests; strings are returned as data, the components
 * translate them.
 */

import type { Device, JsonValue, Kind, PendingOp } from './types';

/** Kinds whose result may carry a host-saved screenshot. */
export const IMAGE_KINDS: ReadonlySet<Kind> = new Set<Kind>(['desk_screen', 'desk_input', 'browser_do']);

/** What the approval dialog shows for a v0.6 kind (null for other kinds). */
export type V06Details =
  | { type: 'desk'; minutes: number; purpose?: string }
  | { type: 'command'; command: string; runAs: 'employee' | 'system'; visible: boolean; job: boolean }
  | { type: 'push'; source: string; target: string; size: number | null; overwrite: boolean; sha256: string }
  | { type: 'pull'; path: string; sensitive: boolean }
  | { type: 'window'; minutes: number }
  | { type: 'browser'; action: string; target: string };

const obj = (v: JsonValue): Record<string, JsonValue> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {};
const str = (v: JsonValue | undefined): string => (typeof v === 'string' ? v : '');
const num = (v: JsonValue | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, Math.round(n)));

/** Details for the approval card of a v0.6 op. Minutes are shown as the
 *  agent / host will apply them (desk 1..30, default 30; window 5..60, default 30). */
export function v06Details(op: Pick<PendingOp, 'kind' | 'params'>): V06Details | null {
  const p = obj(op.params);
  switch (op.kind) {
    case 'desk_start': {
      const purpose = str(p.purpose);
      return { type: 'desk', minutes: clamp(num(p.minutes) ?? 30, 1, 30), ...(purpose ? { purpose } : {}) };
    }
    case 'user_run':
      return { type: 'command', command: str(p.command), runAs: 'employee', visible: p.visible === true, job: false };
    case 'job_start':
      return {
        type: 'command',
        command: str(p.command),
        runAs: p.asUser === true ? 'employee' : 'system',
        visible: false,
        job: true,
      };
    case 'file_push':
      return {
        type: 'push',
        source: str(p.source),
        target: str(p.path),
        size: num(p.size),
        overwrite: p.overwrite === true,
        sha256: str(p.sha256),
      };
    case 'file_pull':
      return { type: 'pull', path: str(p.path), sensitive: p.sensitive === true };
    case 'maint_window':
      return { type: 'window', minutes: clamp(num(p.minutes) ?? 30, 5, 60) };
    case 'browser_do':
      return { type: 'browser', action: str(p.action), target: str(p.url) || str(p.selector) };
    default:
      return null;
  }
}

/** Kinds where "can it be undone" does not apply (sessions, windows). */
export function undoNotApplicable(kind: Kind): boolean {
  return kind === 'desk_start' || kind === 'maint_window' || kind === 'browser_open';
}

/** End of a live remote desktop session in ms, or null. */
export function deskSessionUntil(device: Pick<Device, 'info'>, nowMs: number): number | null {
  const s = device.info.deskUntil;
  return typeof s === 'number' && s * 1000 > nowMs ? s * 1000 : null;
}

/** Until when the clean browser is open (ms), or null. */
export function browserOpenUntil(device: Pick<Device, 'info'>, nowMs: number): number | null {
  const s = device.info.browserUntil;
  return typeof s === 'number' && s * 1000 > nowMs ? s * 1000 : null;
}

/** End of a live maintenance window in ms, or null. */
export function maintWindowUntil(device: Pick<Device, 'maintWindow'>, nowMs: number): number | null {
  const w = device.maintWindow;
  return w && w.untilMs > nowMs ? w.untilMs : null;
}

/** True when the device's agent reports a v0.6 capability (e.g. 'desk'). */
export function hasCapability(device: Pick<Device, 'capabilities'>, capability: string): boolean {
  return (device.capabilities ?? []).includes(capability);
}

/** True when a finished op has a host-saved screenshot to show. */
export function opHasImage(op: Pick<PendingOp, 'kind' | 'result'>): boolean {
  if (!IMAGE_KINDS.has(op.kind) || typeof op.result?.output !== 'string') return false;
  try {
    const o = JSON.parse(op.result.output) as unknown;
    return !!o && typeof o === 'object' && typeof (o as Record<string, unknown>).image === 'string';
  } catch {
    return false;
  }
}
