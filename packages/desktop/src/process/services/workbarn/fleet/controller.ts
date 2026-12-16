/**
 * Process-side singleton the IPC layer delegates to. `start()` builds the full
 * persistent, listening stack (cert + sealed key + registry + orchestration +
 * TLS server) from a data dir; until then a non-listening in-memory stack backs
 * the UI so it renders cleanly. Approving an op mints the signed envelope and
 * sends it to the device over the TLS server.
 */

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { FleetStore } from './store';
import { FleetServer } from './server';
import { FleetService } from './service';
import { HostKeyStore, identitySealer, type Sealer } from './keystore';
import { DeviceRegistry } from './registry';
import { FleetAiApi } from './aiApi';
import { DEFAULT_PROTECTED } from './tiers';
import { sanitizePatterns } from './protect';
import { agentUpdateEnvelope, buildAgentUpdateBody, readAgentVersion } from './agentUpdate';
import { writeInstallerZip, type ZipEntry } from './installerZip';
import { prepareFilePush, streamFileChunks } from './files/filePush';
import { processResultOutput, SHOTS_DIR, sweepShots } from './files/resultFiles';
import {
  AUTO_UPDATE_TICK_MS,
  applyUpdateResult,
  deviceAutoUpdateView,
  emptyAutoUpdateState,
  planAutoUpdate,
  resumeAutoUpdate,
  type AutoUpdateEvent,
  type AutoUpdateInput,
  type AutoUpdateState,
} from './autoUpdate';
import { compareVersions, deviceNameMatches } from '@/common/fleet/viewModel';
import type {
  AgentUpdateInfo,
  DeviceView,
  FleetAutoUpdateView,
  FleetSettings,
  FleetSettingsView,
  FleetSnapshot,
  FleetTailscaleInfo,
  GenerateInstallerArgs,
  RequestOpArgs,
  RequestOpResult,
} from '@/common/fleet/ipcTypes';
import type { Envelope, PendingOp } from '@/common/fleet/types';

type Runtime = {
  service: FleetService;
  server: FleetServer;
  registry: DeviceRegistry;
  keystore: HostKeyStore;
  store: FleetStore | null;
  dataDir: string | null;
  fingerprint: string | null;
  port: number;
  sealer: Sealer;
  tailscaleAuthkey: string;
  settings: FleetSettings;
  aiApi: FleetAiApi | null;
  /** Automatic agent update state (rules.md §16.2), persisted in auto-update.json. */
  auto: AutoUpdateState;
  /** Stock agent version seen by the last auto-update check. */
  stockVersion: string | null;
};

export const defaultFleetSettings = (): FleetSettings => ({
  protectedPaths: [...DEFAULT_PROTECTED],
  aiAccess: true,
  autoUpdateAgents: true,
});

/** Op history is written at most this often (coalesced). */
const OPS_SAVE_DELAY_MS = 500;
let opsTimer: ReturnType<typeof setTimeout> | null = null;
let exitHooked = false;

function scheduleOpsSave(): void {
  if (opsTimer || !rt?.store) return;
  opsTimer = setTimeout(() => {
    opsTimer = null;
    flushOps();
  }, OPS_SAVE_DELAY_MS);
  opsTimer.unref?.();
}

function flushOps(): void {
  if (opsTimer) {
    clearTimeout(opsTimer);
    opsTimer = null;
  }
  rt?.store?.saveOps(rt.service.allOps());
}

/** Workbarn's own data folder for a fleet dir (`<root>\data\desktop\fleet`
 *  → `<root>\data`): file_push never sends anything from under it. Falls back
 *  to the fleet dir's parent when there is no `data` ancestor. */
export function workbarnDataRoots(fleetDir: string): string[] {
  let dir = path.resolve(fleetDir);
  for (;;) {
    if (path.basename(dir).toLowerCase() === 'data') return [dir];
    const up = path.dirname(dir);
    if (up === dir) return [path.dirname(path.resolve(fleetDir))];
    dir = up;
  }
}

