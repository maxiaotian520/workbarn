/**
 * Fleet orchestration: the host-side state machine behind "AI asks → tier
 * decides → risky waits for your click(s) → signed and sent → result tracked".
 * Tiers follow Engineering/protocol/rules.md §9–11 and §15:
 *   0 sent at once · 1 one confirmation · 2 two-step confirmation with the
 *   device name typed · 3 blocked outright.
 * Paused devices and bursts of change requests are blocked too.
 *
 * This is pure logic (no sockets): it decides when an op needs the operator's
 * approval, mints the signed envelope only after a real approval, and records
 * results. The transport layer feeds it inbound agent messages and supplies a
 * `send` function for the envelopes it produces.
 */

import type { HostKeyStore } from './keystore';
import { mintApproval } from './approvals';
import type { DeviceRegistry } from './registry';
import { classify, PROTECTED_KINDS, requiredCapability, type Classified } from './tiers';
import rules from './tierRules.json';
import type {
  AgentUpdateState,
  DeviceInfo,
  DeviceStatus,
  Envelope,
  JsonValue,
  Kind,
  MaintWindow,
  OpSource,
  OpStatus,
  PendingOp,
} from '@/common/fleet/types';

export type { OpStatus, PendingOp } from '@/common/fleet/types';

/** More than this many change requests (tier ≥ 1) for one device within the
 *  window pauses that device (rules.md §11). */
export const RATE_LIMIT = 5;
export const RATE_WINDOW_MS = 60_000;
/** Inside a maintenance window, windowed tier-1 ops do not count towards
 *  RATE_LIMIT, but more than this many tier ≥ 1 requests per minute still
 *  pause the device (messages.md §9.6). */
export const WINDOW_RATE_LIMIT = 60;
/** maint_window minutes: 5..60, default 30 (tiers.json `v06.windowMaxMinutes`). */
export const WINDOW_MIN_MINUTES = 5;
export const WINDOW_MAX_MINUTES: number = rules.v06.windowMaxMinutes;
export const WINDOW_DEFAULT_MINUTES = 30;
/** Tier-0 kinds that still act on the device (input, browser control, new
 *  files) and are therefore refused while the device is paused. */
const PAUSE_BLOCKS_TIER0: ReadonlySet<Kind> = new Set<Kind>(['desk_input', 'browser_do', 'file_push']);

/** Outcome of the host-side file_push preparation (files/filePush.ts). */
export type PushPrepareResult =
  | { ok: true; params: Record<string, JsonValue> }
  | { ok: false; reason: string; message: string };
/** Op history kept in memory (and persisted by the controller). */
export const MAX_OPS = 300;

export type OpResultBody = {
  op_id: string;
  ok: boolean;
  output?: string;
  error?: string;
  undo?: { undo_id: string; level: string } | null;
  tier?: number;
  restorePoint?: string;
};

/** One line of the audit log (rules.md §11). */
export type AuditEvent = {
  at: number;
  type: string;
  deviceId?: string;
  opId?: string;
  kind?: Kind;
  tier?: number;
  rule?: string;
  detail?: string;
  /** Who asked for the op ('ai' or 'operator'). */
  source?: OpSource;
  /** Agent versions of an update (agent.update.auto / agent.update.failed). */
  from?: string;
  to?: string;
};

export type FleetServiceOptions = {
  /** Receives every audit event; the controller appends them to disk. */
  audit?: (e: AuditEvent) => void;
  /** Called when the registry changed and should be persisted. */
  onRegistryChange?: () => void;
  /** Writes an envelope to a connected device; false when it is offline.
   *  Without it, `ready` ops stay `ready` (tests drive buildEnvelope directly). */
  send?: (deviceId: string, env: Envelope) => boolean;
  /** Whether the device has a live connection; when given, a device without
   *  one shows offline even if its last message was recent. */
  isConnected?: (deviceId: string) => boolean;
  /** The operator's current protection list (rules.md §15.3). */
  protectedPaths?: () => readonly string[];
  /** Called whenever op history changed and should be persisted. */
  onOpsChange?: () => void;
  /** Op history restored from disk. */
  initialOps?: PendingOp[];
  /** Called after each inbound agent message was processed (the automatic
   *  agent updater watches hello / heartbeat / agent.update.result). */
  onAgentMessage?: (env: Envelope, nowMs: number) => void;
  /** file_push: read the host `source`, fill sha256/size/transferId (§9.7). */
  preparePush?: (params: JsonValue) => Promise<PushPrepareResult>;
  /** file_push: stream the approved file as file.chunk envelopes (§9.4). */
  streamPush?: (
    deviceId: string,
    params: JsonValue
  ) => Promise<{ ok: true } | { ok: false; reason: string; message: string }>;
  /** Post-process a result output before it is stored (screenshots, pulled
   *  files: §9.7). Returns the output to keep. */
  processResult?: (op: PendingOp, output: string | undefined) => string | undefined;
  /** Clock for work that finishes asynchronously (file transfers). */
  now?: () => number;
};

