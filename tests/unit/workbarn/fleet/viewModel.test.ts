import {
  approvalCard,
  blockedReasonKey,
  deviceNameMatches,
  deviceWarning,
  metricChips,
  paramsSummary,
  riskOfTier,
  statusLabelKey,
  undoabilityOf,
} from '@/common/fleet/viewModel';
import type { Device, PendingOp } from '@/common/fleet/types';
import { describe, expect, it } from 'vitest';

describe('fleet view model', () => {
  it('maps status to i18n keys', () => {
    expect(statusLabelKey('online')).toBe('fleet.status.online');
    expect(statusLabelKey('offline')).toBe('fleet.status.offline');
  });

  it('risk follows the computed tier', () => {
    expect(riskOfTier(0)).toBe('auto');
    expect(riskOfTier(1)).toBe('change');
    expect(riskOfTier(2)).toBe('danger');
    expect(riskOfTier(3)).toBe('forbidden');
  });

  it('device name confirmation is exact but case-insensitive', () => {
    expect(deviceNameMatches(' alex_pc ', 'ALEX_PC')).toBe(true);
    expect(deviceNameMatches('ALEX', 'ALEX_PC')).toBe(false);
    expect(deviceNameMatches('', '')).toBe(false);
  });

  it('maps blocked reasons to i18n keys', () => {
    expect(blockedReasonKey('device-paused')).toBe('fleet.blocked.reason.paused');
    expect(blockedReasonKey('rate-limit')).toBe('fleet.blocked.reason.rateLimit');
    expect(blockedReasonKey('format-volume')).toBe('fleet.blocked.reason.forbidden');
  });

  it('derives undoability, including cmd_run from undoLevel', () => {
    expect(undoabilityOf('fs_delete', { path: 'C:\\a' })).toBe('full');
    expect(undoabilityOf('cmd_run', { command: 'x', undoLevel: 'full' })).toBe('full');
    expect(undoabilityOf('cmd_run', { command: 'x', undoLevel: 'partial' })).toBe('partial');
    expect(undoabilityOf('cmd_run', { command: 'x' })).toBe('none');
    expect(undoabilityOf('read_sensitive', { path: 'C:\\a' })).toBe('none');
  });

  it('summarizes params per kind', () => {
    expect(paramsSummary('fs_delete', { path: 'C:\\a.txt' })).toBe('C:\\a.txt');
    expect(paramsSummary('fs_move', { path: 'C:\\a', to: 'C:\\b' })).toBe('C:\\a -> C:\\b');
    expect(paramsSummary('cmd_run', { command: 'Get-Service' })).toBe('Get-Service');
    expect(paramsSummary('info', {})).toBe('');
  });

  it('builds metric chips and a disk warning', () => {
    const device = { metrics: { cpu: 23, mem: 61, disk: 92 } } as unknown as Device;
    const chips = metricChips(device);
    expect(chips.map((c) => c.key)).toEqual(['fleet.metric.cpu', 'fleet.metric.mem', 'fleet.metric.disk']);
    expect(deviceWarning(device)).toBe(true);
    expect(deviceWarning({ metrics: { disk: 50 } } as unknown as Device)).toBe(false);
  });

  it('builds an approval card: tier 1 one click, tier 2 two steps with all commands shown', () => {
    const del: PendingOp = {
      opId: 'o1',
      deviceId: 'd',
      kind: 'fs_delete',
      params: { path: 'C:\\users\\w\\a' },
      reason: 'cleanup',
      status: 'awaiting_approval',
      createdMs: 0,
      tier: 1,
      rule: 'existing-file',
    };
    const card = approvalCard(del);
    expect(card.summary).toBe('C:\\users\\w\\a');
    expect(card.undoability).toBe('full');
    expect(card.requiresDoubleConfirm).toBe(false);

    const run: PendingOp = {
      opId: 'o2',
      deviceId: 'd',
      kind: 'cmd_run',
      params: { command: 'winget install X', undoCommand: 'winget uninstall X' },
      reason: 'fix',
      status: 'awaiting_approval',
      createdMs: 0,
      tier: 2,
      rule: 'software',
    };
    const runCard = approvalCard(run);
    expect(runCard.risk).toBe('danger');
    expect(runCard.requiresDoubleConfirm).toBe(true);
    expect(runCard.undoCommand).toBe('winget uninstall X');
  });
});
