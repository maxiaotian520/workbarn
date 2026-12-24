/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PhoneDevice } from '@/common/types/phoneRemote';

type StoredDevice = PhoneDevice & { hash: string };

export const PAIRING_MS = 5 * 60_000;
/** A phone that was not used for this long must be paired again. */
export const DEVICE_IDLE_MS = 30 * 24 * 60 * 60_000;
export const MAX_DEVICES = 10;
/** `lastSeenAt` is written at most this often: the page asks every few seconds. */
const SEEN_WRITE_MS = 60_000;

const digest = (secret: string): Buffer => createHash('sha256').update(secret).digest();

const isStored = (value: unknown): value is StoredDevice => {
  const row = value as Partial<StoredDevice> | null;
  return Boolean(
    row &&
    typeof row.id === 'string' &&
    typeof row.name === 'string' &&
    typeof row.hash === 'string' &&
    /^[0-9a-f]{64}$/.test(row.hash) &&
    typeof row.pairedAt === 'number' &&
    typeof row.lastSeenAt === 'number'
  );
};

/**
 * Who may use the phone page. There is no password: the computer shows a one-time code (as a QR code), the phone trades
 * it for a random secret, and only the secret's hash is stored. Both are 256 random bits, so they cannot be guessed.
 */
export class PhoneAccess {
  private devices: StoredDevice[];
  /** At most one code is valid at a time, and only in memory: a restart voids it. */
  private pairing: { hash: Buffer; expiresAt: number } | null = null;

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now
  ) {
    this.devices = this.read();
  }

  startPairing(): { code: string; expiresAt: number } {
    const code = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + PAIRING_MS;
    this.pairing = { hash: digest(code), expiresAt };
    return { code, expiresAt };
  }

  cancelPairing(): void {
    this.pairing = null;
  }

  /** Trades the code for a device secret; the code is used up. */
  pair(code: string, name: string): { secret: string; device: PhoneDevice } | 'pairingExpired' | 'tooManyDevices' {
    const pairing = this.pairing;
    if (!pairing || pairing.expiresAt <= this.now() || !timingSafeEqual(pairing.hash, digest(code)))
      return 'pairingExpired';
    if (this.list().length >= MAX_DEVICES) return 'tooManyDevices';
    this.pairing = null;
    const secret = randomBytes(32).toString('base64url');
    const at = this.now();
    const device: StoredDevice = {
      id: randomUUID(),
      name,
      pairedAt: at,
      lastSeenAt: at,
      hash: digest(secret).toString('hex'),
    };
    this.write([...this.devices, device]);
    return { secret, device: publicDevice(device) };
  }

  authenticate(secret: string): PhoneDevice | null {
    if (!secret) return null;
    const hash = digest(secret);
    const at = this.now();
    const device = this.devices.find((row) => timingSafeEqual(Buffer.from(row.hash, 'hex'), hash));
    if (!device || at - device.lastSeenAt > DEVICE_IDLE_MS) return null;
    if (at - device.lastSeenAt > SEEN_WRITE_MS) {
      device.lastSeenAt = at;
      try {
        this.write(this.devices);
      } catch (error) {
        // Not a reason to turn the phone away.
        console.warn('[PhoneRemote] Failed to note the last use:', error);
      }
    }
    return publicDevice(device);
  }

  list(): PhoneDevice[] {
    return this.devices.filter((row) => this.now() - row.lastSeenAt <= DEVICE_IDLE_MS).map(publicDevice);
  }

  revoke(id: string): void {
    this.write(this.devices.filter((row) => row.id !== id));
  }

  private read(): StoredDevice[] {
    try {
      const value = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { devices?: unknown };
      return Array.isArray(value.devices) ? value.devices.filter(isStored) : [];
    } catch {
      return [];
    }
  }

  /** The list in memory changes only once it is stored, so a removed phone cannot come back after a restart. */
  private write(devices: StoredDevice[]): void {
    const kept = devices.filter((row) => this.now() - row.lastSeenAt <= DEVICE_IDLE_MS);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify({ devices: kept }, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, this.file);
    this.devices = kept;
  }
}

const publicDevice = ({ id, name, pairedAt, lastSeenAt }: StoredDevice): PhoneDevice => ({
  id,
  name,
  pairedAt,
  lastSeenAt,
});