/** Internal extras of `requestOp` set by `requestOpAsync` (file_push). */
type PushCheck = { pushPrepared?: boolean; pushError?: { reason: string; message: string } };

let opCounter = 0;
function newOpId(): string {
  opCounter += 1;
  return `op_${Date.now().toString(36)}_${opCounter}`;
}

const isObject = (v: JsonValue | undefined): v is { [k: string]: JsonValue } =>
  v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v);

/** Put the CURRENT protection list into the params of the kinds that carry it,
 *  overwriting anything the caller supplied. Done before classification and
 *  before anything is hashed or signed, so the agent re-checks the same list. */
export function injectProtectedPaths(kind: Kind, params: JsonValue, protectedPaths: readonly string[]): JsonValue {
  if (!PROTECTED_KINDS.has(kind)) return params;
  const base = isObject(params) ? params : {};
  return { ...base, protectedPaths: [...protectedPaths] };
}

/** Statuses that are finished (no further transition expected). */
const FINAL: ReadonlySet<OpStatus> = new Set(['done', 'failed', 'rejected', 'blocked']);

export class FleetService {
  private ops = new Map<string, PendingOp>();
  /** file_push transfers in flight, by op id. */
  private transfers = new Map<string, Promise<void>>();

  constructor(
    private readonly keystore: HostKeyStore,
    readonly registry: DeviceRegistry,
    private readonly opts: FleetServiceOptions = {}
  ) {
    for (const op of opts.initialOps ?? []) {
      if (op && typeof op.opId === 'string') this.ops.set(op.opId, op);
    }
  }

  audit(e: Omit<AuditEvent, 'at'> & { at?: number }): void {
    this.opts.audit?.({ at: e.at ?? Date.now(), ...e });
  }

  registryChanged(): void {
    this.opts.onRegistryChange?.();
  }

  private opsChanged(): void {
    this.opts.onOpsChange?.();
  }

  /** Current protection list (empty when none is configured). */
  protectedPaths(): readonly string[] {
    return this.opts.protectedPaths?.() ?? [];
  }

  /** What `requestOp` would decide for these params (after injection), without
   *  recording anything. Used by the AI API for its tier-0 rate limit. */
  preview(kind: Kind, params: JsonValue): Classified & { params: JsonValue } {
    const prot = this.protectedPaths();
    const p = injectProtectedPaths(kind, params, prot);
    return { ...classify(kind, p, { protectedPaths: prot }), params: p };
  }

