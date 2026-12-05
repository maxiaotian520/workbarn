/**
 * On-disk persistence for the fleet, under the fleet data dir:
 *   cert.pem / key.pem   the host TLS certificate (generated once, reused)
 *   signing-key.sealed   the Ed25519 signing key, sealed at rest
 *   registry.json        enrolled devices
 *   tailscale-authkey.sealed  optional Tailscale auth key, sealed at rest
 *   audit/YYYY-MM.jsonl  audit trail of requests, approvals, results, identity
 *   ops.json             last 300 ops with results (output trimmed to 200 KB each)
 *   settings.json        operator protection list + "allow AI" + "auto-update agents" switches
 *   auto-update.json     automatic agent update state (in flight, failures, halt)
 *   ai-api.json          port + bearer token of the local AI API (rewritten at start)
 *
 * The signing key's at-rest protection is pluggable (`Sealer`): the app wires
 * Electron safeStorage (DPAPI on Windows); tests pass an identity sealer.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fingerprintOfPem, generateHostCert, type HostCert } from './cert';
import { HostKeyStore, type Sealer } from './keystore';
import { DeviceRegistry } from './registry';
import { sanitizePatterns } from './protect';
import { emptyAutoUpdateState, sanitizeAutoUpdateState, type AutoUpdateState } from './autoUpdate';
import type { FleetSettings } from '@/common/fleet/ipcTypes';
import type { PendingOp } from '@/common/fleet/types';

/** Stored op output is cut to this many UTF-8 bytes (memory keeps it whole). */
export const OPS_OUTPUT_MAX_BYTES = 200 * 1024;
export const TRUNCATED_MARKER = '\n…[truncated by Workbarn: output over 200 KB]';

/** A copy of `op` whose result output fits OPS_OUTPUT_MAX_BYTES. */
export function trimOpForStorage(op: PendingOp, maxBytes = OPS_OUTPUT_MAX_BYTES): PendingOp {
  const out = op.result?.output;
  if (typeof out !== 'string' || Buffer.byteLength(out, 'utf8') <= maxBytes) return op;
  const cut = Buffer.from(out, 'utf8').subarray(0, maxBytes).toString('utf8').replace(/�+$/, '');
  return { ...op, result: { ...op.result!, output: cut + TRUNCATED_MARKER } };
}

export class FleetStore {
  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  private p(name: string): string {
    return path.join(this.dir, name);
  }

