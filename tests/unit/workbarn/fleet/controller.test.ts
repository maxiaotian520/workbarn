import {
  __resetFleetControllerForTests,
  fleetController,
  isTailnetIPv4,
  orderHosts,
} from '@process/services/workbarn/fleet/controller';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => __resetFleetControllerForTests());
afterEach(() => __resetFleetControllerForTests());

describe('fleet controller (in-memory fallback, no listener)', () => {
  it('snapshot is empty before any device enrolls', () => {
    const snap = fleetController.snapshot();
    expect(snap.devices).toHaveLength(0);
    expect(snap.totalCount).toBe(0);
    expect(snap.onlineCount).toBe(0);
  });

  it('a safe op is sent at once (failing when offline); a risky op waits and approve tries to send', () => {
    // Tier 0 goes out immediately; d1 has no connection, so it fails as offline.
    const safe = fleetController.requestOp({ deviceId: 'd1', kind: 'fs_read', params: { path: 'C:\\x' }, reason: 'r' });
    expect(safe.status).toBe('failed');
    expect(fleetController.deviceOps('d1')[0].result?.error).toBe('device-offline');

    const risky = fleetController.requestOp({
      deviceId: 'd1',
      kind: 'fs_delete',
      params: { path: 'C:\\users\\w\\a' },
      reason: 'cleanup',
    });
    expect(risky.status).toBe('awaiting_approval');
    expect(fleetController.snapshot().pending).toHaveLength(1);

    // No live connection for d1, so the signed op is minted but not delivered.
    const res = fleetController.approve(risky.opId);
    expect(res.ok).toBe(true);
    expect(res.sent).toBe(false);
  });

  it('reject removes the op from pending', () => {
    const op = fleetController.requestOp({ deviceId: 'd1', kind: 'cmd_run', params: { command: 'x' }, reason: 'fix' });
    fleetController.reject(op.opId);
    expect(fleetController.snapshot().pending).toHaveLength(0);
  });

  it('generateInstaller is not ready until the fleet has started', () => {
    const r = fleetController.generateInstaller();
    expect(r.ready).toBe(false);
    expect(r.reason).toBe('fleet-not-started');
  });
});

