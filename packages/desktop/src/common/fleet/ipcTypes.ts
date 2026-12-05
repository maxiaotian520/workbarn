/**
 * The contract between the renderer (fleet UI) and the main process. Pure types
 * plus channel-name constants; lives in common/ so both sides import it without
 * crossing the process boundary. Fleet traffic rides its own named channels,
 * leaving the main ipcBridge adapter untouched.
 */

import type { Device, DeviceStatus, JsonValue, Kind, OpStatus, PendingOp } from './types';

/** Renderer → main calls. */
export const FleetChannel = {
  listDevices: 'fleet:listDevices',
  getDevice: 'fleet:getDevice',
  requestOp: 'fleet:requestOp',
  approve: 'fleet:approve',
  reject: 'fleet:reject',
  pendingApprovals: 'fleet:pendingApprovals',
  generateInstaller: 'fleet:generateInstaller',
  disconnectAll: 'fleet:disconnectAll',
} as const;

/** Main → renderer push events. */
export const FleetEvent = {
  deviceChanged: 'fleet:deviceChanged',
  opChanged: 'fleet:opChanged',
  approvalNeeded: 'fleet:approvalNeeded',
} as const;

export type DeviceView = Device & {
  status: DeviceStatus;
  /** Automatic agent update state for this device (rules.md §16.2). */
  autoUpdate?: DeviceAutoUpdateView;
};

/** Why automatic agent updates stopped for one target version: two different
 *  devices failed it (rules.md §16.2). Cleared only by the operator. */
export type AutoUpdateHalt = {
  version: string;
  reason: string;
  at: number;
  /** The devices that failed, with each failure reason. */
  devices: { deviceId: string; reason: string }[];
};

/** A failed automatic update of one device. `reason` is the agent's error or
 *  'timeout' (no reconnect on the target version within 10 minutes). */
export type AutoUpdateFailure = { version: string; reason: string; at: number };

/** Per-device automatic update state shown on the card and in the drawer.
 *  needs-reinstall: agent older than 0.2.0 (or unknown) — never auto-updated;
 *  scheduled: will be updated to `target`; updating: update in flight;
 *  gave-up: 2 failed attempts for `target`; halted: the version is halted;
 *  disabled: the switch is off; up-to-date / unknown-target: nothing to do. */
export type DeviceAutoUpdateView = {
  state:
    | 'needs-reinstall'
    | 'up-to-date'
    | 'unknown-target'
    | 'disabled'
    | 'halted'
    | 'gave-up'
    | 'scheduled'
    | 'updating';
  target?: string;
  lastFailure?: AutoUpdateFailure;
};

/** Fleet-wide automatic update summary for the page banner. */
export type FleetAutoUpdateView = {
  enabled: boolean;
  /** Version of the stock agent exe (null when missing/unknown). */
  stockVersion: string | null;
  halted: AutoUpdateHalt | null;
  inFlightDeviceId: string | null;
};

export type RequestOpArgs = {
  deviceId: string;
  kind: Kind;
  params: JsonValue;
  reason: string;
};

export type RequestOpResult = {
  opId: string;
  status: OpStatus;
  /** Why a blocked request was refused (e.g. 'agent-too-old', 'push-source-forbidden'). */
  blockedReason?: string;
};

/** `confirmDeviceName` is required for tier-2 ops (the second step). */
export type ApproveArgs = { opId: string; confirmDeviceName?: string };

/** Tailscale status shown on the fleet page. `hostIp` is this host's tailnet
 *  address (100.64.0.0/10), null when Tailscale is not up here. */
export type FleetTailscaleInfo = {
  authkeySet: boolean;
  hostIp: string | null;
};

export type FleetSnapshot = {
  devices: DeviceView[];
  pending: PendingOp[];
  onlineCount: number;
  totalCount: number;
  tailscale?: FleetTailscaleInfo;
  /** Recently blocked requests (tier 3, paused device, rate limit), newest first. */
  blocked?: PendingOp[];
  /** Protection settings summary for the page header. */
  aiAccess?: boolean;
  protectedCount?: number;
  /** Automatic agent updates (rules.md §16.2). */
  autoUpdate?: FleetAutoUpdateView;
};

/** Operator-only protection settings (rules.md §15.3, §15.5, §16.2), stored in
 *  `<fleet dir>/settings.json`. Only the UI can change them. */
export type FleetSettings = {
  /** Protection patterns, one per entry (see protect-examples.json). */
  protectedPaths: string[];
  /** Whether the AI may use the fleet tools (local AI API). */
  aiAccess: boolean;
  /** Push newer agents automatically, one device at a time (rules.md §16.2).
   *  Default true; files without the key load as true. */
  autoUpdateAgents: boolean;
};

export type FleetSettingsView = {
  settings: FleetSettings;
  /** The defaults (tiers.json `defaultProtected`), for "restore defaults". */
  defaults: string[];
};

/** The stock agent the host can push to devices (messages.md §8.6). */
export type AgentUpdateInfo = {
  /** Version of the stock agent exe, or null if missing/unreadable. */
  available: string | null;
  /** Why `available` is null: 'agent-missing' or 'version-unknown'. */
  reason?: string;
};

/** Options for generating an installer. `tailscaleAuthkey`: a new key to save
 *  (omitted = keep the saved one). `useTailscale: false` builds a LAN-only
 *  installer without touching the saved key. */
export type GenerateInstallerArgs = {
  tailscaleAuthkey?: string;
  useTailscale?: boolean;
};
