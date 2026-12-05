/**
 * Device registry: tracks which endpoints have enrolled, their last-seen time
 * and reported status. Enrollment codes are one-time and time-limited, so a
 * leaked installer can only ever register a new machine (which the operator
 * sees and can remove) — it cannot take over an existing one.
 *
 * Enrollment hands the agent a per-device secret; the agent must present it
 * on every reconnect (fleet/protocol/rules.md §12). Only SHA-256 hashes
 * of codes and secrets are kept, and both survive a host restart via
 * toJSON/fromJSON. No Electron dependency, so it runs under plain vitest.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AgentUpdateState, Device, DeviceInfo, DeviceStatus, MaintWindow } from '@/common/fleet/types';

export type { Device, DeviceInfo, DeviceStatus } from '@/common/fleet/types';

/** A device counts as offline if it has not been seen within this window. */
export const OFFLINE_AFTER_MS = 90_000;
/** Online window while an op is running on the device (300 s cmd limit + margin). */
export const BUSY_ONLINE_MS = 330_000;
/** Installers stay usable until their code is spent (operator choice,
 *  2026-11-04); still one-time, and a leaked one can only add a visible new
 *  device. Matches the host certificate's 10-year lifetime. */
export const DEFAULT_CODE_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

export type Enrolled = { device: Device; secret: string };

export class DeviceRegistry {
  private devices = new Map<string, Device>();
  /** sha256(code) → expiry. */
  private codes = new Map<string, number>();
  private seq = 0;

  /** Issue a one-time enrollment code embedded into a generated installer. */
  issueEnrollmentCode(nowMs: number, ttlMs: number = DEFAULT_CODE_TTL_MS): string {
    const code = randomBytes(12).toString('hex');
    this.codes.set(sha256(code), nowMs + ttlMs);
    return code;
  }

  /** Enroll a new device, consuming a valid, unexpired code, and hand it a
   *  fresh secret (returned once; only its hash is stored). Throws otherwise. */
  enroll(code: string, name: string, info: DeviceInfo, nowMs: number): Enrolled {
    const key = sha256(code);
    const expiresAtMs = this.codes.get(key);
    if (expiresAtMs === undefined) {
      throw new Error('fleet: unknown or already-used enrollment code');
    }
    this.codes.delete(key); // one-time use
    if (nowMs > expiresAtMs) {
      throw new Error('fleet: enrollment code expired');
    }
    this.seq += 1;
    const id = `dev_${this.seq}_${randomBytes(4).toString('hex')}`;
    const secret = randomBytes(32).toString('hex');
    const device: Device = { id, name, enrolledAt: nowMs, lastSeenMs: nowMs, info, secretHash: sha256(secret) };
    this.devices.set(id, device);
    return { device, secret };
  }

  /** Constant-time check of the secret a reconnecting agent presents. */
  verifySecret(id: string, secret: unknown): boolean {
    const d = this.devices.get(id);
    if (!d?.secretHash || typeof secret !== 'string' || secret.length === 0) {
      return false;
    }
    const a = Buffer.from(sha256(secret), 'hex');
    const b = Buffer.from(d.secretHash, 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  markAuthFailed(id: string, nowMs: number): boolean {
    const d = this.devices.get(id);
    if (!d) return false;
    d.authFailedAt = nowMs;
    return true;
  }

  markSeen(
    id: string,
    nowMs: number,
    patch?: Partial<Pick<Device, 'agentVersion' | 'metrics' | 'info' | 'capabilities'>>
  ): void {
    const d = this.devices.get(id);
    if (!d) {
      return;
    }
    d.lastSeenMs = nowMs;
    d.authFailedAt = undefined;
    if (patch?.agentVersion !== undefined) d.agentVersion = patch.agentVersion;
    if (patch?.metrics !== undefined) d.metrics = patch.metrics;
    if (patch?.info !== undefined) d.info = { ...d.info, ...patch.info };
    if (patch?.capabilities !== undefined) d.capabilities = [...patch.capabilities];
  }

  /** Merge reported state into a device's info (e.g. deskUntil after desk_start). */
  patchInfo(id: string, info: Partial<DeviceInfo>): boolean {
    const d = this.devices.get(id);
    if (!d) return false;
    d.info = { ...d.info, ...info };
    return true;
  }

  /** Open (or, with undefined, end) a maintenance window (messages.md §9.6). */
  setMaintWindow(id: string, window: MaintWindow | undefined): boolean {
    const d = this.devices.get(id);
    if (!d) return false;
    d.maintWindow = window ? { ...window } : undefined;
    return true;
  }

  /** `busy`: the device is running an op the host sent. The agent runs ops
   *  synchronously (cmd up to 300 s) without heartbeats, so a busy device
   *  stays online for BUSY_ONLINE_MS since its last message. */
  statusOf(id: string, nowMs: number, busy = false): DeviceStatus {
    const d = this.devices.get(id);
    if (!d) {
      return 'offline';
    }
    const window = busy ? BUSY_ONLINE_MS : OFFLINE_AFTER_MS;
    return nowMs - d.lastSeenMs <= window ? 'online' : 'offline';
  }

  get(id: string): Device | undefined {
    return this.devices.get(id);
  }

  list(): Device[] {
    return [...this.devices.values()];
  }

  remove(id: string): boolean {
    return this.devices.delete(id);
  }

  /** Operator renames a device (friendly label). */
  rename(id: string, name: string): boolean {
    const d = this.devices.get(id);
    if (!d || !name.trim()) {
      return false;
    }
    d.name = name.trim();
    return true;
  }

  /** Operator records the account email for a device (auto-report unreliable). */
  setEmail(id: string, email: string): boolean {
    const d = this.devices.get(id);
    if (!d) {
      return false;
    }
    d.email = email.trim();
    return true;
  }

  /** Pause/resume change requests for one device (rules.md §11). */
  setPaused(id: string, paused: boolean, reason: 'operator' | 'rate-limit' = 'operator'): boolean {
    const d = this.devices.get(id);
    if (!d) return false;
    d.paused = paused;
    d.pausedReason = paused ? reason : undefined;
    return true;
  }

  /** Record the state of the last agent self-update (messages.md §8.6). */
  setLastUpdate(id: string, state: AgentUpdateState): boolean {
    const d = this.devices.get(id);
    if (!d) return false;
    d.lastUpdate = state;
    return true;
  }

  toJSON(): string {
    return JSON.stringify({
      devices: [...this.devices.values()],
      seq: this.seq,
      codes: [...this.codes.entries()].map(([hash, expiresAtMs]) => ({ hash, expiresAtMs })),
    });
  }

  static fromJSON(data: string): DeviceRegistry {
    const r = new DeviceRegistry();
    try {
      const parsed = JSON.parse(data) as {
        devices?: Device[];
        seq?: number;
        codes?: { hash: string; expiresAtMs: number }[];
      };
      for (const d of parsed.devices ?? []) {
        r.devices.set(d.id, d);
      }
      for (const c of parsed.codes ?? []) {
        if (typeof c.hash === 'string' && typeof c.expiresAtMs === 'number') r.codes.set(c.hash, c.expiresAtMs);
      }
      r.seq = parsed.seq ?? r.devices.size;
    } catch {
      // Corrupt or empty store: start fresh rather than crash the service.
    }
    return r;
  }
}