/** A service + server pair where the service sends through the server. */
function buildStack(
  keystore: HostKeyStore,
  registry: DeviceRegistry,
  extra: {
    store?: FleetStore;
    /** The fleet data dir (screenshots, transfers); null for the in-memory stack. */
    fleetDir?: string;
    settings: () => FleetSettings;
    initialOps?: PendingOp[];
    onAgentMessage?: (env: Envelope, nowMs: number) => void;
  }
): { service: FleetService; server: FleetServer } {
  const holder: { server?: FleetServer } = {};
  const store = extra.store;
  const fleetDir = extra.fleetDir ?? null;
  const pushOpts = { forbiddenRoots: fleetDir ? workbarnDataRoots(fleetDir) : [] };
  const service = new FleetService(keystore, registry, {
    ...(store
      ? {
          // Registry changes (enrollments, identity failures, pauses) are written at
          // once so a restart still recognizes every agent (rules.md §12).
          audit: (e) => store.appendAudit(e),
          onRegistryChange: () => store.saveRegistry(registry),
          onOpsChange: scheduleOpsSave,
        }
      : {}),
    send: (deviceId, env) => holder.server?.sendToDevice(deviceId, env) ?? false,
    isConnected: (deviceId) => holder.server?.isConnected(deviceId) ?? false,
    protectedPaths: () => extra.settings().protectedPaths,
    initialOps: extra.initialOps,
    onAgentMessage: extra.onAgentMessage,
    // v0.6 file transfer and result files (messages.md §9.4, §9.7). Without a
    // fleet dir (in-memory stack) pushes are refused and blobs are dropped.
    preparePush: async (params) =>
      fleetDir
        ? prepareFilePush(params, pushOpts)
        : { ok: false, reason: 'push-unavailable', message: 'The fleet has not started.' },
    streamPush: (deviceId, params) =>
      streamFileChunks(
        params,
        {
          deviceId,
          send: (env) => holder.server?.sendToDevice(deviceId, env) ?? false,
          backlog: () => holder.server?.backlog(deviceId) ?? 0,
        },
        pushOpts
      ),
    processResult: (op, output) =>
      processResultOutput({
        fleetDir,
        opId: op.opId,
        deviceId: op.deviceId,
        kind: op.kind,
        params: op.params,
        output,
      }),
  });
  holder.server = new FleetServer(service);
  return { service, server: holder.server };
}

/** The host's own non-internal IPv4 addresses (LAN and, if up, Tailscale). */
function hostIPv4(): string[] {
  const out: string[] = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) {
        out.push(a.address);
      }
    }
  }
  return out;
}

/** True for a Tailscale tailnet address (CGNAT range 100.64.0.0/10). */
export function isTailnetIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

/** Addresses the agent dials, in order: hostname, LAN IPs, then tailnet IPs
 *  last — the tailnet route is the fallback used when the host is off the LAN. */
export function orderHosts(hostname: string, ips: string[], port: number): string[] {
  const lan = ips.filter((ip) => !isTailnetIPv4(ip));
  const tailnet = ips.filter(isTailnetIPv4);
  return [hostname, ...lan, ...tailnet].map((h) => `${h}:${port}`);
}

/**
 * The sub-ship agent and the Tailscale installer are optional components that do not ship with the app. The
 * operator drops them into `<fleet data dir>/components`, or points the matching environment variable at a
 * file kept somewhere else.
 */
const COMPONENT_ENV = {
  'fleet-agent.exe': 'WORKBARN_FLEET_AGENT_EXE',
  'tailscale.msi': 'WORKBARN_FLEET_TAILSCALE_MSI',
} as const;

/** Folder the operator drops optional components into (null until the fleet has a data dir). */
function componentsDir(): string | null {
  return rt?.dataDir ? path.join(rt.dataDir, 'components') : null;
}

