/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { app } from 'electron';
import { execFile, execFileSync } from 'node:child_process';

/**
 * Discrete graphics card first, on Windows laptops with an integrated GPU and an NVIDIA card. Windows gives a program
 * the integrated GPU unless it asks for the other one. Workbarn asks for its own window, and sets the NVIDIA driver's
 * per-process choice (the one behind "Run with graphics processor") for every program it starts: agents, connections,
 * registered apps, speech. When the card is short of memory nothing is asked, and Windows picks the integrated GPU.
 */

/** Less free memory than this on every NVIDIA card counts as full. */
export const MIN_FREE_MIB = 1536;
const DRIVER_CHOICE = 'SHIM_MCCOMPAT';
const DISCRETE = '0x800000001';
const QUERY = ['--query-gpu=memory.free', '--format=csv,noheader,nounits'];
const TIMEOUT_MS = 2000;

/** The most free memory on one card (MiB) in `nvidia-smi` output, or null when it lists no card. */
export function parseFreeMemory(output: string): number | null {
  const free = output
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map(Number)
    .filter(Number.isFinite);
  return free.length ? Math.max(...free) : null;
}

/** Sets or clears the driver choice in `env`; true when the discrete card is to be used. */
export function choose(free: number | null, env: NodeJS.ProcessEnv): boolean {
  const discrete = free !== null && free >= MIN_FREE_MIB;
  if (discrete) env[DRIVER_CHOICE] = DISCRETE;
  // Also clears a value inherited from the Workbarn that started this one.
  else if (env[DRIVER_CHOICE] === DISCRETE) delete env[DRIVER_CHOICE];
  return discrete;
}

/** Must run before the app is ready: picks the card for Workbarn's window and for the programs it starts. */
export function applyGpuPreference(): void {
  if (process.platform !== 'win32') return;
  let free: number | null = null;
  try {
    free = parseFreeMemory(
      execFileSync('nvidia-smi', QUERY, {
        encoding: 'utf8',
        timeout: TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    );
  } catch {
    /* No NVIDIA card or driver: Windows chooses. */
  }
  const discrete = choose(free, process.env);
  if (discrete) app.commandLine.appendSwitch('force_high_performance_gpu');
  console.log(`[GPU] ${discrete ? 'discrete card' : 'chosen by Windows'} (free NVIDIA memory: ${free ?? 'none'} MiB)`);
}

/** The environment for a program started now: asks again, as the card may have filled up or emptied since startup. */
export async function gpuEnvironment(): Promise<NodeJS.ProcessEnv> {
  const env = { ...process.env };
  if (process.platform !== 'win32') return env;
  const free = await new Promise<number | null>((resolve) => {
    execFile('nvidia-smi', QUERY, { timeout: TIMEOUT_MS, windowsHide: true }, (error, stdout) =>
      resolve(error ? null : parseFreeMemory(String(stdout)))
    );
  });
  choose(free, env);
  return env;
}
