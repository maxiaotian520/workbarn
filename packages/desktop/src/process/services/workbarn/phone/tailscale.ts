/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import type { networkInterfaces } from 'node:os';

/** Tailscale hands out IPv4 addresses from 100.64.0.0/10. */
export function isTailscaleAddress(address: string): boolean {
  const match = /^(?:::ffff:)?100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(address);
  return Boolean(match && Number(match[1]) >= 64 && Number(match[1]) <= 127);
}

/**
 * This computer's address on the user's Tailscale network, or ''. The range alone is not enough: other VPNs and some
 * internet providers use it too, and the page must never be offered on their networks.
 */
export function tailscaleAddress(interfaces: ReturnType<typeof networkInterfaces>): string {
  for (const [name, rows] of Object.entries(interfaces)) {
    if (!/^tailscale/i.test(name)) continue;
    const found = rows?.find((row) => row.family === 'IPv4' && !row.internal && isTailscaleAddress(row.address));
    if (found) return found.address;
  }
  return '';
}