  /** A request for an operation (from the AI or the operator). Tier 0 is sent
   *  at once; tiers 1–2 wait for the operator; tier 3, paused devices and
   *  request bursts are blocked. */
  requestOp(
    input: {
      deviceId: string;
      kind: Kind;
      params: JsonValue;
      reason: string;
      nowMs: number;
      source?: OpSource;
    } & PushCheck
  ): PendingOp {
    const { params, ...c } = this.preview(input.kind, input.params);
    const op: PendingOp = {
      opId: newOpId(),
      deviceId: input.deviceId,
      kind: input.kind,
      params,
      reason: input.reason,
      status: c.tier === 0 ? 'ready' : 'awaiting_approval',
      createdMs: input.nowMs,
      tier: c.tier,
      rule: c.rule,
      source: input.source ?? 'operator',
    };
    const device = this.registry.get(input.deviceId);
    const capability = requiredCapability(input.kind);
    const window = this.liveWindow(input.deviceId, input.nowMs);
    // Inside a maintenance window a tier-1 request is approved automatically
    // (never a new window: that would let a window extend itself).
    const windowed = !!window && c.tier === 1 && input.kind !== 'maint_window';
    if (c.tier >= 3) {
      this.block(op, c.rule);
    } else if (capability && !(device?.capabilities ?? []).includes(capability)) {
      this.block(op, 'agent-too-old');
    } else if (input.kind === 'file_push' && (input.pushError || !input.pushPrepared)) {
      this.block(op, input.pushError?.reason ?? 'push-not-prepared');
      op.result = { ok: false, error: input.pushError?.message ?? 'file_push params were not prepared by the host.' };
    } else if ((c.tier >= 1 || PAUSE_BLOCKS_TIER0.has(input.kind)) && device?.paused) {
      this.block(op, 'device-paused');
    } else if (c.tier >= 1 && this.burst(input.deviceId, input.nowMs, windowed, !!window)) {
      this.registry.setPaused(input.deviceId, true, 'rate-limit');
      this.registryChanged();
      this.audit({ at: input.nowMs, type: 'device.paused', deviceId: input.deviceId, detail: 'rate-limit' });
      this.block(op, 'rate-limit');
    }
    const autoApprove = windowed && op.status === 'awaiting_approval';
    if (autoApprove) {
      op.status = 'ready';
      op.windowed = true;
    }
    this.ops.set(op.opId, op);
    this.audit({
      at: input.nowMs,
      type: op.status === 'blocked' ? 'op.blocked' : 'op.requested',
      deviceId: op.deviceId,
      opId: op.opId,
      kind: op.kind,
      tier: op.tier,
      rule: op.blockedReason ?? op.rule,
      source: op.source,
      detail: op.reason,
    });
    if (autoApprove) {
      this.audit({
        at: input.nowMs,
        type: 'op.approved',
        deviceId: op.deviceId,
        opId: op.opId,
        kind: op.kind,
        tier: op.tier,
        source: op.source,
        detail: 'window',
      });
    }
    if (op.status === 'ready' && this.opts.send) {
      this.dispatch(op.opId, input.nowMs);
    }
    this.trim();
    this.opsChanged();
    return op;
  }

  private block(op: PendingOp, reason: string): void {
    op.status = 'blocked';
    op.blockedReason = reason;
  }

  /** Would one more change request for this device be a burst (rules.md §11,
   *  messages.md §9.6)? Windowed tier-1 ops do not count towards RATE_LIMIT;
   *  inside a window more than WINDOW_RATE_LIMIT per minute still is one. */
  private burst(deviceId: string, nowMs: number, windowed: boolean, inWindow: boolean): boolean {
    let normal = 0;
    let all = 0;
    for (const o of this.ops.values()) {
      if (o.deviceId === deviceId && o.tier >= 1 && o.status !== 'blocked' && nowMs - o.createdMs < RATE_WINDOW_MS) {
        all += 1;
        if (!o.windowed) normal += 1;
      }
    }
    if (inWindow && all >= WINDOW_RATE_LIMIT) return true;
    return !windowed && normal >= RATE_LIMIT;
  }

  /** file_push needs the host to read its `source` first (async); every
   *  other kind is the same as `requestOp`. */
  async requestOpAsync(input: {
    deviceId: string;
    kind: Kind;
    params: JsonValue;
    reason: string;
    nowMs: number;
    source?: OpSource;
  }): Promise<PendingOp> {
    if (input.kind !== 'file_push') return this.requestOp(input);
    const prep: PushPrepareResult = this.opts.preparePush
      ? await this.opts.preparePush(input.params).catch((e: unknown) => ({
          ok: false as const,
          reason: 'push-source-missing',
          message: e instanceof Error ? e.message : String(e),
        }))
      : {
          ok: false,
          reason: 'push-unavailable',
          message: 'File transfer is not available until the fleet has started.',
        };
    if ('reason' in prep)
      return this.requestOp({ ...input, pushError: { reason: prep.reason, message: prep.message } });
    return this.requestOp({ ...input, params: prep.params, pushPrepared: true });
  }

