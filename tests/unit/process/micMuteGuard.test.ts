import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIC_LEASE_MS, MicMuteGuard, type MicHelper, type MicMuteState } from '@process/services/speech/MicMuteGuard';

/** A stand-in for the Windows microphone: one device whose mute the guard reads and sets. */
function fakeMicrophone(muted: boolean, options: { failSet?: boolean; failGet?: boolean } = {}) {
  const device = { id: '{0.0.1.00000000}.{mic}', muted };
  const calls: string[] = [];
  const helper: MicHelper = {
    get: async (): Promise<MicMuteState> => {
      calls.push('get');
      if (options.failGet) throw new Error('no audio service');
      return { id: device.id, muted: device.muted };
    },
    set: async (id, value) => {
      calls.push(`set ${value ? 1 : 0}`);
      if (options.failSet) throw new Error('access denied');
      if (id === device.id) device.muted = value;
    },
    setNow: (id, value) => {
      calls.push(`setNow ${value ? 1 : 0}`);
      if (id === device.id) device.muted = value;
    },
  };
  return { device, calls, helper };
}

describe('MicMuteGuard', () => {
  let dir = '';
  let marker = '';
  let clock = 0;
  const now = () => clock;
  const quiet = () => undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mic-guard-'));
    marker = path.join(dir, 'mic-unmuted.json');
    clock = 1_000_000;
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lifts the mute for a recording and puts it back when the recording ends', async () => {
    const mic = fakeMicrophone(true);
    const guard = new MicMuteGuard(marker, mic.helper, now, quiet);
    const { lease, unmuted } = await guard.hold();
    expect(unmuted).toBe(true);
    expect(mic.device.muted).toBe(false);
    expect(fs.existsSync(marker)).toBe(true);
    expect(await guard.release(lease)).toEqual({ restored: true });
    expect(mic.device.muted).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('changes nothing when the microphone is not muted', async () => {
    const mic = fakeMicrophone(false);
    const guard = new MicMuteGuard(marker, mic.helper, now, quiet);
    const { lease, unmuted } = await guard.hold();
    expect(unmuted).toBe(false);
    await guard.release(lease);
    expect(mic.calls).toEqual(['get']);
    expect(mic.device.muted).toBe(false);
  });

  it('keeps the mute lifted until the last of overlapping recordings ends', async () => {
    const mic = fakeMicrophone(true);
    const guard = new MicMuteGuard(marker, mic.helper, now, quiet);
    const first = await guard.hold();
    const second = await guard.hold();
    await guard.release(first.lease);
    expect(mic.device.muted).toBe(false);
    await guard.release(second.lease);
    expect(mic.device.muted).toBe(true);
    expect(mic.calls.filter((call) => call === 'get')).toHaveLength(1);
  });

  it('puts the mute back when the window stops renewing its lease (crash, reload)', async () => {
    const mic = fakeMicrophone(true);
    const guard = new MicMuteGuard(marker, mic.helper, now, quiet);
    const { lease } = await guard.hold();
    clock += MIC_LEASE_MS - 1000;
    expect(guard.keep(lease)).toEqual({ ok: true });
    clock += MIC_LEASE_MS - 1000;
    await guard.sweep();
    expect(mic.device.muted).toBe(false);
    clock += 2000;
    await guard.sweep();
    expect(mic.device.muted).toBe(true);
    expect(guard.keep(lease)).toEqual({ ok: false });
  });

  it('lets the recording go ahead, mute untouched, when the microphone cannot be read', async () => {
    const mic = fakeMicrophone(true, { failGet: true });
    const guard = new MicMuteGuard(marker, mic.helper, now, quiet);
    const { lease, unmuted } = await guard.hold();
    expect(unmuted).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
    await guard.release(lease);
    expect(mic.device.muted).toBe(true);
  });

  it('restores at the next start what a run that died left unmuted', async () => {
    const mic = fakeMicrophone(true);
    const crashed = new MicMuteGuard(marker, mic.helper, now, quiet);
    await crashed.hold();
    expect(mic.device.muted).toBe(false);
    // The process dies here: no release, no restoreNow. The next run starts:
    const next = new MicMuteGuard(marker, mic.helper, now, quiet);
    expect(await next.restoreLeftover()).toBe(true);
    expect(mic.device.muted).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    expect(await next.restoreLeftover()).toBe(false);
  });

  it('puts the mute back synchronously when Workbarn quits mid-recording', async () => {
    const mic = fakeMicrophone(true);
    const guard = new MicMuteGuard(marker, mic.helper, now, quiet);
    await guard.hold();
    guard.restoreNow();
    expect(mic.device.muted).toBe(true);
    expect(mic.calls.at(-1)).toBe('setNow 1');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('keeps the marker when the mute cannot be put back, so the next start tries again', async () => {
    const mic = fakeMicrophone(true);
    const guard = new MicMuteGuard(marker, mic.helper, now, quiet);
    const { lease } = await guard.hold();
    mic.helper.set = async () => {
      throw new Error('access denied');
    };
    expect(await guard.release(lease)).toEqual({ restored: false });
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('does nothing without a helper (not Windows)', async () => {
    const guard = new MicMuteGuard(marker, null, now, quiet);
    const { lease, unmuted } = await guard.hold();
    expect(unmuted).toBe(false);
    expect(await guard.release(lease)).toEqual({ restored: false });
  });
});
