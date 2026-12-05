import { classify, isProtectedPath, minTier } from '@process/services/workbarn/fleet/tiers';
import hostRules from '@process/services/workbarn/fleet/tierRules.json';
import { HostKeyStore } from '@process/services/workbarn/fleet/keystore';
import { DeviceRegistry } from '@process/services/workbarn/fleet/registry';
import { FleetService } from '@process/services/workbarn/fleet/service';
import fixture from './tierExamples.json';
import type { JsonValue, Kind } from '@/common/fleet/types';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The originals live with the Rust agent. Point WORKBARN_FLEET_PROTOCOL_DIR at its `protocol` folder to
// also check that the host copies are identical (the agent compiles the original in).
const PROTOCOL_DIR = process.env.WORKBARN_FLEET_PROTOCOL_DIR || '';
const agentFile = (name: string): string => (PROTOCOL_DIR ? path.join(PROTOCOL_DIR, name) : '');

describe('fleet tier rules', () => {
  it('classifies every shared example exactly like the agent does', () => {
    const failures: string[] = [];
    for (const ex of fixture.examples) {
      const got = classify(ex.kind as Kind, ex.params as JsonValue);
      if (got.tier !== ex.tier) failures.push(`${ex.note}: want ${ex.tier}, got ${got.tier} (${got.rule})`);
    }
    expect(failures).toEqual([]);
  });

  it.runIf(fs.existsSync(agentFile('tiers.json')))('host rule table is a verbatim copy of the agent table', () => {
    const original = JSON.parse(fs.readFileSync(agentFile('tiers.json'), 'utf8')) as unknown;
    expect(hostRules).toEqual(original);
  });

  it.runIf(fs.existsSync(agentFile('tier-examples.json')))(
    'host fixture is a verbatim copy of the agent fixture',
    () => {
      const original = JSON.parse(fs.readFileSync(agentFile('tier-examples.json'), 'utf8')) as unknown;
      expect(fixture).toEqual(original);
    }
  );

  it('minTier can raise but never lower a tier', () => {
    expect(classify('cmd_run', { command: 'format D: /q', minTier: 0 }).tier).toBe(3);
    expect(classify('cmd_run', { command: 'winget install X', minTier: 1 }).tier).toBe(2);
    expect(minTier({ minTier: -4 })).toBe(0);
    expect(minTier({ minTier: 9 })).toBe(3);
  });

  it('cmd_readonly with PowerShell expansion syntax is tier 3 readonly-unsafe-syntax (rules.md §16.1)', () => {
    // Every listed substring blocks on its own, wherever it appears.
    for (const sub of hostRules.readonlyForbidden.substrings) {
      const got = classify('cmd_readonly', { command: `Get-Service x${sub}y` });
      expect(got, JSON.stringify(sub)).toEqual({ tier: 3, rule: 'readonly-unsafe-syntax' });
    }
    expect(classify('cmd_readonly', { command: 'Get-Date; Remove-Item C:\\x' })).toEqual({
      tier: 3,
      rule: 'readonly-unsafe-syntax',
    });
    expect(classify('cmd_readonly', { command: 'Get-Service Tailscale' })).toEqual({ tier: 0, rule: 'cmd_readonly' });
    expect(classify('cmd_readonly', {})).toEqual({ tier: 0, rule: 'cmd_readonly' });
    // minTier cannot lower a tier-3 block.
    expect(classify('cmd_readonly', { command: 'Get-Item $x', minTier: 0 }).tier).toBe(3);
  });

  it('a blocked cmd_readonly is never sent, for any agent version (rules.md §16.1)', () => {
    const registry = new DeviceRegistry();
    const { device } = registry.enroll(registry.issueEnrollmentCode(1000), 'OLD-PC', {}, 1000);
    registry.markSeen(device.id, 1000, { agentVersion: '0.1.0' });
    let sends = 0;
    const svc = new FleetService(HostKeyStore.generate(), registry, { send: () => (sends += 1) > 0 });
    const op = svc.requestOp({
      deviceId: device.id,
      kind: 'cmd_readonly',
      params: { command: 'Get-Service (Start-Process notepad)' },
      reason: 'x',
      nowMs: 1000,
      source: 'ai',
    });
    expect(op).toMatchObject({ status: 'blocked', tier: 3, blockedReason: 'readonly-unsafe-syntax' });
    expect(sends).toBe(0);
  });

  it('long-path prefix is still protected', () => {
    expect(isProtectedPath('\\\\?\\C:\\Windows\\System32\\x.dll')).toBe(true);
    expect(isProtectedPath('C:\\Users\\w\\Windows\\x.txt')).toBe(false);
  });
});
