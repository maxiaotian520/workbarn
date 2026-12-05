/**
 * Host side of the fleet wire contract. These helpers MUST stay byte-for-byte
 * compatible with the Rust agent (fleet/agent/src/protocol.rs and
 * crypto.rs): the agent verifies an approval by recomputing the operation hash
 * and the signing payload, so any divergence here breaks authorization.
 *
 * Shared types live in common/fleet/types (import-safe from either process);
 * this module adds the Node-crypto hashing that only the main process needs.
 */

import { createHash } from 'node:crypto';
import type { Approval, JsonValue, Kind } from '@/common/fleet/types';

export type { Approval, Envelope, JsonValue, Kind } from '@/common/fleet/types';

/**
 * Deterministic JSON with recursively sorted object keys, matching the Rust
 * `canonical_json`: objects as {"k":v,...} (keys sorted), arrays as [...],
 * scalars via their JSON encoding. Guarantees both sides hash identical bytes
 * for equal logical values.
 */
export function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).toSorted();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * sha256(kindJson + 0x00 + canonicalParams), hex. Mirrors `protocol::op_hash`
 * in the agent: the kind is encoded as its JSON string (quotes included) and
 * separated from the params by a single NUL byte.
 */
export function opHash(kind: Kind, params: JsonValue): string {
  const kindJson = JSON.stringify(kind);
  const paramsJson = canonicalJson(params);
  const h = createHash('sha256');
  h.update(Buffer.from(kindJson, 'utf8'));
  h.update(Buffer.from([0]));
  h.update(Buffer.from(paramsJson, 'utf8'));
  return h.digest('hex');
}

/**
 * The exact bytes the host signs for an approval, matching `crypto::signing_payload`
 * in the agent. Field order and the `fleet-approval-v2` tag are part of the
 * contract; none of the fields may contain a newline. v2 signs the confirmed
 * tier, so a one-click approval cannot be relabelled as a two-step one.
 */
export function signingPayload(
  a: Pick<Approval, 'op_id' | 'device_id' | 'op_hash' | 'issued_at' | 'expires_at' | 'nonce' | 'tier'>
): string {
  return [
    'fleet-approval-v2',
    a.op_id,
    a.device_id,
    a.op_hash,
    a.issued_at,
    a.expires_at,
    a.nonce,
    String(a.tier),
  ].join('\n');
}
