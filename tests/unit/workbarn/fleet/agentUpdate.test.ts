import {
  __resetAgentVersionCache,
  agentUpdateEnvelope,
  buildAgentUpdateBody,
  parseVersionOutput,
  readAgentVersion,
  updateSigningMessage,
} from '@process/services/workbarn/fleet/agentUpdate';
import { HostKeyStore } from '@process/services/workbarn/fleet/keystore';
import { compareVersions, updateAvailable } from '@/common/fleet/viewModel';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => __resetAgentVersionCache());

describe('agent self-update (messages.md §8.6)', () => {
  it('signs exactly fleet-agent-update|<version>|<sha256>|<deviceId> with the host key', () => {
    const ks = HostKeyStore.generate();
    const exe = Buffer.from('MZ fake agent bytes');
    const body = buildAgentUpdateBody(ks, exe, '0.2.1', 'dev_1_abcd');
    const sha = createHash('sha256').update(exe).digest('hex');
    expect(body.sha256).toBe(sha);
    expect(body.size).toBe(exe.length);
    expect(Buffer.from(body.data, 'base64').equals(exe)).toBe(true);
    expect(updateSigningMessage('0.2.1', sha, 'dev_1_abcd')).toBe(`fleet-agent-update|0.2.1|${sha}|dev_1_abcd`);
    expect(ks.verifyHex(`fleet-agent-update|0.2.1|${sha}|dev_1_abcd`, body.sig)).toBe(true);
    // Bound to the device and version.
    expect(ks.verifyHex(`fleet-agent-update|0.2.1|${sha}|dev_2_ffff`, body.sig)).toBe(false);
    expect(ks.verifyHex(`fleet-agent-update|0.2.2|${sha}|dev_1_abcd`, body.sig)).toBe(false);
    const env = agentUpdateEnvelope('dev_1_abcd', body, Date.parse('2026-11-05T10:00:00Z'));
    expect(env).toMatchObject({ v: 1, type: 'agent.update', deviceId: 'dev_1_abcd', ts: '2026-11-05T10:00:00Z' });
  });

  it('only runs an exe that knows --version, and caches by mtime and size', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'fleetupd-'));
    const old = path.join(dir, 'old.exe');
    writeFileSync(old, 'MZ old agent without the flag');
    const run = vi.fn(async () => 'fleet-agent 0.2.1\n');
    // An old agent would treat --version as "install me": never run it.
    expect(await readAgentVersion(old, run)).toBeNull();
    expect(run).not.toHaveBeenCalled();

    const fresh = path.join(dir, 'new.exe');
    writeFileSync(fresh, 'MZ ... "--version" ... new agent');
    expect(await readAgentVersion(fresh, run)).toBe('0.2.1');
    expect(await readAgentVersion(fresh, run)).toBe('0.2.1');
    expect(run).toHaveBeenCalledTimes(1);
    expect(await readAgentVersion(path.join(dir, 'missing.exe'), run)).toBeNull();
  });

  it('parses versions and compares them numerically', () => {
    expect(parseVersionOutput('fleet-agent 0.10.2')).toBe('0.10.2');
    expect(parseVersionOutput('nothing')).toBeNull();
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('0.2.0', '0.2.0')).toBe(0);
    expect(compareVersions('v1.0.0', '1.0.0-beta')).toBe(0);
    expect(compareVersions('0.2', '0.2.1')).toBeLessThan(0);
    expect(updateAvailable('0.2.0', '0.1.0')).toBe(true);
    expect(updateAvailable('0.2.0', '0.2.0')).toBe(false);
    expect(updateAvailable(null, '0.1.0')).toBe(false);
    expect(updateAvailable('0.2.0', undefined)).toBe(true);
  });
});
