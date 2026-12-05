import { __resetFleetControllerForTests, fleetController } from '@process/services/workbarn/fleet/controller';
import { blockedReasonKey, paramsSummary, undoabilityOf } from '@/common/fleet/viewModel';
import {
  deskSessionUntil,
  hasCapability,
  maintWindowUntil,
  opHasImage,
  undoNotApplicable,
  v06Details,
} from '@/common/fleet/viewModelV06';
import { afterEach, describe, expect, it } from 'vitest';

const NOW = Date.parse('2026-12-04T10:00:00Z');

describe('fleet v0.6 view model', () => {
  it('describes v0.6 ops for the approval card', () => {
    expect(v06Details({ kind: 'desk_start', params: { minutes: 90, purpose: 'Outlook' } })).toEqual({
      type: 'desk',
      minutes: 30,
      purpose: 'Outlook',
    });
    expect(v06Details({ kind: 'user_run', params: { command: 'git pull' } })).toMatchObject({
      type: 'command',
      runAs: 'employee',
      job: false,
    });
    expect(v06Details({ kind: 'job_start', params: { command: 'x' } })).toMatchObject({ runAs: 'system', job: true });
    expect(v06Details({ kind: 'job_start', params: { command: 'x', asUser: true } })).toMatchObject({
      runAs: 'employee',
    });
    expect(
      v06Details({ kind: 'file_push', params: { source: 'D:\\a.exe', path: 'C:\\b.exe', size: 10, overwrite: true } })
    ).toMatchObject({ type: 'push', source: 'D:\\a.exe', target: 'C:\\b.exe', size: 10, overwrite: true });
    expect(v06Details({ kind: 'maint_window', params: {} })).toEqual({ type: 'window', minutes: 30 });
    expect(v06Details({ kind: 'cmd_run', params: {} })).toBeNull();
    expect(undoNotApplicable('desk_start')).toBe(true);
    expect(undoabilityOf('file_push', {})).toBe('full');
    expect(paramsSummary('file_push', { source: 'D:\\a', path: 'C:\\b' })).toBe('D:\\a -> C:\\b');
    expect(blockedReasonKey('agent-too-old')).toBe('fleet.blocked.reason.agentTooOld');
    expect(blockedReasonKey('push-source-forbidden')).toBe('fleet.blocked.reason.pushSource');
  });

  it('derives live session / window state', () => {
    expect(deskSessionUntil({ info: { deskUntil: NOW / 1000 + 60 } }, NOW)).toBe(NOW + 60_000);
    expect(deskSessionUntil({ info: { deskUntil: NOW / 1000 - 1 } }, NOW)).toBeNull();
    expect(maintWindowUntil({ maintWindow: { startedMs: NOW, untilMs: NOW + 1 } }, NOW)).toBe(NOW + 1);
    expect(maintWindowUntil({}, NOW)).toBeNull();
    expect(hasCapability({ capabilities: ['desk'] }, 'desk')).toBe(true);
    expect(hasCapability({}, 'desk')).toBe(false);
    expect(opHasImage({ kind: 'desk_screen', result: { ok: true, output: '{"image":"C:\\\\x.jpg"}' } })).toBe(true);
    expect(opHasImage({ kind: 'info', result: { ok: true, output: '{"image":"x"}' } })).toBe(false);
  });
});

describe('fleet controller v0.6', () => {
  afterEach(async () => {
    await __resetFleetControllerForTests();
  });

  it('approving a maint_window does not try to send it', () => {
    const req = fleetController.requestOp({
      deviceId: 'd1',
      kind: 'maint_window',
      params: { minutes: 30 },
      reason: 'r',
    });
    expect(req.status).toBe('awaiting_approval');
    expect(fleetController.approve(req.opId)).toEqual({ ok: true, sent: false });
    expect(fleetController.deviceOps('d1')[0]).toMatchObject({ status: 'done' });
    expect(fleetController.endMaintWindow('d1')).toEqual({ ok: false });
    expect(fleetController.opImage(req.opId)).toEqual({ dataUrl: null });
  });

  it('a UI file_push without preparation is blocked; the async path refuses without a started fleet', async () => {
    const sync = fleetController.requestOp({ deviceId: 'd1', kind: 'file_push', params: {}, reason: 'r' });
    expect(sync.status).toBe('blocked');
    const res = await fleetController.requestOpAsync({ deviceId: 'd1', kind: 'file_push', params: {}, reason: 'r' });
    expect(res).toMatchObject({ status: 'blocked' });
  });
});