function findComponent(file: keyof typeof COMPONENT_ENV): string | null {
  const folder = componentsDir();
  const candidates = [process.env[COMPONENT_ENV[file]], folder ? path.join(folder, file) : ''];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || null;
}

/** The compiled sub-ship agent, when the operator has provided one. */
function findAgentExe(): string | null {
  return findComponent('fleet-agent.exe');
}

/** The Tailscale MSI the operator provided for bundling. */
function findTailscaleMsi(): string | null {
  return findComponent('tailscale.msi');
}

function tailscaleInfo(cur: Runtime): FleetTailscaleInfo {
  return {
    authkeySet: cur.tailscaleAuthkey.length > 0,
    hostIp: hostIPv4().find(isTailnetIPv4) ?? null,
  };
}

let rt: Runtime | null = null;
let lastInstallerZip: string | null = null;

/** Non-listening in-memory stack so the UI works before (or without) start(). */
function ensure(): Runtime {
  if (!rt) {
    const registry = new DeviceRegistry();
    const keystore = HostKeyStore.generate();
    const settings = defaultFleetSettings();
    const { service, server } = buildStack(keystore, registry, { settings: () => rt?.settings ?? settings });
    rt = {
      service,
      server,
      registry,
      keystore,
      store: null,
      dataDir: null,
      fingerprint: null,
      port: 47800,
      sealer: identitySealer,
      tailscaleAuthkey: '',
      settings,
      aiApi: null,
      auto: emptyAutoUpdateState(),
      stockVersion: null,
    };
  }
  return rt;
}

// ---------------------------------------------------------------------------
// Automatic agent updates (rules.md §16.2). Decisions live in autoUpdate.ts;
// this part gathers the inputs and carries the plan out. Runs on every hello /
// heartbeat / agent.update.result and every 5 minutes, for the started
// (persistent) fleet only.

let autoTimer: ReturnType<typeof setInterval> | null = null;
let autoRunning = false;
let autoQueued = false;

/** The signed send path shared by the manual button and the auto-updater:
 *  the stock exe with the same signature/body; lastUpdate marked pending. */
function sendAgentUpdate(
  cur: Runtime,
  deviceId: string,
  exe: string,
  version: string,
  source: 'operator' | 'auto',
  nowMs: number
): void {
  const { registry, server, keystore, store, service } = cur;
  const from = registry.get(deviceId)?.agentVersion ?? '?';
  const body = buildAgentUpdateBody(keystore, fs.readFileSync(exe), version, deviceId);
  if (!server.sendToDevice(deviceId, agentUpdateEnvelope(deviceId, body, nowMs))) {
    throw new Error('fleet: device is offline');
  }
  registry.setLastUpdate(deviceId, { ok: false, pending: true, version, at: nowMs });
  store?.saveRegistry(registry);
  service.audit({
    at: nowMs,
    type: source === 'auto' ? 'agent.update.auto' : 'agent.update.sent',
    deviceId,
    from,
    to: version,
    detail: `${from} -> ${version} sha256=${body.sha256} size=${body.size}`,
    ...(source === 'operator' ? { source: 'operator' as const } : {}),
  });
}

/** Adopt a new auto-update state: persist it and audit its events. */
function commitAuto(cur: Runtime, state: AutoUpdateState, events: AutoUpdateEvent[], nowMs: number): void {
  const changed = state !== cur.auto;
  cur.auto = state;
  if (changed) cur.store?.saveAutoUpdate(state);
  for (const e of events) {
    if (e.type === 'agent.update.halted') {
      cur.service.audit({ at: nowMs, type: e.type, to: e.version, detail: e.reason });
    } else {
      cur.service.audit({
        at: nowMs,
        type: e.type,
        deviceId: e.deviceId,
        from: e.from,
        to: e.to,
        ...(e.type === 'agent.update.failed' ? { detail: e.reason } : {}),
      });
    }
  }
}

