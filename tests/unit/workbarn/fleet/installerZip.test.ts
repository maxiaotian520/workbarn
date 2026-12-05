import {
  buildZip,
  crc32,
  localDateStamp,
  nextInstallerZipName,
  writeInstallerZip,
} from '@process/services/workbarn/fleet/installerZip';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import { afterEach, describe, expect, it } from 'vitest';

const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'fleetzip-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Unzip with an independent reader, returning name -> contents. */
function unzip(buf: Buffer): Promise<Record<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      const out: Record<string, Buffer> = {};
      zip.on('entry', (entry) => {
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) return reject(e);
          const parts: Buffer[] = [];
          stream.on('data', (c: Buffer) => parts.push(c));
          stream.on('end', () => {
            out[entry.fileName] = Buffer.concat(parts);
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve(out));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

describe('fleet installer zip', () => {
  const day = new Date(2026, 10, 11, 16, 31, 14); // 2026-11-11 local

  it('names packages by local date, numbering later ones on the same day', () => {
    const dir = tempDir();
    expect(localDateStamp(day)).toBe('2026-11-11');
    expect(nextInstallerZipName(dir, day)).toBe('FleetInstaller-2026-11-11.zip');
    writeFileSync(path.join(dir, 'FleetInstaller-2026-11-11.zip'), '');
    expect(nextInstallerZipName(dir, day)).toBe('FleetInstaller-2026-11-11 (2).zip');
    writeFileSync(path.join(dir, 'FleetInstaller-2026-11-11 (2).zip'), '');
    expect(nextInstallerZipName(dir, day)).toBe('FleetInstaller-2026-11-11 (3).zip');
    // A new day starts again without a number.
    expect(nextInstallerZipName(dir, new Date(2026, 10, 12, 9, 0, 0))).toBe('FleetInstaller-2026-11-12.zip');
  });

  it('computes standard CRC-32', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('builds a zip any standard reader opens, with stored and deflated entries intact', async () => {
    const exe = Buffer.concat([Buffer.alloc(5000, 7), Buffer.from('__FLEET_CFG_v1__{"a":1}')]);
    const msi = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 31) % 251));
    const readme = Buffer.from('先解压，再双击 fleet-agent.exe', 'utf8');
    const files = await unzip(
      buildZip(
        [
          { name: 'fleet-agent.exe', data: exe },
          { name: 'README.txt', data: readme },
          { name: 'tailscale.msi', data: msi, store: true },
        ],
        day
      )
    );
    expect(Object.keys(files).toSorted()).toEqual(['README.txt', 'fleet-agent.exe', 'tailscale.msi']);
    expect(files['fleet-agent.exe'].equals(exe)).toBe(true);
    expect(files['tailscale.msi'].equals(msi)).toBe(true);
    expect(files['README.txt'].toString('utf8')).toBe('先解压，再双击 fleet-agent.exe');
  });

  it('writes a new file per call and leaves no partial file behind', () => {
    const dir = path.join(tempDir(), 'installers');
    const a = writeInstallerZip(dir, [{ name: 'x.txt', data: Buffer.from('1') }], day);
    const b = writeInstallerZip(dir, [{ name: 'x.txt', data: Buffer.from('2') }], day);
    expect(path.basename(a)).toBe('FleetInstaller-2026-11-11.zip');
    expect(path.basename(b)).toBe('FleetInstaller-2026-11-11 (2).zip');
    expect(readdirSync(dir).toSorted()).toEqual(['FleetInstaller-2026-11-11 (2).zip', 'FleetInstaller-2026-11-11.zip']);
  });
});