  private writeAtomic(name: string, data: string): void {
    const tmp = this.p(name + '.tmp');
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, this.p(name));
  }

  /** Load the host certificate, generating and persisting it on first run. */
  loadOrCreateCert(): HostCert {
    if (fs.existsSync(this.p('cert.pem')) && fs.existsSync(this.p('key.pem'))) {
      const certPem = fs.readFileSync(this.p('cert.pem'), 'utf8');
      const keyPem = fs.readFileSync(this.p('key.pem'), 'utf8');
      return { certPem, keyPem, fingerprint: fingerprintOfPem(certPem) };
    }
    const hc = generateHostCert();
    this.writeAtomic('cert.pem', hc.certPem);
    this.writeAtomic('key.pem', hc.keyPem);
    return hc;
  }

  /** Load the signing key, generating and sealing it on first run. */
  loadOrCreateKeystore(sealer: Sealer): HostKeyStore {
    const f = this.p('signing-key.sealed');
    if (fs.existsSync(f)) {
      return HostKeyStore.loadSealed(fs.readFileSync(f, 'utf8'), sealer);
    }
    const ks = HostKeyStore.generate();
    this.writeAtomic('signing-key.sealed', ks.exportSealed(sealer));
    return ks;
  }

  loadRegistry(): DeviceRegistry {
    const f = this.p('registry.json');
    return fs.existsSync(f) ? DeviceRegistry.fromJSON(fs.readFileSync(f, 'utf8')) : new DeviceRegistry();
  }

  saveRegistry(registry: DeviceRegistry): void {
    this.writeAtomic('registry.json', registry.toJSON());
  }

  /** Append one audit event to `audit/YYYY-MM.jsonl` (rules.md §11). Never
   *  throws: auditing must not break the operation it records. */
  appendAudit(event: { at: number } & Record<string, unknown>): void {
    try {
      const dir = this.p('audit');
      fs.mkdirSync(dir, { recursive: true });
      const month = new Date(event.at).toISOString().slice(0, 7);
      fs.appendFileSync(
        path.join(dir, `${month}.jsonl`),
        JSON.stringify({ ...event, iso: new Date(event.at).toISOString() }) + '\n'
      );
    } catch {
      // best effort
    }
  }

  /** Op history (last MAX_OPS ops) saved by the controller. Corrupt or
   *  missing file → empty history. */
  loadOps(): PendingOp[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.p('ops.json'), 'utf8')) as { ops?: unknown };
      const list = Array.isArray(parsed.ops) ? parsed.ops : [];
      return list.filter(
        (o): o is PendingOp =>
          !!o &&
          typeof o === 'object' &&
          typeof (o as PendingOp).opId === 'string' &&
          typeof (o as PendingOp).deviceId === 'string'
      );
    } catch {
      return [];
    }
  }

  /** Persist op history with each stored output trimmed to OPS_OUTPUT_MAX_BYTES. */
  saveOps(ops: readonly PendingOp[]): void {
    try {
      this.writeAtomic('ops.json', JSON.stringify({ version: 1, ops: ops.map((o) => trimOpForStorage(o)) }));
    } catch {
      // best effort: history is a convenience, never block an operation
    }
  }

  /** Protection settings (`settings.json`); defaults for anything missing. */
  loadSettings(defaults: FleetSettings): FleetSettings {
    try {
      const raw = JSON.parse(fs.readFileSync(this.p('settings.json'), 'utf8')) as Partial<FleetSettings>;
      return {
        protectedPaths: Array.isArray(raw.protectedPaths)
          ? sanitizePatterns(raw.protectedPaths)
          : [...defaults.protectedPaths],
        aiAccess: typeof raw.aiAccess === 'boolean' ? raw.aiAccess : defaults.aiAccess,
        // Files written before v0.5 have no key: default (on).
        autoUpdateAgents: typeof raw.autoUpdateAgents === 'boolean' ? raw.autoUpdateAgents : defaults.autoUpdateAgents,
      };
    } catch {
      return {
        protectedPaths: [...defaults.protectedPaths],
        aiAccess: defaults.aiAccess,
        autoUpdateAgents: defaults.autoUpdateAgents,
      };
    }
  }

  /** Automatic agent update state (rules.md §16.2); empty when missing or corrupt. */
  loadAutoUpdate(): AutoUpdateState {
    try {
      return sanitizeAutoUpdateState(JSON.parse(fs.readFileSync(this.p('auto-update.json'), 'utf8')));
    } catch {
      return emptyAutoUpdateState();
    }
  }

  saveAutoUpdate(state: AutoUpdateState): void {
    try {
      this.writeAtomic('auto-update.json', JSON.stringify(state, null, 2));
    } catch {
      // best effort
    }
  }

  saveSettings(s: FleetSettings): void {
    this.writeAtomic('settings.json', JSON.stringify(s, null, 2));
  }

  /** Where the AI API listens and its bearer token; rewritten at each start. */
  writeAiApiInfo(info: { port: number; token: string; pid: number; startedAt: string }): void {
    this.writeAtomic('ai-api.json', JSON.stringify(info, null, 2));
  }

  /** The operator's Tailscale auth key, sealed at rest like the signing key.
   *  Empty string when none is saved (or it cannot be unsealed). */
  loadTailscaleAuthkey(sealer: Sealer): string {
    const f = this.p('tailscale-authkey.sealed');
    if (!fs.existsSync(f)) {
      return '';
    }
    try {
      return sealer.unseal(Buffer.from(fs.readFileSync(f, 'utf8'), 'base64')).toString('utf8');
    } catch {
      return '';
    }
  }

  /** Save (or, with an empty key, remove) the sealed Tailscale auth key. */
  saveTailscaleAuthkey(key: string, sealer: Sealer): void {
    const f = this.p('tailscale-authkey.sealed');
    if (!key) {
      fs.rmSync(f, { force: true });
      return;
    }
    this.writeAtomic('tailscale-authkey.sealed', sealer.seal(Buffer.from(key, 'utf8')).toString('base64'));
  }
}
