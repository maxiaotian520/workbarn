/**
 * Shared fleet types used by BOTH the main process (fleet service) and the
 * renderer (fleet UI). Types only — no Node or DOM runtime — so importing this
 * from either side never crosses the process boundary. Node-bearing logic
 * (hashing, signing, sockets) stays in process/services/workbarn/fleet.
 */

/** Primitive actions the agent understands (snake_case matches the Rust enum). */
export type Kind =
  | 'info'
  | 'cmd_readonly'
  | 'fs_list'
  | 'fs_read'
  | 'fs_search'
  | 'fs_create'
  | 'fs_write'
  | 'fs_delete'
  | 'fs_move'
  | 'cmd_run'
  | 'read_sensitive'
  | 'browser_open'
  | 'browser_close'
  | 'undo'
  | 'disk_scan'
  | 'disk_cleanup'
  // v0.6 (messages.md §9)
  | 'desk_start'
  | 'desk_stop'
  | 'desk_screen'
  | 'desk_input'
  | 'user_run'
  | 'job_start'
  | 'job_status'
  | 'job_cancel'
  | 'file_pull'
  | 'file_push'
  | 'browser_do'
  /** Host-only: opens a maintenance window, never sent to an agent (§9.6). */
  | 'maint_window';

/** Capabilities an agent reports in hello / heartbeat (messages.md §9). */
export type AgentCapability = 'desk' | 'user_run' | 'jobs' | 'files' | 'browser_do';

/** A maintenance window (messages.md §9.6): inside it new tier-1 requests for
 *  the device are approved automatically. */
export type MaintWindow = { startedMs: number; untilMs: number };

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

export type Approval = {
  op_id: string;
  device_id: string;
  op_hash: string;
  issued_at: string;
  expires_at: string;
  nonce: string;
  /** Tier the operator confirmed (1 one click, 2 two-step); part of the signature. */
  tier: number;
  sig: string;
};

/** 0 auto, 1 one confirmation, 2 two-step confirmation, 3 forbidden (rules.md §9). */
export type Tier = 0 | 1 | 2 | 3;

/** The outer message wrapper (messages.md §2), matching the Rust `Envelope`. */
export type Envelope = {
  v: number;
  id: string;
  type: string;
  ts: string;
  deviceId: string;
  body: JsonValue;
};

export type DeviceInfo = {
  hostname?: string;
  os?: string;
  ip?: string;
  /** Logged-in Windows account name, auto-reported by the agent. */
  account?: string;
  /** System Protection on C: — whether a tier-2 op can get a restore point. */
  restorePoint?: 'enabled' | 'disabled' | 'unknown';
  /** Tailscale state reported by the agent (messages.md §8.4): `running`,
   *  `needs-login`, `stopped`, `not-installed`, `no-key` or `error: <reason>`. */
  tailscale?: string;
  /** Remote desktop session live until (unix seconds); absent/0 = none (§9.1). */
  deskUntil?: number;
  /** Clean browser open until (unix seconds); absent/0 = closed. */
  browserUntil?: number;
};

/** Outcome of the last agent self-update sent to a device (messages.md §8.6).
 *  `pending` while the host waits for `agent.update.result`. */
export type AgentUpdateState = {
  ok: boolean;
  pending?: boolean;
  version?: string;
  error?: string;
  at: number;
};

export type DeviceStatus = 'online' | 'offline';

export type Device = {
  id: string;
  name: string;
  enrolledAt: number;
  lastSeenMs: number;
  info: DeviceInfo;
  agentVersion?: string;
  metrics?: Record<string, number>;
  /** Operator-filled account email (auto-report is unreliable on workgroups). */
  email?: string;
  /** SHA-256 of the per-device secret issued at enrollment (rules.md §12). */
  secretHash?: string;
  /** Last time a connection claiming this device failed the secret check. */
  authFailedAt?: number;
  /** Change requests for this device are refused while paused (rules.md §11). */
  paused?: boolean;
  pausedReason?: 'operator' | 'rate-limit';
  /** Last agent self-update sent by the operator, and its result. */
  lastUpdate?: AgentUpdateState;
  /** What the agent last reported it supports (hello / heartbeat `capabilities`). */
  capabilities?: string[];
  /** Maintenance window opened by the operator (§9.6); live while now < untilMs. */
  maintWindow?: MaintWindow;
};

export type OpStatus = 'awaiting_approval' | 'ready' | 'sent' | 'done' | 'failed' | 'rejected' | 'blocked';

/** Who asked for an op: the AI through the local fleet API, or the operator in the UI. */
export type OpSource = 'ai' | 'operator';

export type PendingOp = {
  opId: string;
  deviceId: string;
  kind: Kind;
  params: JsonValue;
  reason: string;
  status: OpStatus;
  createdMs: number;
  /** Tier the host computed (rules.md §9) and the rule that decided it. */
  tier: Tier;
  rule: string;
  /** Why a `blocked` op was refused: a tier-3 rule id, 'device-paused' or 'rate-limit'. */
  blockedReason?: string;
  /** Who requested it (absent on ops recorded before v0.4: treat as operator). */
  source?: OpSource;
  /** When the envelope went out, and when the result came back. */
  sentMs?: number;
  doneMs?: number;
  /** Approved automatically inside a maintenance window (§9.6). */
  windowed?: boolean;
  result?: { ok: boolean; output?: string; error?: string; undoId?: string; tier?: number; restorePoint?: string };
};