  /** The device's maintenance window if it is live now; an expired one is
   *  cleared (and audited) on the way. */
  liveWindow(deviceId: string, nowMs: number): MaintWindow | undefined {
    const d = this.registry.get(deviceId);
    const w = d?.maintWindow;
    if (!w) return undefined;
    if (nowMs < w.untilMs) return w;
    this.registry.setMaintWindow(deviceId, undefined);
    this.registryChanged();
    this.audit({ at: nowMs, type: 'maint.window.expired', deviceId, detail: new Date(w.untilMs).toISOString() });
    return undefined;
  }

  /** Operator ends a device's maintenance window. False when none was live. */
  endMaintWindow(deviceId: string, nowMs: number): boolean {
    if (!this.liveWindow(deviceId, nowMs)) return false;
    this.registry.setMaintWindow(deviceId, undefined);
    this.registryChanged();
    this.audit({ at: nowMs, type: 'maint.window.ended', deviceId, source: 'operator' });
    return true;
  }

  /** An approved maint_window: open the window; the op is done at once and
   *  never sent (messages.md §9.6). */
  private openWindow(op: PendingOp, nowMs: number): void {
    const p = isObject(op.params) ? op.params : {};
    const raw =
      typeof p.minutes === 'number' && Number.isFinite(p.minutes) ? Math.round(p.minutes) : WINDOW_DEFAULT_MINUTES;
    const minutes = Math.max(WINDOW_MIN_MINUTES, Math.min(WINDOW_MAX_MINUTES, raw));
    const window: MaintWindow = { startedMs: nowMs, untilMs: nowMs + minutes * 60_000 };
    this.registry.setMaintWindow(op.deviceId, window);
    this.registryChanged();
    op.status = 'done';
    op.doneMs = nowMs;
    op.result = {
      ok: true,
      output: JSON.stringify({
        window: 'open',
        minutes,
        until: new Date(window.untilMs).toISOString(),
        note: 'Tier-1 requests for this device are approved automatically until then; tier 2 still needs the two-step confirmation and tier 3 stays blocked.',
      }),
    };
    this.audit({
      at: nowMs,
      type: 'maint.window.opened',
      deviceId: op.deviceId,
      opId: op.opId,
      kind: op.kind,
      source: op.source,
      detail: `${minutes} min until ${new Date(window.untilMs).toISOString()}`,
    });
  }

  /** Keep at most MAX_OPS ops: drop the oldest finished ones first, and only
   *  touch unfinished ones if there is no other way. */
  private trim(): void {
    if (this.ops.size <= MAX_OPS) return;
    const byAge = [...this.ops.values()].toSorted((a, b) => a.createdMs - b.createdMs);
    let excess = this.ops.size - MAX_OPS;
    for (const o of byAge) {
      if (excess <= 0) break;
      if (FINAL.has(o.status)) {
        this.ops.delete(o.opId);
        excess -= 1;
      }
    }
    for (const o of byAge) {
      if (excess <= 0) break;
      if (this.ops.delete(o.opId)) excess -= 1;
    }
  }

  /** Operator clicked "同意". Tier 2 also requires the device name the
   *  operator typed in the second step; it is checked here, not only in the UI. */
  approve(opId: string, nowMs: number, confirm: { deviceName?: string } = {}): PendingOp {
    const op = this.requireOp(opId);
    if (op.status !== 'awaiting_approval') {
      throw new Error(`fleet: op ${opId} is not awaiting approval (${op.status})`);
    }
    const device = this.registry.get(op.deviceId);
    if (device?.paused) {
      throw new Error('fleet: device is paused');
    }
    if (op.tier >= 2) {
      const expected = (device?.name ?? op.deviceId).trim().toLowerCase();
      if ((confirm.deviceName ?? '').trim().toLowerCase() !== expected) {
        throw new Error('fleet: device name confirmation does not match');
      }
    }
    op.status = 'ready';
    this.audit({
      at: nowMs,
      type: 'op.approved',
      deviceId: op.deviceId,
      opId,
      kind: op.kind,
      tier: op.tier,
      source: op.source,
    });
    if (op.kind === 'maint_window') this.openWindow(op, nowMs);
    this.opsChanged();
    return op;
  }

  reject(opId: string): PendingOp {
    const op = this.requireOp(opId);
    op.status = 'rejected';
    this.audit({ type: 'op.rejected', deviceId: op.deviceId, opId, kind: op.kind, tier: op.tier, source: op.source });
    this.opsChanged();
    return op;
  }

