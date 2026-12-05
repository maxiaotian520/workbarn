/**
 * Self-signed certificates of devices on the local network (firewalls, routers, NAS, printers).
 *
 * Chromium refuses a page whose certificate it cannot verify, and the in-app browser has no "proceed anyway". For a
 * device on the local network the user may trust its own certificate: the browser asks them once (never an agent),
 * and the pair "host + certificate fingerprint" is remembered here. A new certificate on the same host is asked about
 * again. Sites on the internet with a bad certificate stay refused.
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promises as dns } from 'node:dns';

/** In the browser's data folder. */
export const CERT_TRUST_FILE = 'trusted-certificates.json';

export type TrustedCertificate = {
  /** Host name without port, lower case (what Chromium's verifier is given). */
  host: string;
  /** Electron's fingerprint of the certificate, e.g. `sha256/AbC…=`. */
  fingerprint: string;
  issuer?: string;
  addedAt: number;
};

/** What the browser does with a certificate error. */
export type CertificateVerdict = 'trusted' | 'ask' | 'refuse';

export type CertificateIssue = {
  url: string;
  fingerprint: string;
  issuer?: string;
  /** Only the page itself is asked about; a frame or a resource of an untrusted device is just refused. */
  isMainFrame: boolean;
};

/** Addresses of a host name; tests pass their own. */
export type HostLookup = (host: string) => Promise<string[]>;

/** Names that only exist inside a network. */
const LOCAL_SUFFIXES = ['.local', '.lan', '.home', '.home.arpa', '.internal', '.localdomain', '.intranet', '.corp'];
const LOOKUP_TIMEOUT_MS = 3000;
const SHORT_FINGERPRINT = 16;

/** `[FE80::1]` → `fe80::1`, `Router.LAN.` → `router.lan`. */
export function bareHost(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
}

/** Loopback, private, link-local and carrier-grade NAT (Tailscale) addresses. */
export function isPrivateIp(address: string): boolean {
  const kind = net.isIP(address);
  if (kind === 4) {
    const [a, b] = address.split('.').map(Number);
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (kind === 6) {
    const lower = address.toLowerCase();
    if (lower === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateIp(mapped[1]);
    const first = Number.parseInt(lower.split(':')[0] || '0', 16);
    // fc00::/7 unique local, fe80::/10 link-local.
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
  }
  return false;
}

/** The answer the name alone gives; `undefined` when only DNS can tell. */
export function localByName(host: string): boolean | undefined {
  if (net.isIP(host)) return isPrivateIp(host);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  // A single-label name (`fortigate`) is resolved through the network's own search domain.
  if (!host.includes('.')) return true;
  if (LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  return undefined;
}

const systemLookup: HostLookup = async (host) => (await dns.lookup(host, { all: true })).map((entry) => entry.address);

/** True when every address of the host is on the local network. A name that does not resolve is not. */
export async function isLocalNetworkHost(
  hostname: string,
  lookup: HostLookup = systemLookup,
  timeoutMs = LOOKUP_TIMEOUT_MS
): Promise<boolean> {
  const host = bareHost(hostname);
  if (!host) return false;
  const known = localByName(host);
  if (known !== undefined) return known;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const addresses = await Promise.race([
      lookup(host),
      new Promise<string[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs);
      }),
    ]);
    return addresses.length > 0 && addresses.every(isPrivateIp);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** `sha256/AbCdEf…` → `AbCdEfGh12345678…` for showing to a person. */
export function shortFingerprint(fingerprint: string): string {
  const value = fingerprint.replace(/^sha256\//i, '');
  return value.length > SHORT_FINGERPRINT ? `${value.slice(0, SHORT_FINGERPRINT)}…` : value;
}

const isEntry = (value: unknown): value is TrustedCertificate => {
  const entry = value as Partial<TrustedCertificate> | null;
  return (
    !!entry &&
    typeof entry.host === 'string' &&
    !!entry.host &&
    typeof entry.fingerprint === 'string' &&
    !!entry.fingerprint &&
    typeof entry.addedAt === 'number'
  );
};

/** The certificates the user trusted. Without a file it only remembers until the app closes (tests). */
export class CertTrustStore {
  private entries: TrustedCertificate[];

  constructor(private readonly file?: string) {
    this.entries = this.read();
  }

  private read(): TrustedCertificate[] {
    if (!this.file) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { certificates?: unknown };
      return Array.isArray(raw.certificates) ? raw.certificates.filter(isEntry) : [];
    } catch {
      return [];
    }
  }

  private write(): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ certificates: this.entries }, null, 2));
    fs.renameSync(temporary, this.file);
  }

  list(): TrustedCertificate[] {
    return this.entries.map((entry) => ({ ...entry })).toSorted((a, b) => b.addedAt - a.addedAt);
  }

  has(hostname: string, fingerprint: string): boolean {
    const host = bareHost(hostname);
    return this.entries.some((entry) => entry.host === host && entry.fingerprint === fingerprint);
  }

  add(entry: TrustedCertificate): void {
    const host = bareHost(entry.host);
    this.entries = [
      ...this.entries.filter((other) => !(other.host === host && other.fingerprint === entry.fingerprint)),
      { ...entry, host },
    ];
    this.write();
  }

  remove(hostname: string, fingerprint: string): boolean {
    const host = bareHost(hostname);
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => !(entry.host === host && entry.fingerprint === fingerprint));
    if (this.entries.length === before) return false;
    this.write();
    return true;
  }
}

/** Trusted already, worth asking the user about, or refused. */
export async function judgeCertificate(
  store: CertTrustStore,
  issue: CertificateIssue,
  lookup?: HostLookup
): Promise<CertificateVerdict> {
  let host: string;
  try {
    const url = new URL(issue.url);
    if (url.protocol !== 'https:') return 'refuse';
    host = bareHost(url.hostname);
  } catch {
    return 'refuse';
  }
  if (!issue.fingerprint) return 'refuse';
  if (store.has(host, issue.fingerprint)) return 'trusted';
  if (!issue.isMainFrame) return 'refuse';
  return (await isLocalNetworkHost(host, lookup)) ? 'ask' : 'refuse';
}
