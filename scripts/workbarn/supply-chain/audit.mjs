#!/usr/bin/env node
/**
 * Looks again at everything that is installed, also at what came in around the check:
 *
 *   node audit.mjs <platform folder>              nightly (Clean-Leftovers.ps1): all packages, programs, connections
 *   node audit.mjs <platform folder> --baseline   the same, and remembers what is there now as looked at
 *   node audit.mjs <platform folder> --lock       before a build: only the project's lock files
 *
 * A package that was fine when it was installed can be recognised as malicious later. Findings go to
 * data/platform/supply-chain/report.json and, while there are any, into one line of the map that every conversation
 * reads.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { projectPackages } from './guard.mjs';
import { cargoPackages, npmPackages, pythonPackages, unique } from './inventory.mjs';
import { advisoryIds, isMalicious } from './osv.mjs';
import { STATE, defender, keyOf, readLedger, remember, rememberPassed, vetPackages } from './vet.mjs';

export const ALERT = '- **⚠ 安装关卡报警**：';
const SKIP =
  /^(?:\.git|\.updates|\.tmp|\.build-cache|\.private|cache|reports|data|releases|target|out|dist|Lib|Library|pkgs)$/i;
const list = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Package folders, Python environments, lock files and programs below the given folders. */
export function discover(roots, depth = 5) {
  const found = { npm: [], python: [], cargo: [], programs: [] };
  const visit = (dir, left) => {
    const entries = list(dir);
    if (entries.some((entry) => entry.name === 'pyvenv.cfg' || entry.name === 'conda-meta')) {
      found.python.push(dir);
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') found.npm.push(full);
        else if (left && !SKIP.test(entry.name)) visit(full, left - 1);
      } else if (entry.name === 'Cargo.lock') found.cargo.push(full);
      else if (/\.exe$/i.test(entry.name)) found.programs.push(full);
    }
  };
  for (const root of roots) visit(root, depth);
  return found;
}

/** Programs without a valid signature, with their hash; unchanged files are not read again. */
function unsignedPrograms(files, before) {
  const state = {};
  const fresh = [];
  for (const file of files) {
    const { size, mtimeMs } = fs.statSync(file);
    const stamp = `${size}-${Math.round(mtimeMs)}`;
    if (before[file]?.stamp === stamp) state[file] = before[file];
    else {
      state[file] = { stamp, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
      fresh.push(file);
    }
  }
  if (fresh.length && process.platform === 'win32') {
    const script =
      '$input | ForEach-Object { if ((Get-AuthenticodeSignature -LiteralPath $_).Status -eq "Valid") { $_ } }';
    const signed = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `[Console]::InputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8;${script}`],
      { input: fresh.join('\r\n'), encoding: 'utf8', windowsHide: true, maxBuffer: 16_000_000 }
    );
    for (const file of signed.split(/\r?\n/)) if (state[file]) state[file].signed = true;
  }
  return { state, fresh: fresh.filter((file) => !state[file].signed) };
}

/** Connections that fetch their newest version from the internet at every start. */
function floatingConnections(root) {
  const file = path.join(root, 'data/desktop/workbarn/workbarn-backend.db');
  if (!fs.existsSync(file)) return [];
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    return database
      .prepare('SELECT name, transport_config FROM mcp_servers WHERE deleted_at IS NULL AND enabled = 1')
      .all()
      .filter(({ transport_config: config }) => {
        const { command = '', args = [] } = JSON.parse(String(config || '{}'));
        const line = [command, ...args].join(' ');
        return /\b(?:npx|bunx|uvx)\b/.test(line) && !/\S@\d+\.\d+/.test(line);
      })
      .map(({ name }) => String(name));
  } finally {
    database.close();
  }
}

/** The map with the alert as first line of its quick section, or without it when there is nothing to report. */
export function withAlert(map, text) {
  const eol = map.includes('\r\n') ? '\r\n' : '\n';
  const lines = map.split(/\r?\n/).filter((line) => !line.startsWith(ALERT));
  const start = lines.indexOf('## 速查');
  if (text && start >= 0) lines.splice(start + 2, 0, ALERT + text);
  return lines.join(eol);
}