function autoInputs(cur: Runtime, nowMs: number): Omit<AutoUpdateInput, 'devices'> & { devices: DeviceView[] } {
  return {
    devices: cur.registry.list().map((d) => ({ ...d, status: cur.service.deviceStatus(d.id, nowMs) })),
    ops: cur.service.allOps(),
    stockVersion: cur.stockVersion,
    enabled: cur.settings.autoUpdateAgents,
    state: cur.auto,
    now: nowMs,
  };
}

/** One auto-update check. Calls made while one runs are coalesced into one more run. */
async function runAutoUpdate(cur: Runtime): Promise<void> {
  if (autoRunning) {
    autoQueued = true;
    return;
  }
  autoRunning = true;
  try {
    do {
      autoQueued = false;
      const exe = findAgentExe();
      const stock = exe ? await readAgentVersion(exe) : null;
      if (rt !== cur || !cur.store) return;
      cur.stockVersion = stock;
      // Everything below is synchronous: no message can interleave.
      const now = Date.now();
      const plan = planAutoUpdate(autoInputs(cur, now));
      let state = plan.state;
      if (plan.send && exe) {
        try {
          sendAgentUpdate(cur, plan.send.deviceId, exe, plan.send.to, 'auto', now);
        } catch {
          // Socket gone or exe unreadable: not counted as a failure; retried later.
          state = { ...state, inFlight: null };
        }
      }
      commitAuto(cur, state, plan.events, now);
    } while (autoQueued);
  } catch (e) {
    console.error('[fleet] auto-update check failed:', e instanceof Error ? e.message : e);
  } finally {
    autoRunning = false;
  }
}

/** Inbound agent message hook: settle an update result, then re-check. */
function onAgentMessageForAutoUpdate(env: Envelope, nowMs: number): void {
  const cur = rt;
  if (!cur?.store) return;
  if (env.type === 'agent.update.result') {
    const body = env.body !== null && typeof env.body === 'object' && !Array.isArray(env.body) ? env.body : {};
    const r = applyUpdateResult(
      cur.auto,
      {
        deviceId: env.deviceId,
        ok: body.ok === true,
        ...(typeof body.error === 'string' ? { error: body.error } : {}),
      },
      nowMs
    );
    commitAuto(cur, r.state, r.events, nowMs);
  }
  if (env.type === 'hello' || env.type === 'heartbeat' || env.type === 'agent.update.result') {
    void runAutoUpdate(cur);
  }
}

