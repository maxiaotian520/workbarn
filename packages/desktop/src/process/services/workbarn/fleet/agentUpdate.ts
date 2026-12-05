/**
 * Agent self-update, host side (messages.md §8.6, rules.md §15.6). Only the
 * operator starts an update (device drawer, two-step confirm with the device
 * name typed); the AI API has no update endpoint.
 *
 * The host sends the STOCK agent exe (no embedded config — the agent appends
 * its own) with an Ed25519 signature over
 *   UTF-8 `fleet-agent-update|<version>|<sha256>|<deviceId>`
 * made with the same host signing key the agent pinned at install time.
 */

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import type { HostKeyStore } from './keystore';
import type { Envelope } from '@/common/fleet/types';

export type AgentUpdateBody = {
  version: string;
  sha256: string;
  size: number;
  data: string;
  sig: string;
};

/** The exact message the host signs (and the agent verifies). */
export function updateSigningMessage(version: string, sha256: string, deviceId: string): string {
  return `fleet-agent-update|${version}|${sha256}|${deviceId}`;
}

export function buildAgentUpdateBody(
  keystore: HostKeyStore,
  exe: Buffer,
  version: string,
  deviceId: string
): AgentUpdateBody {
  const sha256 = createHash('sha256').update(exe).digest('hex');
  return {
    version,
    sha256,
    size: exe.length,
    data: exe.toString('base64'),
    sig: keystore.signHex(updateSigningMessage(version, sha256, deviceId)),
  };
}

export function agentUpdateEnvelope(deviceId: string, body: AgentUpdateBody, nowMs: number): Envelope {
  return {
    v: 1,
    id: `upd_${nowMs.toString(36)}_${body.sha256.slice(0, 8)}`,
    type: 'agent.update',
    ts: new Date(nowMs).toISOString().slice(0, 19) + 'Z',
    deviceId,
    body,
  };
}

/** First `x.y.z` in a `--version` printout. */
export function parseVersionOutput(text: string): string | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

type Cached = { key: string; version: string | null };
let cached: Cached | null = null;

export type ExecVersion = (exe: string) => Promise<string>;

const defaultExec: ExecVersion = (exe) =>
  new Promise((resolve, reject) => {
    execFile(exe, ['--version'], { timeout: 5000, windowsHide: true, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
  });

/**
 * Version of the stock agent exe, by running `fleet-agent.exe --version`
 * (cached by mtime + size). Agents before 0.2.0 have no `--version` and treat
 * an unknown argument as "double-click → install as a service", so the exe is
 * only run when its bytes contain the literal `--version` (the new arm of its
 * argument match); otherwise the version is unknown (null).
 */
export async function readAgentVersion(exe: string, run: ExecVersion = defaultExec): Promise<string | null> {
  let st: fs.Stats;
  try {
    st = fs.statSync(exe);
  } catch {
    return null;
  }
  const key = `${exe}|${st.mtimeMs}|${st.size}`;
  if (cached?.key === key) return cached.version;
  let version: string | null = null;
  try {
    const bytes = fs.readFileSync(exe);
    if (bytes.includes(Buffer.from('--version', 'ascii'))) {
      version = parseVersionOutput(await run(exe));
    }
  } catch {
    version = null;
  }
  cached = { key, version };
  return version;
}

/** Test-only: forget the cached version. */
export function __resetAgentVersionCache(): void {
  cached = null;
}
