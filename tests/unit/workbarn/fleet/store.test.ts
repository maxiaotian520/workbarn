import { FleetStore } from '@process/services/workbarn/fleet/store';
import { identitySealer, type Sealer } from '@process/services/workbarn/fleet/keystore';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'fleetstore-'));
}

describe('fleet store persistence', () => {
  it('generates the cert once and reuses it on reload', () => {
    const dir = path.join(tmpDir(), 'fleet');
    const a = new FleetStore(dir).loadOrCreateCert();
    const b = new FleetStore(dir).loadOrCreateCert();
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.certPem).toBe(a.certPem);
  });

  it('generates the signing key once and reloads the same public key', () => {
    const dir = path.join(tmpDir(), 'fleet');
    const a = new FleetStore(dir).loadOrCreateKeystore(identitySealer);
    const b = new FleetStore(dir).loadOrCreateKeystore(identitySealer);
    expect(b.publicKeyHex()).toBe(a.publicKeyHex());
  });

  it('persists the device registry across reloads', () => {
    const dir = path.join(tmpDir(), 'fleet');
    const store = new FleetStore(dir);
    const reg = store.loadRegistry();
    const { device: dev } = reg.enroll(reg.issueEnrollmentCode(1000), 'PC-A', { os: 'Win11' }, 1000);
    store.saveRegistry(reg);

    const reg2 = new FleetStore(dir).loadRegistry();
    expect(reg2.get(dev.id)?.info.os).toBe('Win11');
  });

  it('stores the Tailscale auth key sealed (not plaintext) and can clear it', () => {
    const dir = path.join(tmpDir(), 'fleet');
    const xor: Sealer = {
      seal: (b) => Buffer.from(b.map((x) => x ^ 0x5a)),
      unseal: (b) => Buffer.from(b.map((x) => x ^ 0x5a)),
    };
    const store = new FleetStore(dir);
    expect(store.loadTailscaleAuthkey(xor)).toBe('');

    store.saveTailscaleAuthkey('tskey-secret-1', xor);
    const onDisk = readFileSync(path.join(dir, 'tailscale-authkey.sealed'), 'utf8');
    expect(onDisk.includes('tskey')).toBe(false);
    expect(new FleetStore(dir).loadTailscaleAuthkey(xor)).toBe('tskey-secret-1');

    store.saveTailscaleAuthkey('', xor);
    expect(existsSync(path.join(dir, 'tailscale-authkey.sealed'))).toBe(false);
    expect(store.loadTailscaleAuthkey(xor)).toBe('');
  });
});