export const fleetController = {
  /** Build the persistent, listening stack (TLS server for agents + local AI
   *  API for the MCP tools). Idempotent. */
  async start(opts: { dataDir: string; sealer?: Sealer; port?: number }): Promise<void> {
    if (rt?.store) {
      return; // already started persistently
    }
    const store = new FleetStore(opts.dataDir);
    const sealer = opts.sealer ?? identitySealer;
    const cert = store.loadOrCreateCert();
    const keystore = store.loadOrCreateKeystore(sealer);
    const registry = store.loadRegistry();
    const tailscaleAuthkey = store.loadTailscaleAuthkey(sealer);
    const loaded = store.loadSettings(defaultFleetSettings());
    // setSettings replaces rt.settings; the service always reads the live value.
    const { service, server } = buildStack(keystore, registry, {
      store,
      fleetDir: opts.dataDir,
      settings: () => (rt?.store === store ? rt.settings : loaded),
      initialOps: store.loadOps(),
      onAgentMessage: onAgentMessageForAutoUpdate,
    });
    const port = opts.port ?? 47800;
    await server.listen(port, cert.certPem, cert.keyPem);
    rt = {
      service,
      server,
      registry,
      keystore,
      store,
      dataDir: opts.dataDir,
      fingerprint: cert.fingerprint,
      port,
      sealer,
      tailscaleAuthkey,
      settings: loaded,
      aiApi: null,
      auto: store.loadAutoUpdate(),
      stockVersion: null,
    };
    const started = rt;
    sweepShots(opts.dataDir);
    if (autoTimer) clearInterval(autoTimer);
    autoTimer = setInterval(() => void runAutoUpdate(started), AUTO_UPDATE_TICK_MS);
    autoTimer.unref?.();
    if (!exitHooked) {
      exitHooked = true;
      process.once('exit', () => flushOps());
    }
    try {
      const aiApi = new FleetAiApi({ service, settings: () => (rt?.store === store ? rt.settings : loaded) });
      const aiPort = await aiApi.listen();
      store.writeAiApiInfo({ port: aiPort, token: aiApi.token, pid: process.pid, startedAt: new Date().toISOString() });
      rt.aiApi = aiApi;
    } catch (e) {
      console.error('[fleet] AI API failed to start:', e instanceof Error ? e.message : e);
    }
  },

  snapshot(): FleetSnapshot {
    const cur = ensure();
    const { service } = cur;
    const input = autoInputs(cur, Date.now());
    const devices = input.devices.map((d) => ({ ...d, autoUpdate: deviceAutoUpdateView(d, input) }));
    const autoUpdate: FleetAutoUpdateView = {
      enabled: cur.settings.autoUpdateAgents,
      stockVersion: cur.stockVersion,
      halted: cur.auto.halted,
      inFlightDeviceId: cur.auto.inFlight?.deviceId ?? null,
    };
    return {
      devices,
      pending: service.pendingApprovals(),
      blocked: service.recentBlocked(),
      onlineCount: devices.filter((d) => d.status === 'online').length,
      totalCount: devices.length,
      tailscale: tailscaleInfo(cur),
      aiAccess: cur.settings.aiAccess,
      protectedCount: cur.settings.protectedPaths.length,
      autoUpdate,
    };
  },

  /** An op requested from the UI (source 'operator'). The AI goes through the
   *  local AI API instead. file_push needs `requestOpAsync` (it reads the
   *  host file first); here it is blocked as not prepared. */
  requestOp(args: RequestOpArgs): RequestOpResult {
    const op = ensure().service.requestOp({
      deviceId: args.deviceId,
      kind: args.kind,
      params: args.params,
      reason: args.reason,
      nowMs: Date.now(),
      source: 'operator',
    });
    return { opId: op.opId, status: op.status, ...(op.blockedReason ? { blockedReason: op.blockedReason } : {}) };
  },

  /** Like `requestOp`, and prepares a file_push (sha256, size, transferId). */
  async requestOpAsync(args: RequestOpArgs): Promise<RequestOpResult> {
    const op = await ensure().service.requestOpAsync({
      deviceId: args.deviceId,
      kind: args.kind,
      params: args.params,
      reason: args.reason,
      nowMs: Date.now(),
      source: 'operator',
    });
    return { opId: op.opId, status: op.status, ...(op.blockedReason ? { blockedReason: op.blockedReason } : {}) };
  },

  /** Approve → mint the signed envelope → send it to the device. Tier-2 ops
   *  need the device name the operator typed in the second step. An offline
   *  device fails the op with `device-offline`. */
  approve(opId: string, confirm: { deviceName?: string } = {}): { ok: true; sent: boolean } {
    const { service } = ensure();
    const op = service.approve(opId, Date.now(), confirm);
    // A maint_window is done on approval (host-only, never sent).
    if (op.status !== 'ready') return { ok: true, sent: false };
    const sent = service.dispatch(opId, Date.now());
    return { ok: true, sent };
  },

  /** Operator ends a device's maintenance window (messages.md §9.6). */
  endMaintWindow(deviceId: string): { ok: boolean } {
    return { ok: ensure().service.endMaintWindow(deviceId, Date.now()) };
  },

  /** The saved screenshot of one op as a data URL (drawer thumbnail), or null.
   *  Only files inside `<fleet dir>\shots` are read. */
  opImage(opId: string): { dataUrl: string | null } {
    const cur = ensure();
    if (!cur.dataDir) return { dataUrl: null };
    const file = path.join(cur.dataDir, SHOTS_DIR, `${path.basename(opId)}.jpg`);
    const op = cur.service.getOp(opId);
    if (!op || !/^op_[a-z0-9_]+$/i.test(opId) || !fs.existsSync(file)) return { dataUrl: null };
    return { dataUrl: `data:image/jpeg;base64,${fs.readFileSync(file).toString('base64')}` };
  },

  /** One device's ops, newest first, with results. */
  deviceOps(deviceId: string): PendingOp[] {
    return ensure().service.opsForDevice(deviceId);
  },

  getSettings(): FleetSettingsView {
    const cur = ensure();
    return {
      settings: { ...cur.settings, protectedPaths: [...cur.settings.protectedPaths] },
      defaults: [...DEFAULT_PROTECTED],
    };
  },

  /** Operator-only (UI; the AI API has no settings endpoint). Changes apply to
   *  the next requested op; turning auto-update on re-checks at once. */
  setSettings(patch: { protectedPaths?: unknown; aiAccess?: unknown; autoUpdateAgents?: unknown }): FleetSettingsView {
    const cur = ensure();
    const next: FleetSettings = {
      protectedPaths:
        patch.protectedPaths === undefined ? cur.settings.protectedPaths : sanitizePatterns(patch.protectedPaths),
      aiAccess: typeof patch.aiAccess === 'boolean' ? patch.aiAccess : cur.settings.aiAccess,
      autoUpdateAgents:
        typeof patch.autoUpdateAgents === 'boolean' ? patch.autoUpdateAgents : cur.settings.autoUpdateAgents,
    };
    const turnedOn = next.autoUpdateAgents && !cur.settings.autoUpdateAgents;
    cur.settings = next;
    cur.store?.saveSettings(next);
    cur.service.audit({
      type: 'settings.changed',
      detail: `protectedPaths=${next.protectedPaths.length} aiAccess=${next.aiAccess} autoUpdateAgents=${next.autoUpdateAgents}`,
    });
    if (turnedOn && cur.store) void runAutoUpdate(cur);
    return fleetController.getSettings();
  },

  /** Operator-only (UI button "继续自动升级"): clear a halted rollout. */
  resumeAutoUpdate(): { ok: true } {
    const cur = ensure();
    const halted = cur.auto.halted;
    if (halted) {
      commitAuto(cur, resumeAutoUpdate(cur.auto), [], Date.now());
      cur.service.audit({ type: 'agent.update.resumed', to: halted.version, source: 'operator' });
      if (cur.store) void runAutoUpdate(cur);
    }
    return { ok: true };
  },

  /** Restore the default protection list (the AI switch is left as it is). */
  resetSettings(): FleetSettingsView {
    return fleetController.setSettings({ protectedPaths: [...DEFAULT_PROTECTED] });
  },

  /** Version of the stock agent exe the host can push (messages.md §8.6). */
  async agentUpdateInfo(): Promise<AgentUpdateInfo> {
    const exe = findAgentExe();
    if (!exe) return { available: null, reason: 'agent-missing' };
    const version = await readAgentVersion(exe);
    return version ? { available: version } : { available: null, reason: 'version-unknown' };
  },

  /** Operator-only: push the stock agent to one device. Requires the device
   *  name typed in the two-step confirmation (checked here too), an online
   *  device and a strictly newer version. */
  async updateAgent(deviceId: string, confirmDeviceName: string): Promise<{ ok: true; version: string }> {
    const cur = ensure();
    const device = cur.registry.get(deviceId);
    if (!device) throw new Error('fleet: unknown device');
    if (!deviceNameMatches(confirmDeviceName ?? '', device.name)) {
      throw new Error('fleet: device name confirmation does not match');
    }
    const exe = findAgentExe();
    if (!exe) throw new Error('fleet: agent exe not found');
    const version = await readAgentVersion(exe);
    if (!version) throw new Error('fleet: cannot read the agent version (needs fleet-agent 0.2.0 or later)');
    if (compareVersions(version, device.agentVersion ?? '0.0.0') <= 0) {
      throw new Error(`fleet: ${version} is not newer than ${device.agentVersion ?? 'the installed agent'}`);
    }
    sendAgentUpdate(cur, deviceId, exe, version, 'operator', Date.now());
    return { ok: true, version };
  },

  /** Pause/resume change requests for one device (rules.md §11). */
  setPaused(id: string, paused: boolean): { ok: boolean } {
    const { registry, store, service } = ensure();
    const ok = registry.setPaused(id, paused, 'operator');
    if (ok) {
      store?.saveRegistry(registry);
      service.audit({ type: paused ? 'device.paused' : 'device.resumed', deviceId: id, detail: 'operator' });
    }
    return { ok };
  },

  reject(opId: string): { ok: true } {
    ensure().service.reject(opId);
    return { ok: true };
  },

  disconnectAll(): { ok: true } {
    ensure().server.disconnectAll();
    return { ok: true };
  },

  /** Folder holding the dated installer zips, or null if not started. */
  installerDir(): string | null {
    return rt?.dataDir ? path.join(rt.dataDir, 'installers') : null;
  },

  /** The zip made by the latest "Generate installer", if it still exists. */
  lastInstallerZip(): string | null {
    return lastInstallerZip && fs.existsSync(lastInstallerZip) ? lastInstallerZip : null;
  },

  renameDevice(id: string, name: string): { ok: boolean } {
    const { registry, store } = ensure();
    const ok = registry.rename(id, name);
    if (ok) store?.saveRegistry(registry);
    return { ok };
  },

  setDeviceEmail(id: string, email: string): { ok: boolean } {
    const { registry, store } = ensure();
    const ok = registry.setEmail(id, email);
    if (ok) store?.saveRegistry(registry);
    return { ok };
  },

  removeDevice(id: string): { ok: boolean } {
    const { registry, store } = ensure();
    const ok = registry.remove(id);
    if (ok) store?.saveRegistry(registry);
    return { ok };
  },

  /** Assemble a copyable sub-ship bundle (agent config + exe if found) and
   *  return where it is plus the values it embeds. Needs a started fleet (for
   *  the real pinned certificate fingerprint). */
  generateInstaller(args: GenerateInstallerArgs = {}): {
    ready: boolean;
    reason?: string;
    bundleDir?: string;
    zipPath?: string;
    hosts?: string[];
    pinned_fingerprint?: string;
    enrollment_code?: string;
    agentBundled?: boolean;
    tailscaleIncluded?: boolean;
    tailscaleMsiBundled?: boolean;
    tailscaleHostIp?: string | null;
    /** Where a missing fleet-agent.exe / tailscale.msi has to be placed. */
    componentsDir?: string;
  } {
    const cur = rt;
    if (!cur || !cur.store || !cur.fingerprint || !cur.dataDir) {
      return { ready: false, reason: 'fleet-not-started' };
    }

    // A newly entered key replaces the saved one (sealed at rest).
    const newKey = args.tailscaleAuthkey?.trim();
    if (newKey) {
      cur.store.saveTailscaleAuthkey(newKey, cur.sealer);
      cur.tailscaleAuthkey = newKey;
    }
    const tailscaleIncluded = args.useTailscale !== false && cur.tailscaleAuthkey.length > 0;

    const code = cur.registry.issueEnrollmentCode(Date.now());
    cur.store.saveRegistry(cur.registry);

    const ips = hostIPv4();
    const hosts = orderHosts(os.hostname(), ips, cur.port);
    const config = {
      hosts,
      pinned_fingerprint: cur.fingerprint,
      host_pubkey: cur.keystore.publicKeyHex(),
      enrollment_code: code,
      device_id: '',
      tailscale_authkey: tailscaleIncluded ? cur.tailscaleAuthkey : '',
      data_dir: 'C:\\ProgramData\\Workbarn Fleet Agent',
      install_dir: 'C:\\Program Files\\Workbarn Fleet Agent',
      heartbeat_secs: 30,
    };

    const bundleDir = path.join(cur.dataDir, 'installer');
    fs.mkdirSync(bundleDir, { recursive: true });
    // Create the drop-in folder too, so a "component missing" hint points at a place that exists.
    const components = path.join(cur.dataDir, 'components');
    fs.mkdirSync(components, { recursive: true });

    // Ship the Tailscale MSI beside the agent only for a Tailscale installer;
    // a LAN-only installer must not carry a stale MSI from an earlier run.
    const msiTarget = path.join(bundleDir, 'tailscale.msi');
    let tailscaleMsiBundled = false;
    if (tailscaleIncluded) {
      const msi = findTailscaleMsi();
      if (msi) {
        try {
          fs.copyFileSync(msi, msiTarget);
          tailscaleMsiBundled = true;
        } catch {
          tailscaleMsiBundled = false;
        }
      }
    } else {
      fs.rmSync(msiTarget, { force: true });
    }

    // Employee-facing: English only (the agent itself is English only too).
    const readme = [
      'IT Repair Helper (Fleet Agent)',
      '',
      tailscaleMsiBundled
        ? 'First extract the zip (right-click > "Extract All"), then double-click the extracted fleet-agent.exe. tailscale.msi must stay in the same folder; do not run it from inside the zip.'
        : 'First extract the zip (right-click > "Extract All"), then double-click the extracted fleet-agent.exe.',
      'Windows asks once for administrator approval: the helper installs as a system service (starts with Windows) and shows an icon in the system tray.',
      'The settings are built into the exe; it connects back to IT automatically and registers with its enrollment code.',
    ].join('\r\n');
    fs.writeFileSync(path.join(bundleDir, 'README.txt'), readme);

    // Produce a single self-configured exe: stock agent + marker + config JSON,
    // appended after the PE image (does not affect execution). The agent reads
    // the config back out of its own file, so one file is all that travels.
    let agentBundled = false;
    let agentImage: Buffer | null = null;
    const exe = findAgentExe();
    if (exe) {
      try {
        const stock = fs.readFileSync(exe);
        const marker = Buffer.from('__FLEET_CFG_v1__', 'ascii');
        const payload = Buffer.from(JSON.stringify(config), 'utf8');
        agentImage = Buffer.concat([stock, marker, payload]);
        fs.writeFileSync(path.join(bundleDir, 'fleet-agent.exe'), agentImage);
        agentBundled = true;
      } catch {
        agentBundled = false;
      }
    }

    // One ready-to-send zip per click, named by date (+ " (2)" etc. on the same
    // day), so the operator never zips the folder or deletes an old package.
    let zipPath: string | undefined;
    if (agentBundled && agentImage) {
      try {
        const entries: ZipEntry[] = [
          { name: 'fleet-agent.exe', data: agentImage },
          { name: 'README.txt', data: Buffer.from(readme, 'utf8') },
        ];
        if (tailscaleMsiBundled) entries.push({ name: 'tailscale.msi', data: fs.readFileSync(msiTarget), store: true });
        zipPath = writeInstallerZip(path.join(cur.dataDir, 'installers'), entries);
        lastInstallerZip = zipPath;
      } catch {
        zipPath = undefined;
      }
    }

    return {
      ready: true,
      bundleDir,
      zipPath,
      hosts,
      pinned_fingerprint: cur.fingerprint,
      enrollment_code: code,
      agentBundled,
      tailscaleIncluded,
      tailscaleMsiBundled,
      tailscaleHostIp: ips.find(isTailnetIPv4) ?? null,
      componentsDir: components,
    };
  },
};

/** Test-only: close any listener and reset the singleton between tests. */
export async function __resetFleetControllerForTests(): Promise<void> {
  if (autoTimer) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
  if (rt?.store) flushOps();
  await rt?.aiApi?.close();
  await rt?.server.close();
  rt = null;
  lastInstallerZip = null;
}

/** Write pending op history now (used at shutdown and in tests). */
export function flushFleetOps(): void {
  flushOps();
}
