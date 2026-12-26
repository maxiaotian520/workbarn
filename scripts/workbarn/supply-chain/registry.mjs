// Facts about packages that are not installed yet: which versions an install would bring in, how old they are, and
// their files. Nothing here runs code of a package: npm resolves with --ignore-scripts, uv with --no-build.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTarGz, readZip } from './archive.mjs';
import { cargoPackages } from './inventory.mjs';
import { realTool } from './tools.mjs';

const DAY = 86_400_000;
const MAX_ARCHIVE = 60_000_000;

async function get(url, tries = 3) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { 'user-agent': 'supply-chain-check' },
        signal: AbortSignal.timeout(45_000),
      });
      if (response.status === 404) throw Object.assign(new Error(`not found: ${url}`), { missing: true });
      if (!response.ok) throw new Error(`${url} answered ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (error.missing || attempt >= tries) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
    }
  }
}
const getJson = async (url) => JSON.parse((await get(url)).toString('utf8'));
const age = (date) => (date ? (Date.now() - Date.parse(date)) / DAY : null);

function uvEnvironment(cooldown) {
  const { UV_EXCLUDE_NEWER: _own, ...env } = process.env;
  return cooldown ? { ...env, UV_EXCLUDE_NEWER: cooldownDate() } : env;
}
function inTemporaryFolder(work) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-vet-'));
  try {
    return work(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const run = (tool, args, options) => {
  const { file, prefix } = realTool(tool);
  return execFileSync(file, [...prefix, ...args], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 180_000,
    maxBuffer: 64_000_000,
    windowsHide: true,
    ...options,
  });
};

/** Versions younger than this are passed over when nobody asked for them: hijacked ones are found within days. */
export const COOLDOWN_DAYS = 7;
export const cooldownDate = () => new Date(Math.floor(Date.now() / DAY - COOLDOWN_DAYS) * DAY).toISOString();

/** Every package an install of these names would bring in, as `{ ecosystem, name, version, scripts }`. */
export const resolveTree = {
  npm: (specs, { cooldown } = {}) =>
    inTemporaryFolder((dir) => {
      fs.writeFileSync(path.join(dir, 'package.json'), '{"private":true}');
      run(
        'npm',
        [
          'install',
          '--package-lock-only',
          '--ignore-scripts',
          '--no-audit',
          '--no-fund',
          '--legacy-peer-deps',
          `--min-release-age=${cooldown ? COOLDOWN_DAYS : 0}`,
          '--',
          ...specs,
        ],
        { cwd: dir }
      );
      const lock = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
      const direct = new Set(Object.keys(lock.packages[''].dependencies ?? {}));
      return Object.entries(lock.packages)
        .filter(([where]) => where)
        .map(([where, entry]) => {
          const alias = where.split('node_modules/').pop();
          return {
            ecosystem: 'npm',
            name: entry.name ?? alias,
            version: entry.version,
            scripts: Boolean(entry.hasInstallScript),
            // Set when the package does not come from the public registry (git repository, archive on a website).
            source: /^https:\/\/registry\.npmjs\.org\//.test(entry.resolved ?? '') ? undefined : entry.resolved,
            direct: where === `node_modules/${alias}` && direct.has(alias),
          };
        });
    }),
  PyPI: (specs, { python, index = [], cooldown } = {}) =>
    inTemporaryFolder((dir) => {
      const args = [
        'pip',
        'compile',
        '-',
        '--no-build',
        '--no-header',
        '--no-annotate',
        '--no-config',
        ...index.flatMap((url) => ['--extra-index-url', url]),
      ];
      const output = run('uv', [...args, ...(python ? ['--python-version', python] : [])], {
        cwd: dir,
        input: specs.join('\n'),
        env: uvEnvironment(cooldown),
      });
      const wanted = new Set(specs.map((spec) => pythonName(spec.split(/[\s=<>!~[;@]/)[0])));
      return [...output.matchAll(/^([A-Za-z0-9._-]+)==([^\s;]+)/gm)].map(([, name, version]) => ({
        ecosystem: 'PyPI',
        name: pythonName(name),
        version,
        direct: wanted.has(pythonName(name)),
      }));
    }),
  'crates.io': (specs) =>
    inTemporaryFolder((dir) => {
      const lines = specs.map((spec) => {
        const [name, version = '*'] = spec.split('@');
        return `${name} = "${version}"`;
      });
      const wanted = new Set(specs.map((spec) => spec.split('@')[0]));
      fs.writeFileSync(
        path.join(dir, 'Cargo.toml'),
        `[package]\nname = "vet"\nversion = "0.0.0"\nedition = "2021"\n[lib]\npath = "lib.rs"\n[dependencies]\n${lines.join('\n')}\n`
      );
      fs.writeFileSync(path.join(dir, 'lib.rs'), '');
      run('cargo', ['generate-lockfile'], { cwd: dir });
      return cargoPackages(path.join(dir, 'Cargo.lock')).map((entry) => ({
        ...entry,
        source: /^registry\+https:\/\/(?:github\.com\/rust-lang\/crates\.io-index|index\.crates\.io)/.test(entry.source)
          ? undefined
          : entry.source,
        direct: wanted.has(entry.name),
      }));
    }),
};

/** PyPI treats `Foo_Bar`, `foo.bar` and `foo-bar` as one name. */
export const pythonName = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');

/** Age in days of the version and of the whole project, whether installing runs code, and where its archive is. */
export async function facts({ ecosystem, name, version, scripts }) {
  if (ecosystem === 'npm') {
    const info = await getJson(`https://registry.npmjs.org/${name.replace('/', '%2f')}`);
    const entry = info.versions?.[version];
    if (!entry) throw Object.assign(new Error(`${name}@${version} is not in the registry`), { missing: true });
    const order = Object.keys(info.versions)
      .filter((v) => !v.includes('-'))
      .toSorted((a, b) => Date.parse(info.time[a]) - Date.parse(info.time[b]));
    const before = info.versions[order[order.indexOf(version) - 1]];
    return {
      versionAge: age(info.time?.[version]),
      projectAge: age(info.time?.created),
      runsOnInstall: scripts ?? ['preinstall', 'install', 'postinstall'].some((key) => entry.scripts?.[key]),
      // The version before came with a proof of where it was built, this one does not: typical of a stolen account.
      lostProof: Boolean(before?.dist?.attestations && !entry.dist?.attestations),
      archive: entry.dist?.tarball,
      integrity: entry.dist?.integrity,
      size: entry.dist?.unpackedSize ?? 0,
    };
  }
  if (ecosystem === 'PyPI') {
    const info = await getJson(`https://pypi.org/pypi/${name}/json`);
    // Builds for one graphics card (2.9.0+cu128) come from the maker's own index; their age is that of the version.
    const files =
      info.releases?.[version.split('+')[0]] ?? (await getJson(`https://pypi.org/pypi/${name}/${version}/json`)).urls;
    const first = Object.values(info.releases ?? {})
      .flat()
      .map((file) => Date.parse(file.upload_time_iso_8601))
      .toSorted((a, b) => a - b)[0];
    const wheel =
      files.find((file) => /win_amd64\.whl$/.test(file.filename)) ??
      files.find((file) => file.packagetype === 'bdist_wheel' && /-any\.whl$/.test(file.filename)) ??
      files.find((file) => file.packagetype === 'bdist_wheel');
    return {
      versionAge: age(files.map((file) => file.upload_time_iso_8601).toSorted()[0]),
      projectAge: first ? (Date.now() - first) / DAY : null,
      runsOnInstall: !wheel,
      archive: (wheel ?? files[0])?.url,
      size: (wheel ?? files[0])?.size ?? 0,
    };
  }
  const info = await getJson(`https://crates.io/api/v1/crates/${name}`);
  const entry = info.versions.find((item) => item.num === version);
  return {
    versionAge: age(entry?.created_at),
    projectAge: age(info.crate?.created_at),
    runsOnInstall: false,
    archive: `https://static.crates.io/crates/${name}/${name}-${version}.crate`,
    size: entry?.crate_size ?? 0,
  };
}

/** The files of a package archive, unpacked in memory; `null` when it is too big to read. */
export async function packageFiles(fact) {
  if (!fact.archive || fact.size > MAX_ARCHIVE) return null;
  const data = await get(fact.archive);
  return /\.(whl|zip)$/.test(fact.archive) ? readZip(data) : readTarGz(data);
}
