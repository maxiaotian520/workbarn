/**
 * Mints approval tokens. An approval binds one operator click to exactly one
 * operation on one device, for a short window, usable once. The agent re-checks
 * every field and the signature before doing anything destructive, so this is
 * the host end of the "no click, no change" guarantee.
 */

import { randomBytes } from 'node:crypto';
import type { HostKeyStore } from './keystore';
import { opHash, signingPayload, type Approval, type JsonValue, type Kind } from './protocol';

export const DEFAULT_TTL_MS = 5 * 60 * 1000;

/** ISO-8601 UTC to whole seconds (e.g. 2026-10-20T10:00:00Z), matching the
 *  agent's clock so the lexical expiry comparison is well-defined. */
export function isoSeconds(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

export type MintInput = {
  opId: string;
  deviceId: string;
  kind: Kind;
  params: JsonValue;
  nowMs: number;
  ttlMs?: number;
  /** The tier the operator confirmed (1 or 2). The agent refuses an approval
   *  for a lower tier than it computes itself. */
  tier: number;
  /** Override only in tests; production uses a fresh random nonce. */
  nonce?: string;
};

export function mintApproval(keystore: HostKeyStore, input: MintInput): Approval {
  const ttl = input.ttlMs ?? DEFAULT_TTL_MS;
  const fields = {
    op_id: input.opId,
    device_id: input.deviceId,
    op_hash: opHash(input.kind, input.params),
    issued_at: isoSeconds(input.nowMs),
    expires_at: isoSeconds(input.nowMs + ttl),
    nonce: input.nonce ?? randomBytes(16).toString('hex'),
    tier: input.tier,
  };
  const sig = keystore.signHex(signingPayload(fields));
  return { ...fields, sig };
}
