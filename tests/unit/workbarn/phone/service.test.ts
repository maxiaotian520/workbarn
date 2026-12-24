import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhoneRemoteService, type PhoneRemoteDeps } from '@process/services/workbarn/phone';

let folder: string;
let stored: boolean;
let address: string;
let service: PhoneRemoteService;
const make = (extra: Partial<PhoneRemoteDeps> = {}): PhoneRemoteService =>
  new PhoneRemoteService({
    devicesFile: path.join(folder, 'devices.json'),
    staticDir: folder,
    backendPort: () => 0,
    projectName: () => '',
    prepare: async (_endpoint, body) => body,
    task: () => null,
    stopFollowing: () => {},
    t: (key) => key,
    language: () => 'en-US',
    enabled: { get: async () => stored, set: async (value) => void (stored = value) },
    onPaired: () => {},
    address: () => address,
    port: 0,
    ...extra,
  });

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'phone-service-'));
  stored = false;
  address = '127.0.0.1';
  service = make();
});
afterEach(async () => {
  vi.useRealTimers();
  await service.stop();
  rmSync(folder, { recursive: true, force: true });
});

describe('PhoneRemoteService', () => {
  it('stays off until it is switched on, and closes when switched off', async () => {
    await service.start();
    expect(service.status()).toEqual({ enabled: false, url: '', devices: [] });
    expect(() => service.pairing()).toThrow();
    const { url } = await service.setEnabled(true);
    expect(stored).toBe(true);
    expect((await fetch(`${url}/api/session`)).status).toBe(401);
    expect(service.pairing().url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#pair=[\w-]{43}$/);
    expect(await service.setEnabled(false)).toEqual({ enabled: false, url: '', devices: [] });
    await expect(fetch(`${url}/api/session`)).rejects.toThrow();
  });

  it('listens nowhere without Tailscale, and starts once it is there', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    address = '';
    stored = true;
    await service.start();
    expect(service.status()).toMatchObject({ enabled: true, url: '', problem: 'noTailscale' });
    address = '127.0.0.1';
    vi.advanceTimersByTime(20_000);
    await vi.waitFor(() => expect(service.status().url).not.toBe(''));
    expect(service.status().problem).toBeUndefined();
  });

  it('says when the port is taken', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const other = http.createServer();
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    service = make({ port: (other.address() as AddressInfo).port });
    expect(await service.setEnabled(true)).toMatchObject({ url: '', problem: 'portBusy' });
    await new Promise((resolve) => other.close(resolve));
  });
});
