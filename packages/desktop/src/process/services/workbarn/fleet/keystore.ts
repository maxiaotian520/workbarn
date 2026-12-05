/**
 * The host's signing key — the "seal" that authorizes destructive fleet
 * operations. Only an operator clicking "同意" in the UI causes a signature;
 * the private key never leaves this process and is stored sealed at rest.
 *
 * The key is Ed25519. `publicKeyHex()` returns the raw 32-byte key the agent
 * pins at install time; `signHex()` returns the raw 64-byte signature the agent
 * verifies. Both encodings match the Rust `ed25519-dalek` side exactly.
 */

import {
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify,
  createPrivateKey,
  createPublicKey,
  type KeyObject,
} from 'node:crypto';

/** Pluggable at-rest protection. Production wires Electron safeStorage (DPAPI
 *  on Windows); tests pass an identity sealer. */
export type Sealer = {
  seal: (plain: Buffer) => Buffer;
  unseal: (sealed: Buffer) => Buffer;
};

export const identitySealer: Sealer = {
  seal: (b) => b,
  unseal: (b) => b,
};

export class HostKeyStore {
  private constructor(
    private readonly privateKey: KeyObject,
    private readonly publicKey: KeyObject
  ) {}

  static generate(): HostKeyStore {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return new HostKeyStore(privateKey, publicKey);
  }

  /** Raw 32-byte public key as lowercase hex (what the agent pins). */
  publicKeyHex(): string {
    const jwk = this.publicKey.export({ format: 'jwk' }) as { x?: string };
    if (!jwk.x) {
      throw new Error('fleet: unexpected key export (missing x)');
    }
    return Buffer.from(jwk.x, 'base64url').toString('hex');
  }

  /** Ed25519 signature over `payload`, raw 64 bytes as lowercase hex. */
  signHex(payload: string): string {
    const sig = cryptoSign(null, Buffer.from(payload, 'utf8'), this.privateKey);
    return Buffer.from(sig).toString('hex');
  }

  /** Verify a hex signature with this key — used in tests and self-checks. */
  verifyHex(payload: string, sigHex: string): boolean {
    try {
      return cryptoVerify(null, Buffer.from(payload, 'utf8'), this.publicKey, Buffer.from(sigHex, 'hex'));
    } catch {
      return false;
    }
  }

  /** Serialize the private key as sealed PKCS8 DER (base64 of sealed bytes). */
  exportSealed(sealer: Sealer): string {
    const pkcs8 = this.privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer;
    return sealer.seal(pkcs8).toString('base64');
  }

  static loadSealed(sealedB64: string, sealer: Sealer): HostKeyStore {
    const pkcs8 = sealer.unseal(Buffer.from(sealedB64, 'base64'));
    const privateKey = createPrivateKey({ key: pkcs8, type: 'pkcs8', format: 'der' });
    const publicKey = createPublicKey(privateKey);
    return new HostKeyStore(privateKey, publicKey);
  }
}
