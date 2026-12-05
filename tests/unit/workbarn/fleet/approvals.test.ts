import { canonicalJson, opHash, signingPayload } from '@process/services/workbarn/fleet/protocol';
import { HostKeyStore, identitySealer } from '@process/services/workbarn/fleet/keystore';
import { isoSeconds, mintApproval } from '@process/services/workbarn/fleet/approvals';
import { describe, expect, it } from 'vitest';

describe('fleet protocol hashing', () => {
  it('canonical json sorts object keys recursively', () => {
    const a = canonicalJson({ b: 1, a: { d: 2, c: 3 } });
    const b = canonicalJson({ a: { c: 3, d: 2 }, b: 1 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('op hash is key-order independent but content/kind sensitive', () => {
    const p1 = { path: 'C:\\x', value: 1 };
    const p2 = { value: 1, path: 'C:\\x' };
    expect(opHash('cmd_run', p1)).toBe(opHash('cmd_run', p2));
    expect(opHash('fs_delete', { path: 'C:\\a' })).not.toBe(opHash('fs_delete', { path: 'C:\\b' }));
    expect(opHash('fs_delete', p1)).not.toBe(opHash('fs_write', p1));
  });

  it('signing payload has the exact contract shape', () => {
    const payload = signingPayload({
      op_id: 'op_1',
      device_id: 'dev_1',
      op_hash: 'abcd',
      issued_at: '2026-10-20T10:00:00Z',
      expires_at: '2026-10-20T10:05:00Z',
      nonce: 'n1',
      tier: 2,
    });
    // Must equal the Rust agent's crypto::signing_payload byte for byte.
    expect(payload).toBe('fleet-approval-v2\nop_1\ndev_1\nabcd\n2026-10-20T10:00:00Z\n2026-10-20T10:05:00Z\nn1\n2');
  });
});

describe('approval minting', () => {
  it('produces a verifiable signature bound to the operation', () => {
    const ks = HostKeyStore.generate();
    const nowMs = Date.parse('2026-10-20T10:00:00Z');
    const approval = mintApproval(ks, {
      opId: 'op_1',
      deviceId: 'dev_1',
      kind: 'fs_delete',
      params: { path: 'C:\\Users\\w\\notes.txt' },
      nowMs,
      tier: 1,
      nonce: 'n1',
    });

    expect(approval.tier).toBe(1);
    expect(approval.op_hash).toBe(opHash('fs_delete', { path: 'C:\\Users\\w\\notes.txt' }));
    expect(approval.issued_at).toBe('2026-10-20T10:00:00Z');
    expect(approval.expires_at).toBe('2026-10-20T10:05:00Z');
    expect(ks.verifyHex(signingPayload(approval), approval.sig)).toBe(true);
  });

  it('a signature does not verify once any field is altered', () => {
    const ks = HostKeyStore.generate();
    const approval = mintApproval(ks, {
      opId: 'op_1',
      deviceId: 'dev_1',
      kind: 'cmd_run',
      params: { command: 'x' },
      nowMs: Date.parse('2026-10-20T10:00:00Z'),
      tier: 1,
    });
    const tampered = { ...approval, op_hash: 'ffff' };
    // Relabelling a one-click approval as two-step also breaks the signature.
    expect(ks.verifyHex(signingPayload({ ...approval, tier: 2 }), approval.sig)).toBe(false);
    expect(ks.verifyHex(signingPayload(tampered), approval.sig)).toBe(false);
  });

  it('iso seconds drops milliseconds', () => {
    expect(isoSeconds(Date.parse('2026-10-20T10:00:00.789Z'))).toBe('2026-10-20T10:00:00Z');
  });
});

describe('host key store', () => {
  it('public key is raw 32 bytes (64 hex chars)', () => {
    const ks = HostKeyStore.generate();
    expect(ks.publicKeyHex()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('sign/verify round trips and survives sealed export/import', () => {
    const ks = HostKeyStore.generate();
    const payload = 'hello-fleet';
    const sig = ks.signHex(payload);
    expect(ks.verifyHex(payload, sig)).toBe(true);

    const sealed = ks.exportSealed(identitySealer);
    const reloaded = HostKeyStore.loadSealed(sealed, identitySealer);
    expect(reloaded.publicKeyHex()).toBe(ks.publicKeyHex());
    // A signature from the reloaded key verifies against the original public key.
    expect(ks.verifyHex(payload, reloaded.signHex(payload))).toBe(true);
  });
});
