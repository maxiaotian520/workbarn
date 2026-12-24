import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEVICE_IDLE_MS, MAX_DEVICES, PAIRING_MS, PhoneAccess } from '@process/services/workbarn/phone/access';
import { isTailscaleAddress, tailscaleAddress } from '@process/services/workbarn/phone/tailscale';

let folder: string;
let file: string;
let now: number;
const open = (): PhoneAccess => new PhoneAccess(file, () => now);
const pair = (access: PhoneAccess, name = 'iPhone'): string => {
  const paired = access.pair(access.startPairing().code, name);
  if (typeof paired === 'string') throw new Error(paired);
  return paired.secret;
};

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'phone-access-'));
  file = path.join(folder, 'state', 'phone-devices.json');
  now = 1_000_000_000;
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

describe('PhoneAccess', () => {
  it('lets a phone in after pairing, also after a restart, and stores no secret', () => {
    const access = open();
    const { code } = access.startPairing();
    const paired = access.pair(code, 'iPhone');
    if (typeof paired === 'string') throw new Error(paired);
    expect(open().authenticate(paired.secret)?.name).toBe('iPhone');
    const stored = readFileSync(file, 'utf8');
    expect(stored).not.toContain(paired.secret);
    expect(stored).not.toContain(code);
    expect(JSON.stringify(access.list())).not.toContain('hash');
  });

  it('accepts a code once, for five minutes, and only the newest one', () => {
    const access = open();
    const first = access.startPairing().code;
    const second = access.startPairing().code;
    expect(access.pair(first, 'a')).toBe('pairingExpired');
    expect(access.pair('', 'a')).toBe('pairingExpired');
    expect(access.pair(second, 'a')).toHaveProperty('secret');
    expect(access.pair(second, 'b')).toBe('pairingExpired');
    const late = access.startPairing().code;
    now += PAIRING_MS;
    expect(access.pair(late, 'c')).toBe('pairingExpired');
    const cancelled = access.startPairing().code;
    access.cancelPairing();
    expect(access.pair(cancelled, 'd')).toBe('pairingExpired');
    expect(open().pair(access.startPairing().code, 'after a restart')).toBe('pairingExpired');
  });

  it('refuses unknown, removed and long unused phones', () => {
    const access = open();
    const secret = pair(access);
    expect(access.authenticate('')).toBeNull();
    expect(access.authenticate(secret + 'x')).toBeNull();
    now += DEVICE_IDLE_MS;
    expect(access.authenticate(secret)).not.toBeNull();
    now += DEVICE_IDLE_MS + 1;
    expect(access.authenticate(secret)).toBeNull();
    expect(access.list()).toEqual([]);
    const other = pair(access);
    access.revoke(access.list()[0].id);
    expect(access.authenticate(other)).toBeNull();
    expect(open().authenticate(other)).toBeNull();
  });

  it('stops at the most phones it keeps', () => {
    const access = open();
    for (let index = 0; index < MAX_DEVICES; index += 1) pair(access, `phone ${index}`);
    expect(access.pair(access.startPairing().code, 'one more')).toBe('tooManyDevices');
  });
});

describe('tailscale address', () => {
  const row = (address: string) => ({ address, family: 'IPv4', internal: false }) as never;
  it('takes only the Tailscale interface, not another network in the same range', () => {
    expect(tailscaleAddress({ 'Wi-Fi': [row('192.168.1.5')], Carrier: [row('100.80.0.9')] })).toBe('');
    expect(tailscaleAddress({ Tailscale: [row('169.254.3.3'), row('100.77.1.2')] })).toBe('100.77.1.2');
  });
  it('knows the range', () => {
    for (const address of ['100.64.0.1', '100.127.255.254', '::ffff:100.77.1.2'])
      expect(isTailscaleAddress(address)).toBe(true);
    for (const address of ['100.63.0.1', '100.128.0.1', '10.0.0.1', '127.0.0.1', '1100.77.1.2', ''])
      expect(isTailscaleAddress(address)).toBe(false);
  });
});
