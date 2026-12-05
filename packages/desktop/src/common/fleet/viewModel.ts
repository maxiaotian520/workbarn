/**
 * Pure presentation logic for the fleet UI. Components render from these,
 * keeping React dumb and this layer unit-testable. Lives in common/ so the
 * renderer can import it without crossing the process boundary (no Node/DOM).
 * Every user-facing string is returned as an i18n key (with params), never
 * literal text, per the project i18n rule — the component resolves via `t()`.
 */

import type { Device, DeviceStatus, JsonValue, Kind, PendingOp, Tier } from './types';

/** Risk shown on an operation, driving color and confirmation strength. */
export type RiskTier = 'auto' | 'change' | 'danger' | 'forbidden';

/** How reversible an operation is, for the approval card. */
export type Undoability = 'full' | 'partial' | 'none';

export function statusLabelKey(status: DeviceStatus): string {
  return status === 'online' ? 'fleet.status.online' : 'fleet.status.offline';
}

/** Risk follows the tier the host computed (rules.md §9), not just the kind. */
export function riskOfTier(tier: Tier): RiskTier {
  return (['auto', 'change', 'danger', 'forbidden'] as const)[tier];
}

/** i18n key explaining why a request was blocked. */
export function blockedReasonKey(reason: string | undefined): string {
  if (reason === 'device-paused') return 'fleet.blocked.reason.paused';
  if (reason === 'rate-limit') return 'fleet.blocked.reason.rateLimit';
  if (reason === 'operator-protected') return 'fleet.blocked.reason.protected';
  if (reason === 'readonly-unsafe-syntax') return 'fleet.blocked.reason.unsafeReadonly';
  if (reason === 'agent-too-old') return 'fleet.blocked.reason.agentTooOld';
  if (reason?.startsWith('push-')) return 'fleet.blocked.reason.pushSource';
  return 'fleet.blocked.reason.forbidden';
}

/** Seconds the tier-2 "同意" button stays disabled (rules.md §7.1). */
export const TWO_STEP_DELAY_SECONDS = 5;

/** The second step only accepts the exact device name (case-insensitive). */
export function deviceNameMatches(typed: string, deviceName: string): boolean {
  return typed.trim().toLowerCase() === deviceName.trim().toLowerCase() && typed.trim().length > 0;
}

/** Default reversibility by kind. `cmd_run` depends on the undo command the
 *  host AI attached (undoLevel in params); power actions are irreversible. */
export function undoabilityOf(kind: Kind, params: JsonValue): Undoability {
  if (kind === 'cmd_run') {
    const level = readString(params, 'undoLevel');
    if (level === 'full') return 'full';
    if (level === 'partial') return 'partial';
    return 'none';
  }
  if (
    kind === 'fs_write' ||
    kind === 'fs_delete' ||
    kind === 'fs_move' ||
    kind === 'fs_create' ||
    kind === 'file_push'
  ) {
    return 'full';
  }
  return 'none';
}

export function undoabilityLabelKey(u: Undoability): string {
  return `fleet.undo.${u}`;
}

/** A one-line human summary of what an op touches, for the approval card. */
export function paramsSummary(kind: Kind, params: JsonValue): string {
  const path = readString(params, 'path');
  const to = readString(params, 'to');
  const command = readString(params, 'command');
  if (kind === 'disk_cleanup') {
    const cats = readStringArray(params, 'categories');
    const files = readStringArray(params, 'files');
    return [...cats, ...files.slice(0, 3)].join(', ') + (files.length > 3 ? ', …' : '');
  }
  if (kind === 'fs_move' && path && to) return `${path} -> ${to}`;
  if (kind === 'file_push' && path) return `${readString(params, 'source') ?? '?'} -> ${path}`;
  if (kind === 'browser_do') {
    const action = readString(params, 'action') ?? '';
    const target = readString(params, 'url') ?? readString(params, 'selector') ?? '';
    return target ? `${action} ${target}` : action;
  }
  const jobId = readString(params, 'jobId');
  if (jobId) return jobId;
  if (path) return path;
  if (command) return command;
  return '';
}

export type MetricChip = { key: string; value: number; unit: string };

