import { beforeEach, describe, expect, it, vi } from 'vitest';

const appendSwitch = vi.fn();
const execFileSync = vi.fn();
const execFile = vi.fn();
vi.mock('electron', () => ({ app: { commandLine: { appendSwitch: (...args: unknown[]) => appendSwitch(...args) } } }));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  const mocked = {
    ...actual,
    execFileSync: (...args: unknown[]) => execFileSync(...args),
    execFile: (...args: unknown[]) => execFile(...args),
  };
  return { ...mocked, default: mocked };
});

import {
  applyGpuPreference,
  choose,
  gpuEnvironment,
  MIN_FREE_MIB,
  parseFreeMemory,
} from '@/process/utils/gpu/gpuPreference';

const DISCRETE = '0x800000001';

describe('gpuPreference', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('SHIM_MCCOMPAT', undefined);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    appendSwitch.mockReset();
    execFileSync.mockReset();
    execFile.mockReset();
  });

  it('reads the card with the most free memory and ignores anything else', () => {
    expect(parseFreeMemory('6626\r\n')).toBe(6626);
    expect(parseFreeMemory('300\n7000\n')).toBe(7000);
    expect(parseFreeMemory('No devices were found\n')).toBeNull();
    expect(parseFreeMemory('')).toBeNull();
  });

  it('asks for the discrete card for the window and for started programs', () => {
    execFileSync.mockReturnValue('6626\n');
    applyGpuPreference();
    expect(appendSwitch).toHaveBeenCalledWith('force_high_performance_gpu');
    expect(process.env.SHIM_MCCOMPAT).toBe(DISCRETE);
  });

  it('leaves the choice to Windows when the card is full, also after a restart that inherited the choice', () => {
    vi.stubEnv('SHIM_MCCOMPAT', DISCRETE);
    execFileSync.mockReturnValue(`${MIN_FREE_MIB - 1}\n`);
    applyGpuPreference();
    expect(appendSwitch).not.toHaveBeenCalled();
    expect(process.env.SHIM_MCCOMPAT).toBeUndefined();
  });

  it('starts normally without an NVIDIA card', () => {
    execFileSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(() => applyGpuPreference()).not.toThrow();
    expect(appendSwitch).not.toHaveBeenCalled();
    expect(process.env.SHIM_MCCOMPAT).toBeUndefined();
  });

  it('does nothing on other systems', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    applyGpuPreference();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(appendSwitch).not.toHaveBeenCalled();
  });

  it('keeps a choice the user made for the driver', () => {
    const env = { SHIM_MCCOMPAT: '0x800000000' };
    expect(choose(null, env)).toBe(false);
    expect(env.SHIM_MCCOMPAT).toBe('0x800000000');
  });

  it('asks again for each program started later, without changing its own environment', async () => {
    vi.stubEnv('SHIM_MCCOMPAT', DISCRETE);
    const answer = (free: string) =>
      execFile.mockImplementationOnce((_file, _args, _options, done: (error: null, out: string) => void) =>
        done(null, free)
      );
    answer('200\n');
    expect((await gpuEnvironment()).SHIM_MCCOMPAT).toBeUndefined();
    answer('5000\n');
    expect((await gpuEnvironment()).SHIM_MCCOMPAT).toBe(DISCRETE);
    expect(process.env.SHIM_MCCOMPAT).toBe(DISCRETE);
  });
});
