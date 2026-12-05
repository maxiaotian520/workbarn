import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bareHost,
  CertTrustStore,
  isLocalNetworkHost,
  isPrivateIp,
  judgeCertificate,
  shortFingerprint,
} from '@process/services/workbarn/workspace/browser/core/certTrust';

const FINGERPRINT = 'sha256/AAAABBBBCCCCDDDDEEEEFFFF0000111122223333444=';
const publicLookup = async (): Promise<string[]> => ['93.184.216.34'];

describe('local network hosts', () => {
  it('knows private, loopback, link-local and Tailscale addresses', () => {
    for (const address of ['10.0.0.1', '172.16.5.4', '172.31.255.1', '192.168.1.99', '127.0.0.1', '169.254.1.1'])
      expect(isPrivateIp(address)).toBe(true);
    expect(isPrivateIp('100.101.102.103')).toBe(true);
    for (const address of ['::1', 'fd12:3456::1', 'fe80::1', '::ffff:192.168.0.1'])
      expect(isPrivateIp(address)).toBe(true);
    for (const address of ['8.8.8.8', '172.32.0.1', '192.169.0.1', '100.128.0.1', '2001:4860::8888', 'example.com'])
      expect(isPrivateIp(address)).toBe(false);
  });

  it('decides from the name when it can, from DNS otherwise', async () => {
    const lookups: string[] = [];
    const lookup = async (host: string): Promise<string[]> => {
      lookups.push(host);
      if (host === 'fw.company.example') return ['10.1.2.3'];
      if (host === 'mixed.example') return ['10.1.2.3', '93.184.216.34'];
      return ['93.184.216.34'];
    };
    expect(await isLocalNetworkHost('192.168.1.99', lookup)).toBe(true);
    expect(await isLocalNetworkHost('[FE80::1]', lookup)).toBe(true);
    expect(await isLocalNetworkHost('fortigate', lookup)).toBe(true);
    expect(await isLocalNetworkHost('nas.local', lookup)).toBe(true);
    expect(await isLocalNetworkHost('localhost', lookup)).toBe(true);
    expect(await isLocalNetworkHost('8.8.8.8', lookup)).toBe(false);
    expect(lookups).toEqual([]);
    expect(await isLocalNetworkHost('fw.company.example', lookup)).toBe(true);
    expect(await isLocalNetworkHost('mixed.example', lookup)).toBe(false);
    expect(await isLocalNetworkHost('bank.example', lookup)).toBe(false);
  });

  it('treats a name that does not resolve, or resolves too slowly, as not local', async () => {
    expect(
      await isLocalNetworkHost('gone.example', async () => {
        throw new Error('ENOTFOUND');
      })
    ).toBe(false);
    expect(await isLocalNetworkHost('slow.example', () => new Promise(() => undefined), 20)).toBe(false);
  });

  it('normalises host names and shortens fingerprints for people', () => {
    expect(bareHost('[FE80::1]')).toBe('fe80::1');
    expect(bareHost('Router.LAN.')).toBe('router.lan');
    expect(shortFingerprint(FINGERPRINT)).toBe('AAAABBBBCCCCDDDD…');
    expect(shortFingerprint('sha256/short')).toBe('short');
  });
});

describe('trusted certificates', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const tempFile = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cert-trust-'));
    dirs.push(dir);
    return path.join(dir, 'browser', 'trusted-certificates.json');
  };

  it('remembers a host with its certificate, on disk, and forgets it again', () => {
    const file = tempFile();
    const store = new CertTrustStore(file);
    store.add({ host: '192.168.1.99', fingerprint: FINGERPRINT, issuer: 'FortiGate', addedAt: 1 });
    store.add({ host: '192.168.1.99', fingerprint: FINGERPRINT, addedAt: 2 });
    expect(store.has('192.168.1.99', FINGERPRINT)).toBe(true);
    expect(store.has('192.168.1.99', 'sha256/other')).toBe(false);
    expect(store.has('192.168.1.98', FINGERPRINT)).toBe(false);

    const reopened = new CertTrustStore(file);
    expect(reopened.list()).toEqual([{ host: '192.168.1.99', fingerprint: FINGERPRINT, addedAt: 2 }]);
    expect(reopened.remove('192.168.1.99', FINGERPRINT)).toBe(true);
    expect(reopened.remove('192.168.1.99', FINGERPRINT)).toBe(false);
    expect(new CertTrustStore(file).list()).toEqual([]);
  });

  it('starts empty from a missing or broken file', () => {
    const file = tempFile();
    expect(new CertTrustStore(file).list()).toEqual([]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ not json');
    expect(new CertTrustStore(file).list()).toEqual([]);
    fs.writeFileSync(
      file,
      JSON.stringify({ certificates: [{ host: 'x' }, { host: 'a', fingerprint: 'f', addedAt: 3 }] })
    );
    expect(new CertTrustStore(file).list()).toEqual([{ host: 'a', fingerprint: 'f', addedAt: 3 }]);
  });

  it('trusts a remembered certificate, asks about a new one on the local network, refuses the internet', async () => {
    const store = new CertTrustStore();
    const issue = { url: 'https://192.168.1.99:8443/login', fingerprint: FINGERPRINT, isMainFrame: true };
    expect(await judgeCertificate(store, issue, publicLookup)).toBe('ask');
    expect(await judgeCertificate(store, { ...issue, isMainFrame: false }, publicLookup)).toBe('refuse');
    expect(await judgeCertificate(store, { ...issue, url: 'https://bank.example/' }, publicLookup)).toBe('refuse');
    expect(await judgeCertificate(store, { ...issue, fingerprint: '' }, publicLookup)).toBe('refuse');
    expect(await judgeCertificate(store, { ...issue, url: 'not a url' }, publicLookup)).toBe('refuse');
    store.add({ host: '192.168.1.99', fingerprint: FINGERPRINT, addedAt: 1 });
    expect(await judgeCertificate(store, issue, publicLookup)).toBe('trusted');
    expect(await judgeCertificate(store, { ...issue, isMainFrame: false }, publicLookup)).toBe('trusted');
    expect(await judgeCertificate(store, { ...issue, fingerprint: 'sha256/changed' }, publicLookup)).toBe('ask');
  });
});