/** Build the small metric chips for a device card from its reported metrics. */
export function metricChips(device: Device): MetricChip[] {
  const m = device.metrics ?? {};
  const chips: MetricChip[] = [];
  if (typeof m.cpu === 'number') chips.push({ key: 'fleet.metric.cpu', value: m.cpu, unit: '%' });
  if (typeof m.mem === 'number') chips.push({ key: 'fleet.metric.mem', value: m.mem, unit: '%' });
  if (typeof m.disk === 'number') chips.push({ key: 'fleet.metric.disk', value: m.disk, unit: '%' });
  if (typeof m.diskFreeGB === 'number')
    chips.push({ key: 'fleet.metric.diskFree', value: Math.round(m.diskFreeGB * 10) / 10, unit: ' GB' });
  return chips;
}

/** True if a device card should show a warning (e.g. disk almost full). */
export function deviceWarning(device: Device): boolean {
  const disk = device.metrics?.disk;
  const free = device.metrics?.diskFreeGB;
  return (typeof disk === 'number' && disk >= 90) || (typeof free === 'number' && free < 5);
}

export type ApprovalCard = {
  opId: string;
  deviceId: string;
  kind: Kind;
  reason: string;
  summary: string;
  tier: Tier;
  risk: RiskTier;
  undoability: Undoability;
  /** Tier 2: two-step confirmation with the device name typed (rules.md §7.1). */
  requiresDoubleConfirm: boolean;
  /** The extra commands a cmd_run carries, shown so the operator sees them all. */
  backupCommand?: string;
  undoCommand?: string;
};

export function approvalCard(op: PendingOp): ApprovalCard {
  return {
    opId: op.opId,
    deviceId: op.deviceId,
    kind: op.kind,
    reason: op.reason,
    summary: paramsSummary(op.kind, op.params),
    tier: op.tier,
    risk: riskOfTier(op.tier),
    undoability: undoabilityOf(op.kind, op.params),
    requiresDoubleConfirm: op.tier >= 2,
    backupCommand: readString(op.params, 'backupCommand'),
    undoCommand: readString(op.params, 'undoCommand'),
  };
}

const versionParts = (v: string): number[] =>
  v
    .trim()
    .replace(/^v/i, '')
    .split(/[-+]/)[0]
    .split('.')
    .map((x) => Number.parseInt(x, 10))
    .map((n) => (Number.isFinite(n) ? n : 0));

/** Numeric semver compare of `x.y.z` (anything after `-`/`+` ignored):
 *  negative if a < b, 0 if equal, positive if a > b. */
export function compareVersions(a: string, b: string): number {
  const pa = versionParts(a);
  const pb = versionParts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** True when `available` is strictly newer than the device's agent. */
export function updateAvailable(available: string | null | undefined, current: string | undefined): boolean {
  return !!available && compareVersions(available, current ?? '0.0.0') > 0;
}

/** Tier of each disk_cleanup category — mirror of tiers.json `diskCleanup`
 *  (a unit test keeps them equal). Kept here so the renderer needs no
 *  main-process import. */
export const CLEANUP_CATEGORY_TIERS: Readonly<Record<string, number>> = {
  user_temp: 1,
  windows_temp: 1,
  wu_download: 1,
  delivery_optimization: 1,
  browser_cache: 1,
  teams_cache: 1,
  crash_dumps: 1,
  recycle_bin: 2,
  hibernation: 2,
};
export const CLEANUP_FILES_TIER = 2;

export type DiskScanVolume = { drive: string; sizeBytes: number; freeBytes: number };
export type DiskScanCategory = { id: string; tier?: number; bytes: number; files?: number; roots?: string[] };
export type DiskScanEntry = { path: string; bytes: number; files?: number; modified?: string; protected?: boolean };
export type DiskScan = {
  volumes: DiskScanVolume[];
  categories: DiskScanCategory[];
  folders: DiskScanEntry[];
  largeFiles: DiskScanEntry[];
  special: { id: string; path: string; bytes: number }[];
  truncated: boolean;
  elapsedMs?: number;
};

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v)
    ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x))
    : [];