describe('fleet controller Tailscale support', () => {
  it('recognizes tailnet (100.64.0.0/10) addresses only', () => {
    expect(isTailnetIPv4('100.100.10.20')).toBe(true);
    expect(isTailnetIPv4('100.64.0.1')).toBe(true);
    expect(isTailnetIPv4('100.127.255.254')).toBe(true);
    expect(isTailnetIPv4('100.63.0.1')).toBe(false);
    expect(isTailnetIPv4('100.128.0.1')).toBe(false);
    expect(isTailnetIPv4('192.168.1.10')).toBe(false);
  });

  it('dials the hostname and LAN first, tailnet address last as the fallback', () => {
    const hosts = orderHosts('host-pc', ['100.100.10.20', '192.168.1.10'], 47800);
    expect(hosts).toEqual(['host-pc:47800', '192.168.1.10:47800', '100.100.10.20:47800']);
  });

  it('embeds a saved auth key only when Tailscale is chosen, and remembers it', async () => {
    const dataDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'fleetctl-')), 'fleet');
    await fleetController.start({ dataDir, port: 0 });
    expect(fleetController.snapshot().tailscale?.authkeySet).toBe(false);

    const withTs = fleetController.generateInstaller({ tailscaleAuthkey: 'tskey-test-123' });
    expect(withTs.ready).toBe(true);
    expect(withTs.tailscaleIncluded).toBe(true);
    expect(fleetController.snapshot().tailscale?.authkeySet).toBe(true);
    if (withTs.agentBundled) {
      const exe = readFileSync(path.join(withTs.bundleDir!, 'fleet-agent.exe'));
      expect(exe.includes(Buffer.from('"tailscale_authkey":"tskey-test-123"'))).toBe(true);
    }

    // LAN-only build: key stays saved but is not embedded, and no MSI ships.
    const lanOnly = fleetController.generateInstaller({ useTailscale: false });
    expect(lanOnly.tailscaleIncluded).toBe(false);
    expect(lanOnly.tailscaleMsiBundled).toBe(false);
    if (lanOnly.agentBundled) {
      const exe = readFileSync(path.join(lanOnly.bundleDir!, 'fleet-agent.exe'));
      expect(exe.includes(Buffer.from('"tailscale_authkey":""'))).toBe(true);
    }

    // The saved key survives a restart.
    await __resetFleetControllerForTests();
    await fleetController.start({ dataDir, port: 0 });
    expect(fleetController.snapshot().tailscale?.authkeySet).toBe(true);
    expect(fleetController.generateInstaller().tailscaleIncluded).toBe(true);
  });

  it('each generate writes a new dated, ready-to-send zip and remembers the newest', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'fleetctl-'));
    try {
      const dataDir = path.join(root, 'fleet');
      await fleetController.start({ dataDir, port: 0 });
      expect(fleetController.installerDir()).toBe(path.join(dataDir, 'installers'));
      const first = fleetController.generateInstaller({ useTailscale: false });
      const second = fleetController.generateInstaller({ useTailscale: false });
      if (!first.agentBundled) {
        // No agent exe on this machine: nothing to send, so no zip is made.
        expect(first.zipPath).toBeUndefined();
        return;
      }
      expect(path.dirname(first.zipPath!)).toBe(path.join(dataDir, 'installers'));
      expect(path.basename(first.zipPath!)).toMatch(/^FleetInstaller-\d{4}-\d{2}-\d{2}\.zip$/);
      expect(path.basename(second.zipPath!)).toMatch(/^FleetInstaller-\d{4}-\d{2}-\d{2} \(2\)\.zip$/);
      expect(existsSync(first.zipPath!)).toBe(true);
      expect(fleetController.lastInstallerZip()).toBe(second.zipPath);
      // The zip carries the same self-configured exe as the folder.
      const zip = readFileSync(second.zipPath!);
      expect(zip.includes(Buffer.from('fleet-agent.exe'))).toBe(true);
      expect(zip.includes(Buffer.from('README.txt'))).toBe(true);
    } finally {
      await __resetFleetControllerForTests();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('takes optional components from the drop-in folder or the environment override', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'fleetctl-'));
    vi.stubEnv('WORKBARN_FLEET_AGENT_EXE', '');
    vi.stubEnv('WORKBARN_FLEET_TAILSCALE_MSI', '');
    try {
      const dataDir = path.join(root, 'fleet');
      await fleetController.start({ dataDir, port: 0 });
      const missing = fleetController.generateInstaller({ tailscaleAuthkey: 'tskey-test-123' });
      // Nothing provided yet: the result says where the files have to go, and that folder exists.
      expect(missing.agentBundled).toBe(false);
      expect(missing.tailscaleMsiBundled).toBe(false);
      expect(missing.componentsDir).toBe(path.join(dataDir, 'components'));
      expect(existsSync(missing.componentsDir!)).toBe(true);

      writeFileSync(path.join(missing.componentsDir!, 'fleet-agent.exe'), 'stock-agent');
      writeFileSync(path.join(missing.componentsDir!, 'tailscale.msi'), 'msi');
      const dropped = fleetController.generateInstaller();
      expect(dropped.agentBundled).toBe(true);
      expect(dropped.tailscaleMsiBundled).toBe(true);
      expect(readFileSync(path.join(dropped.bundleDir!, 'fleet-agent.exe')).includes(Buffer.from('stock-agent'))).toBe(
        true
      );

      // An explicit path wins over the drop-in folder.
      const elsewhere = path.join(root, 'elsewhere');
      mkdirSync(elsewhere);
      writeFileSync(path.join(elsewhere, 'agent.exe'), 'pinned-agent');
      vi.stubEnv('WORKBARN_FLEET_AGENT_EXE', path.join(elsewhere, 'agent.exe'));
      const pinned = fleetController.generateInstaller();
      expect(readFileSync(path.join(pinned.bundleDir!, 'fleet-agent.exe')).includes(Buffer.from('pinned-agent'))).toBe(
        true
      );
    } finally {
      vi.unstubAllEnvs();
      await __resetFleetControllerForTests();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
