import {
  CLEANUP_CATEGORY_TIERS,
  CLEANUP_FILES_TIER,
  blockedReasonKey,
  cleanupNoticePreview,
  cleanupPlan,
  formatBytes,
  latestDiskScan,
  metricChips,
  parseCleanupResult,
  parseDiskScan,
  prettyOutput,
} from '@/common/fleet/viewModel';
import rules from '@process/services/workbarn/fleet/tierRules.json';
import type { Device, PendingOp } from '@/common/fleet/types';
import { describe, expect, it } from 'vitest';

const GB = 1024 ** 3;
const scanOutput = JSON.stringify({
  volumes: [{ drive: 'C:', sizeBytes: 256 * GB, freeBytes: 3 * GB }],
  categories: [
    { id: 'user_temp', tier: 1, bytes: 2 * GB, files: 100, roots: [] },
    { id: 'recycle_bin', tier: 2, bytes: 5 * GB, files: 3, roots: [] },
  ],
  folders: [{ path: 'C:\\Users\\w\\Downloads', bytes: 40 * GB, files: 10, protected: false }],
  largeFiles: [
    { path: 'C:\\Users\\w\\Downloads\\old.iso', bytes: 6 * GB, modified: '2026-01-02T03:04:05Z', protected: false },
  ],
  special: [{ id: 'hiberfil', path: 'C:\\hiberfil.sys', bytes: 12 * GB }],
  truncated: false,
  elapsedMs: 1200,
});

const scanOp = (id: string, doneMs: number, output = scanOutput, ok = true): PendingOp => ({
  opId: id,
  deviceId: 'dev_1',
  kind: 'disk_scan',
  params: {},
  reason: 'r',
  status: ok ? 'done' : 'failed',
  createdMs: doneMs - 10,
  doneMs,
  tier: 0,
  rule: 'disk_scan',
  result: { ok, output },
});

describe('fleet view model v0.4', () => {
  it('cleanup category tiers mirror tiers.json', () => {
    expect(CLEANUP_CATEGORY_TIERS).toEqual(rules.diskCleanup.categories);
    expect(CLEANUP_FILES_TIER).toBe(rules.diskCleanup.filesTier);
  });

  it('parses disk_scan and disk_cleanup outputs, rejecting other text', () => {
    const scan = parseDiskScan(scanOutput)!;
    expect(scan.volumes[0].freeBytes).toBe(3 * GB);
    expect(scan.largeFiles[0].path).toContain('old.iso');
    expect(parseDiskScan('not json')).toBeNull();
    expect(parseDiskScan('{"x":1}')).toBeNull();
    const res = parseCleanupResult(
      JSON.stringify({
        freeBefore: 1,
        freeAfter: 3,
        freedBytes: 2,
        categories: [{ id: 'user_temp', freedBytes: 2, deleted: 5, skipped: 1 }],
        files: [{ path: 'C:\\Users\\w\\a', ok: false, error: 'in use' }],
        hibernation: 'not-requested',
        incomplete: false,
        elapsedMs: 4,
      })
    )!;
    expect(res.categories[0]).toEqual({ id: 'user_temp', freedBytes: 2, deleted: 5, skipped: 1 });
    expect(res.files[0].error).toBe('in use');
    expect(parseCleanupResult('{}')).toBeNull();
  });

  it('uses the newest successful scan for cleanup estimates', () => {
    const older = scanOp('a', 100, scanOutput.replace(String(2 * GB), String(1 * GB)));
    const newest = scanOp('b', 300);
    const failed = scanOp('c', 500, '', false);
    expect(latestDiskScan([older, failed, newest])?.opId).toBe('b');
    expect(latestDiskScan([])).toBeNull();

    const plan = cleanupPlan(
      {
        categories: ['user_temp', 'hibernation', 'crash_dumps'],
        files: ['C:\\Users\\w\\Downloads\\old.iso', 'C:\\Users\\w\\x.bin'],
        protectedPaths: ['*.pst', '*.ost'],
      },
      latestDiskScan([newest])!.scan
    );
    expect(plan.categories).toEqual([
      { id: 'user_temp', tier: 1, bytes: 2 * GB },
      { id: 'hibernation', tier: 2, bytes: 12 * GB },
      { id: 'crash_dumps', tier: 1, bytes: null },
    ]);
    expect(plan.files).toEqual([
      { path: 'C:\\Users\\w\\Downloads\\old.iso', bytes: 6 * GB },
      { path: 'C:\\Users\\w\\x.bin', bytes: null },
    ]);
    expect(plan.estimatedBytes).toBe(20 * GB);
    expect(plan.protectedCount).toBe(2);

    const noScan = cleanupPlan({ categories: ['user_temp'] }, null);
    expect(noScan).toMatchObject({ hasScan: false, estimatedBytes: null });
    const notice = cleanupNoticePreview(plan).split('\n');
    expect(notice[0]).toMatch(/^IT is freeing disk space on this PC: temporary files/);
    expect(notice[0]).toContain('about 20.0 GB');
    expect(notice[1]).toMatch(/^IT 正在清理/);
  });

  it('formats bytes, pretty-prints JSON output and shows disk free', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(null)).toBe('-');
    expect(prettyOutput('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyOutput('plain')).toBe('plain');
    const d = { metrics: { disk: 50, diskFreeGB: 12.345 } } as unknown as Device;
    expect(metricChips(d).find((c) => c.key === 'fleet.metric.diskFree')?.value).toBe(12.3);
    expect(blockedReasonKey('operator-protected')).toBe('fleet.blocked.reason.protected');
  });
});