function parseJsonObject(output: string | undefined): Record<string, unknown> | null {
  if (!output) return null;
  try {
    const v = JSON.parse(output) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Parse a disk_scan `output` (messages.md §8.1); null if it is not that JSON. */
export function parseDiskScan(output: string | undefined): DiskScan | null {
  const o = parseJsonObject(output);
  if (!o || !Array.isArray(o.volumes) || !Array.isArray(o.categories)) return null;
  const entry = (x: Record<string, unknown>): DiskScanEntry => ({
    path: str(x.path),
    bytes: num(x.bytes),
    ...(typeof x.files === 'number' ? { files: x.files } : {}),
    ...(typeof x.modified === 'string' ? { modified: x.modified } : {}),
    ...(x.protected === true ? { protected: true } : {}),
  });
  return {
    volumes: list(o.volumes).map((v) => ({
      drive: str(v.drive),
      sizeBytes: num(v.sizeBytes),
      freeBytes: num(v.freeBytes),
    })),
    categories: list(o.categories).map((c) =>
      Object.assign(
        { id: str(c.id), bytes: num(c.bytes) },
        typeof c.tier === `number` ? { tier: c.tier } : {},
        typeof c.files === `number` ? { files: c.files } : {}
      )
    ),
    folders: list(o.folders).map(entry),
    largeFiles: list(o.largeFiles).map(entry),
    special: list(o.special).map((s) => ({ id: str(s.id), path: str(s.path), bytes: num(s.bytes) })),
    truncated: o.truncated === true,
    ...(typeof o.elapsedMs === 'number' ? { elapsedMs: o.elapsedMs } : {}),
  };
}

export type CleanupResult = {
  freeBefore: number;
  freeAfter: number;
  freedBytes: number;
  categories: { id: string; freedBytes: number; deleted: number; skipped: number }[];
  files: { path: string; ok: boolean; error: string | null }[];
  hibernation: string;
  incomplete: boolean;
};

/** Parse a disk_cleanup `output` (messages.md §8.2); null if it is not that JSON. */
export function parseCleanupResult(output: string | undefined): CleanupResult | null {
  const o = parseJsonObject(output);
  if (!o || typeof o.freedBytes !== 'number') return null;
  return {
    freeBefore: num(o.freeBefore),
    freeAfter: num(o.freeAfter),
    freedBytes: num(o.freedBytes),
    categories: list(o.categories).map((c) => ({
      id: str(c.id),
      freedBytes: num(c.freedBytes),
      deleted: num(c.deleted),
      skipped: num(c.skipped),
    })),
    files: list(o.files).map((f) => ({
      path: str(f.path),
      ok: f.ok === true,
      error: typeof f.error === 'string' ? f.error : null,
    })),
    hibernation: str(o.hibernation),
    incomplete: o.incomplete === true,
  };
}

/** The newest successful disk_scan among a device's ops, parsed. */
export function latestDiskScan(ops: readonly PendingOp[]): { scan: DiskScan; at: number; opId: string } | null {
  let best: { scan: DiskScan; at: number; opId: string } | null = null;
  for (const op of ops) {
    if (op.kind !== 'disk_scan' || op.status !== 'done' || !op.result?.ok) continue;
    const at = op.doneMs ?? op.createdMs;
    if (best && best.at >= at) continue;
    const scan = parseDiskScan(op.result.output);
    if (scan) best = { scan, at, opId: op.opId };
  }
  return best;
}

export type CleanupPlan = {
  categories: { id: string; tier: number; bytes: number | null }[];
  files: { path: string; bytes: number | null }[];
  /** Sum of the known estimates (null when nothing is known). */
  estimatedBytes: number | null;
  /** How many protection patterns were signed into this op. */
  protectedCount: number;
  hasScan: boolean;
};

/** What the approval card shows for a disk_cleanup (rules.md §15.4): sizes come
 *  from the latest real disk_scan, never from the AI. */
export function cleanupPlan(params: JsonValue, scan: DiskScan | null): CleanupPlan {
  const cats = readStringArray(params, 'categories');
  const files = readStringArray(params, 'files');
  const sizeOfFile = (p: string): number | null => {
    if (!scan) return null;
    const k = p.toLowerCase().replaceAll('/', '\\');
    const hit = [...scan.largeFiles, ...scan.folders].find((e) => e.path.toLowerCase() === k);
    return hit ? hit.bytes : null;
  };
  const categories = cats.map((id) => {
    const fromScan = scan?.categories.find((c) => c.id === id);
    let bytes: number | null = fromScan ? fromScan.bytes : null;
    if (bytes === null && id === 'hibernation' && scan) {
      const h = scan.special.find((s) => s.id === 'hiberfil');
      bytes = h ? h.bytes : null;
    }
    return { id, tier: CLEANUP_CATEGORY_TIERS[id] ?? 3, bytes };
  });
  const fileRows = files.map((path) => ({ path, bytes: sizeOfFile(path) }));
  const known = [...categories, ...fileRows].map((r) => r.bytes).filter((b): b is number => b !== null);
  return {
    categories,
    files: fileRows,
    estimatedBytes: known.length ? known.reduce((a, b) => a + b, 0) : null,
    protectedCount: readStringArray(params, 'protectedPaths').length,
    hasScan: !!scan,
  };
}

/** Bytes as a short human string (binary units). */
export function formatBytes(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '-';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Math.max(0, n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${i === 0 ? v.toFixed(0) : v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

/** Employee-notice wording per category (rules.md §15.4). The notice is
 *  always English first, Chinese second, whatever the operator's UI language,
 *  so these are contract text, not UI strings. */
const NOTICE_LABELS: Record<string, [string, string]> = {
  user_temp: ['temporary files', '临时文件'],
  windows_temp: ['Windows temporary files', 'Windows 临时文件'],
  wu_download: ['Windows Update cache', 'Windows 更新缓存'],
  delivery_optimization: ['Delivery Optimization cache', '传递优化缓存'],
  browser_cache: ['browser cache', '浏览器缓存'],
  teams_cache: ['Teams cache', 'Teams 缓存'],
  crash_dumps: ['crash dumps and error reports', '崩溃转储和错误报告'],
  recycle_bin: ['Recycle Bin', '回收站'],
  hibernation: ['hibernation file (hibernation turned off)', '休眠文件（关闭休眠）'],
};

/** Preview of the notice the employee sees before cleanup starts (rules.md
 *  §15.4). The agent composes the real one; wording may differ slightly. */
export function cleanupNoticePreview(plan: CleanupPlan): string {
  const en = plan.categories.map((c) => NOTICE_LABELS[c.id]?.[0] ?? c.id);
  const zh = plan.categories.map((c) => NOTICE_LABELS[c.id]?.[1] ?? c.id);
  if (plan.files.length) {
    en.push(`${plan.files.length} listed file(s)`);
    zh.push(`${plan.files.length} 个指定文件`);
  }
  const size = plan.estimatedBytes !== null ? formatBytes(plan.estimatedBytes) : null;
  return [
    `IT is freeing disk space on this PC: ${en.join(', ')}${size ? ` (about ${size})` : ''}. Your protected personal data (OneDrive, Outlook mail, browser passwords) will not be touched.`,
    `IT 正在清理这台电脑的磁盘空间：${zh.join('、')}${size ? `（约 ${size}）` : ''}。受保护的个人资料（OneDrive、Outlook 邮件、浏览器密码）不会被动。`,
  ].join('\n');
}

/** Pretty JSON when the output parses, else the raw text. */
export function prettyOutput(output: string | undefined): string {
  if (!output) return '';
  try {
    return JSON.stringify(JSON.parse(output), null, 2);
  } catch {
    return output;
  }
}

/** i18n key for an op status. */
export function opStatusKey(status: PendingOp['status']): string {
  return `fleet.opStatus.${status}`;
}

/** i18n key for who requested an op (missing source = operator). */
export function opSourceKey(op: Pick<PendingOp, 'source'>): string {
  return op.source === 'ai' ? 'fleet.source.ai' : 'fleet.source.operator';
}

function readStringArray(v: JsonValue, key: string): string[] {
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    const x = v[key];
    if (Array.isArray(x)) return x.filter((s): s is string => typeof s === 'string');
  }
  return [];
}

function readString(v: JsonValue, key: string): string | undefined {
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    const x = v[key];
    if (typeof x === 'string') return x;
  }
  return undefined;
}