async function nightly(root, baseline) {
  const settings = path.join(STATE, 'places.json');
  const drive = path.dirname(root);
  const roots = fs.existsSync(settings)
    ? JSON.parse(fs.readFileSync(settings, 'utf8')).roots
    : [root, path.join(drive, 'Tools'), path.join(drive, 'Projects')];
  const places = discover([
    ...roots,
    path.join(os.homedir(), 'AppData/Roaming/npm'),
    path.join(os.homedir(), 'AppData/Local/OfficeCLI'),
  ]);
  const packages = unique([
    ...places.npm.flatMap(npmPackages),
    ...places.python.flatMap(pythonPackages),
    ...places.cargo.flatMap(cargoPackages),
  ]).filter((item) => !/^@?workbarn/.test(item.name) && /^\d/.test(item.version));

  const ids = await advisoryIds(packages);
  const alarms = [];
  packages.forEach((item, index) => {
    const bad = ids[index].filter(isMalicious);
    if (bad.length) alarms.push(`${keyOf(item)} 已被列为恶意包（${bad.join('、')}），位置 ${item.places[0]}`);
  });
  const ledger = readLedger();
  const unknown = packages.filter((item) => !ledger[keyOf(item)]);
  const open = [];
  if (baseline)
    remember(
      Object.fromEntries(unknown.map((item) => [keyOf(item), { by: 'baseline', at: new Date().toISOString() }]))
    );
  else if (unknown.length) {
    // Came in around the check, for instance in somebody's own terminal: look at it now.
    const results = await vetPackages(
      unknown.map(({ ecosystem, name, version, where }) => ({ ecosystem, name, version, where }))
    );
    rememberPassed(results);
    for (const result of results)
      if (result.verdict !== 'pass')
        (result.verdict === 'block' ? alarms : open).push(`${keyOf(result)}：${result.reasons[0]}`);
  }

  const programsFile = path.join(STATE, 'programs.json');
  const before = fs.existsSync(programsFile) ? JSON.parse(fs.readFileSync(programsFile, 'utf8')) : {};
  // Programs in the project folders and in resources are what the owner builds; those change all the time.
  const own = [path.join(drive, 'Projects'), path.join(root, 'resources')].map((dir) => dir + path.sep);
  const programs = places.programs.filter((file) => !own.some((dir) => file.startsWith(dir)));
  const { state, fresh } = unsignedPrograms(programs, before);
  for (const file of fresh) {
    if (baseline) continue;
    if (defender(file) === 'threat') alarms.push(`${file}：Windows Defender 报毒`);
    else open.push(`${file}：${before[file] ? '没有签名的程序被换过' : '新出现的没有签名的程序'}`);
  }
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(programsFile, JSON.stringify(state, null, 1));
  const floating = floatingConnections(root);

  const report = {
    at: new Date().toISOString(),
    packages: packages.length,
    programs: programs.length,
    alarms: [...new Set(alarms)],
    open: [...new Set(open)],
    floating,
  };
  fs.writeFileSync(path.join(STATE, 'report.json'), JSON.stringify(report, null, 1));
  const mapFile = path.join(root, 'data/knowledge/map.md');
  if (fs.existsSync(mapFile)) {
    const map = fs.readFileSync(mapFile, 'utf8');
    const text = report.alarms.length
      ? `${report.alarms[0].slice(0, 160)}${report.alarms.length > 1 ? ` 等 ${report.alarms.length} 项` : ''}。先别运行，马上告诉用户｜查：data\\platform\\supply-chain\\report.json`
      : '';
    const next = withAlert(map, text);
    if (next !== map) {
      fs.writeFileSync(`${mapFile}.tmp`, next);
      fs.renameSync(`${mapFile}.tmp`, mapFile);
    }
  }
  console.log(
    `      install check: ${report.packages} packages, ${report.programs} programs; ${report.alarms.length} alarms, ${report.open.length} to look at${floating.length ? `; unpinned connections: ${floating.join(', ')}` : ''}`
  );
  for (const line of report.alarms) console.log(`      ALARM ${line}`);
  return report.alarms.length ? 4 : 0;
}

/** Build gate. A checkout without a ledger (another computer) only asks the list of malicious packages. */
async function lockFiles(root) {
  const ledger = readLedger();
  const locked = [
    projectPackages('npm', root),
    ...['core', 'fleet/agent'].map((dir) => projectPackages('crates.io', path.join(root, dir))),
  ].flatMap((part) => part.locked);
  const unknown = locked.filter((item) => !ledger[keyOf(item)]);
  if (!unknown.length) return 0;
  let bad;
  if (Object.keys(ledger).length) {
    const results = await vetPackages(unknown);
    rememberPassed(results);
    bad = results
      .filter((item) => item.verdict !== 'pass')
      .map((item) => `${item.verdict.toUpperCase()} ${keyOf(item)}: ${item.reasons.join('; ')}`);
  } else {
    const ids = await advisoryIds(unknown);
    bad = unknown.flatMap((item, index) =>
      ids[index].some(isMalicious) ? [`BLOCK ${keyOf(item)}: listed as malicious`] : []
    );
  }
  console.log(`Install check: ${unknown.length} new packages in the lock files, ${bad.length} not cleared`);
  for (const line of bad) console.log(`  ${line}`);
  return bad.length ? 4 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(process.argv[2] ?? '.');
  (process.argv.includes('--lock') ? lockFiles(root) : nightly(root, process.argv.includes('--baseline'))).then(
    (code) => (process.exitCode = code),
    (error) => {
      console.log(`      install check did not finish: ${error.message}`);
      process.exitCode = 1;
    }
  );
}