  /** Build the envelope of a `ready` op and send it. Offline device → the op
   *  fails with `device-offline` (it is not queued: an approval expires in
   *  5 minutes anyway). Returns whether it went out. */
  dispatch(opId: string, nowMs: number): boolean {
    if (!this.opts.send) throw new Error('fleet: no transport configured');
    const op = this.requireOp(opId);
    if (op.kind === 'file_push' && op.status === 'ready') return this.dispatchPush(op);
    return this.sendOp(opId, nowMs);
  }

  /** file_push: stream the chunks first, then send the signed op (its
   *  approval is minted only after the last chunk). Returns at once. */
  private dispatchPush(op: PendingOp): boolean {
    const stream = this.opts.streamPush;
    if (!stream) {
      this.failOp(op, this.now(), 'push-unavailable');
      return false;
    }
    const run = stream(op.deviceId, op.params)
      .then((r) => {
        if (op.status !== 'ready') return;
        if ('reason' in r) this.failOp(op, this.now(), r.reason, r.message);
        else this.sendOp(op.opId, this.now());
      })
      .catch((e: unknown) => {
        if (op.status === 'ready')
          this.failOp(op, this.now(), 'push-failed', e instanceof Error ? e.message : String(e));
      })
      .finally(() => this.transfers.delete(op.opId));
    this.transfers.set(op.opId, run);
    return true;
  }

