/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { execFile } from 'node:child_process';
import os from 'node:os';

/**
 * How busy the machine is, for starting another agent in parallel: CPU from two samples of the cores' times (Windows
 * has no load average), GPU from `nvidia-smi` when the machine has one. Both are best effort: unknown is not busy.
 */

/** Above this share of CPU or GPU in use, a parallel agent waits instead (the running one would slow down). */
export const BUSY_PERCENT = 85;
const CPU_SAMPLE_MS = 400;
const GPU_TIMEOUT_MS = 3000;
const GPU_CACHE_MS = 15_000;

type CpuTimes = { idle: number; total: number };

const cpuTimes = (): CpuTimes =>
  os.cpus().reduce(
    (sum, cpu) => {
      const { user, nice, sys, idle, irq } = cpu.times;
      return { idle: sum.idle + idle, total: sum.total + user + nice + sys + idle + irq };
    },
    { idle: 0, total: 0 }
  );

/** Share of all cores in use over a short sample (0–100), or null when it cannot be measured. */
export async function cpuBusyPercent(sampleMs = CPU_SAMPLE_MS): Promise<number | null> {
  const before = cpuTimes();
  await new Promise((resolve) => setTimeout(resolve, sampleMs));
  const after = cpuTimes();
  const total = after.total - before.total;
  if (total <= 0) return null;
  return Math.round(100 * (1 - (after.idle - before.idle) / total));
}

/** Reads one `nvidia-smi` CSV line per GPU: utilization %, memory used and total (MiB). */
export function parseGpuLines(output: string): number | null {
  const loads = output
    .split(/\r?\n/)
    .map((line) => line.split(',').map((cell) => Number(cell.trim())))
    .filter((cells) => cells.length >= 3 && cells.every((cell) => Number.isFinite(cell)))
    .map(([utilization, used, total]) => Math.max(utilization, total > 0 ? (100 * used) / total : 0));
  return loads.length ? Math.round(Math.max(...loads)) : null;
}

let gpuCache: { at: number; value: number | null } | null = null;

/** The busiest GPU's utilization or memory use (0–100), or null without an NVIDIA GPU (cached 15 s). */
export async function gpuBusyPercent(now = Date.now()): Promise<number | null> {
  if (gpuCache && now - gpuCache.at < GPU_CACHE_MS) return gpuCache.value;
  const value = await new Promise<number | null>((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
      { timeout: GPU_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => resolve(error ? null : parseGpuLines(String(stdout)))
    );
  });
  gpuCache = { at: now, value };
  return value;
}