  /** Resolves when a file_push transfer started by `dispatch` has finished. */
  async whenTransferred(opId: string): Promise<void> {
    await this.transfers.get(opId);
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private failOp(op: PendingOp, nowMs: number, reason: string, message?: string): void {
    op.status = 'failed';
    op.doneMs = nowMs;
    op.result = { ok: false, error: message ? `${reason}: ${message}` : reason };
    this.audit({
      at: nowMs,
      type: 'op.failed',
      deviceId: op.deviceId,
      opId: op.opId,
      kind: op.kind,
      tier: op.tier,
      detail: reason,
    });
    this.opsChanged();
  }

  private sendOp(opId: string, nowMs: number): boolean {
    const send = this.opts.send;
    if (!send) throw new Error('fleet: no transport configured');
    const env = this.buildEnvelope(opId, nowMs);
    const op = this.requireOp(opId);
    const sent = send(op.deviceId, env);
    if (sent) {
      op.sentMs = nowMs;
      this.audit({ at: nowMs, type: 'op.sent', deviceId: op.deviceId, opId, kind: op.kind, tier: op.tier });
    } else {
      op.status = 'failed';
      op.doneMs = nowMs;
      op.result = { ok: false, error: 'device-offline' };
      this.audit({
        at: nowMs,
        type: 'op.failed',
        deviceId: op.deviceId,
        opId,
        kind: op.kind,
        tier: op.tier,
        detail: 'device-offline',
      });
    }
    this.opsChanged();
    return sent;
  }

  /** Build the wire envelope for a `ready` op and mark it `sent`. Ops of tier
   *  1–2 get a freshly minted, signed approval for that tier; tier 0 none. */
  buildEnvelope(opId: string, nowMs: number): Envelope {
    const op = this.requireOp(opId);
    if (op.status !== 'ready') {
      throw new Error(`fleet: op ${opId} is not ready to send (${op.status})`);
    }
    if (op.kind === 'maint_window') {
      throw new Error('fleet: maint_window is host-only and never sent');
    }
    const body: Record<string, JsonValue> = {
      op_id: op.opId,
      kind: op.kind,
      params: op.params,
      reason: op.reason,
      approval: null,
    };
    if (op.tier >= 1) {
      body.approval = mintApproval(this.keystore, {
        opId: op.opId,
        deviceId: op.deviceId,
        kind: op.kind,
        params: op.params,
        nowMs,
        tier: op.tier,
      }) as unknown as JsonValue;
    }
    op.status = 'sent';
    return {
      v: 1,
      id: `env_${op.opId}`,
      type: 'op.request',
      ts: new Date(nowMs).toISOString().slice(0, 19) + 'Z',
      deviceId: op.deviceId,
      body,
    };
  }

  /** Feed an inbound message from an agent. */
  handleAgentMessage(env: Envelope, nowMs: number): void {
    switch (env.type) {
      case 'hello':
      case 'heartbeat': {
        const body = env.body;
        const agentVersion = readString(body, 'agentVersion');
        const info = readObject(body, 'info');
        const metrics = readMetrics(body);
        // v0.6 agents list their capabilities in both; a hello without them
        // comes from an older agent (no v0.6 kinds).
        const capabilities = readCapabilities(body) ?? (env.type === 'hello' ? [] : undefined);
        if (info && capabilities && capabilities.length > 0) {
          // Absent/0 means no remote session / no clean browser.
          if (!('deskUntil' in info)) info.deskUntil = undefined;
          if (!('browserUntil' in info)) info.browserUntil = undefined;
        }
        this.registry.markSeen(env.deviceId, nowMs, {
          ...(agentVersion ? { agentVersion } : {}),
          ...(info ? { info } : {}),
          ...(metrics ? { metrics } : {}),
          ...(capabilities ? { capabilities } : {}),
        });
        // After a self-update the agent exits and reconnects on the new
        // binary; if its result was lost, the new version confirms success.
        const pending = this.registry.get(env.deviceId)?.lastUpdate;
        if (pending?.pending && agentVersion && pending.version === agentVersion) {
          this.registry.setLastUpdate(env.deviceId, { ok: true, version: agentVersion, at: nowMs });
          this.registryChanged();
          this.audit({ at: nowMs, type: 'agent.update.confirmed', deviceId: env.deviceId, detail: agentVersion });
        }
        break;
      }
      case 'op.result':
      case 'undo.result': {
        const body = env.body as unknown as OpResultBody;
        this.recordResult(body, env.deviceId, nowMs);
        break;
      }
      case 'agent.update.result': {
        this.recordUpdateResult(env, nowMs);
        break;
      }
      default:
        // Unknown inbound types are ignored, never acted on.
        return;
    }
    this.opts.onAgentMessage?.(env, nowMs);
  }

  private recordUpdateResult(env: Envelope, nowMs: number): void {
    const device = this.registry.get(env.deviceId);
    if (!device) return;
    const body = isObject(env.body) ? env.body : {};
    const ok = body.ok === true;
    const version = typeof body.version === 'string' ? body.version : device.lastUpdate?.version;
    const error = typeof body.error === 'string' ? body.error.slice(0, 500) : ok ? undefined : 'unknown error';
    const state: AgentUpdateState = { ok, at: nowMs, ...(version ? { version } : {}), ...(error ? { error } : {}) };
    this.registry.setLastUpdate(env.deviceId, state);
    this.registryChanged();
    this.audit({
      at: nowMs,
      type: 'agent.update.result',
      deviceId: env.deviceId,
      detail: ok ? `ok ${version ?? ''}`.trim() : `failed: ${error ?? ''}`,
    });
  }

  private recordResult(body: OpResultBody, deviceId: string, nowMs: number): void {
    const op = this.ops.get(body?.op_id);
    // A device may only report on its own ops.
    if (!op || op.deviceId !== deviceId) {
      return;
    }
    op.status = body.ok ? 'done' : 'failed';
    op.doneMs = nowMs;
    const output = this.opts.processResult ? this.opts.processResult(op, body.output) : body.output;
    if (body.ok) this.trackSessions(op, output, deviceId);
    op.result = {
      ok: body.ok,
      output,
      error: body.error ?? undefined,
      undoId: body.undo?.undo_id,
      tier: body.tier,
      restorePoint: body.restorePoint,
    };
    this.audit({
      at: nowMs,
      type: body.ok ? 'op.done' : 'op.failed',
      deviceId,
      opId: op.opId,
      kind: op.kind,
      tier: body.tier ?? op.tier,
      detail: body.ok ? body.restorePoint : body.error,
      source: op.source,
    });
    this.opsChanged();
  }

  /** Keep deskUntil / browserUntil current from desk_start / desk_stop /
   *  browser_close results (heartbeats refresh them too). */
  private trackSessions(op: PendingOp, output: string | undefined, deviceId: string): void {
    let patch: Partial<DeviceInfo> | null = null;
    if (op.kind === 'desk_start') {
      const until = readNumber(parseObject(output), 'until');
      if (until !== undefined && until > 0) patch = { deskUntil: until };
    } else if (op.kind === 'desk_stop') {
      patch = { deskUntil: undefined };
    } else if (op.kind === 'browser_close') {
      patch = { browserUntil: undefined };
    }
    if (patch && this.registry.patchInfo(deviceId, patch)) this.registryChanged();
  }

  getOp(opId: string): PendingOp | undefined {
    return this.ops.get(opId);
  }

  /** Online/offline for display. A device running an op we sent sends no
   *  heartbeats meanwhile (agent 0.2.0 runs ops synchronously), so it counts
   *  as online for up to BUSY_ONLINE_MS since its last message. */
  deviceStatus(deviceId: string, nowMs: number): DeviceStatus {
    if (this.opts.isConnected && !this.opts.isConnected(deviceId)) return 'offline';
    let busy = false;
    for (const o of this.ops.values()) {
      if (o.deviceId === deviceId && o.status === 'sent') {
        busy = true;
        break;
      }
    }
    return this.registry.statusOf(deviceId, nowMs, busy);
  }

  /** Every op in memory (for persistence), oldest first. */
  allOps(): PendingOp[] {
    return [...this.ops.values()].toSorted((a, b) => a.createdMs - b.createdMs);
  }

  /** One device's ops, newest first (with results). */
  opsForDevice(deviceId: string): PendingOp[] {
    return [...this.ops.values()].filter((o) => o.deviceId === deviceId).toSorted((a, b) => b.createdMs - a.createdMs);
  }

  pendingApprovals(): PendingOp[] {
    return [...this.ops.values()].filter((o) => o.status === 'awaiting_approval');
  }

  /** The most recent blocked requests, newest first, for the fleet page. */
  recentBlocked(limit = 20): PendingOp[] {
    return [...this.ops.values()]
      .filter((o) => o.status === 'blocked')
      .toSorted((a, b) => b.createdMs - a.createdMs)
      .slice(0, limit);
  }

  private requireOp(opId: string): PendingOp {
    const op = this.ops.get(opId);
    if (!op) {
      throw new Error(`fleet: unknown op ${opId}`);
    }
    return op;
  }
}

function readString(body: JsonValue, key: string): string | undefined {
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const v = body[key];
    if (typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

const RESTORE_STATES = new Set(['enabled', 'disabled', 'unknown']);

/** Read `info` (hostname/os/ip/account/restorePoint/tailscale) from an agent
 *  message body. Only fields actually present are returned, so a heartbeat that
 *  carries just `tailscale` does not wipe the hostname. */
function readObject(body: JsonValue, key: string): DeviceInfo | undefined {
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const v = body[key];
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      const pick = (k: string): string | undefined => (typeof v[k] === 'string' ? (v[k] as string) : undefined);
      const out: DeviceInfo = {};
      for (const k of ['hostname', 'os', 'ip', 'account'] as const) {
        const s = pick(k);
        if (s !== undefined) out[k] = s;
      }
      const ts = pick('tailscale');
      if (ts !== undefined) out.tailscale = ts.slice(0, 200);
      const rp = pick('restorePoint');
      if (rp && RESTORE_STATES.has(rp)) out.restorePoint = rp as DeviceInfo['restorePoint'];
      for (const k of ['deskUntil', 'browserUntil'] as const) {
        const n = v[k];
        if (typeof n === 'number' && Number.isFinite(n)) out[k] = n > 0 ? n : undefined;
      }
      return out;
    }
  }
  return undefined;
}

/** Read numeric metrics (cpu/mem/disk/diskFreeGB) from an agent message body. */
function readMetrics(body: JsonValue): Record<string, number> | undefined {
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const m = body.metrics;
    if (m !== null && typeof m === 'object' && !Array.isArray(m)) {
      const out: Record<string, number> = {};
      for (const [k, val] of Object.entries(m)) {
        if (typeof val === 'number') out[k] = val;
      }
      return Object.keys(out).length ? out : undefined;
    }
  }
  return undefined;
}

/** `capabilities` (string array) from a hello / heartbeat body; undefined when absent. */
function readCapabilities(body: JsonValue): string[] | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const v = body.capabilities;
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === 'string' && x.length <= 32).slice(0, 32);
}

function parseObject(output: string | undefined): JsonValue {
  if (!output) return null;
  try {
    return JSON.parse(output) as JsonValue;
  } catch {
    return null;
  }
}

function readNumber(body: JsonValue, key: string): number | undefined {
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const v = body[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}
