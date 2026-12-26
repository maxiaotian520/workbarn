#!/usr/bin/env node
/**
 * The check every open-source package, program, repository or skill passes before it is installed:
 *
 *   node vet.mjs npm:<name>[@version] pypi:<name>[==version] cargo:<name>[@version]
 *   node vet.mjs github:<owner>/<repo>[@tag or branch]     source, skill or MCP repository (cloned aside, never run)
 *   node vet.mjs file:<path> [--release <owner>/<repo>@<tag>]   downloaded program, installer or folder
 *   node vet.mjs approve <same name> --words "<what the owner said>"   only after the owner agreed to an "ask"
 *
 * Verdicts: pass (exit 0), ask (exit 3: tell the owner what was found; install only after a yes), block (exit 4).
 * What passed is written to data/platform/supply-chain/ledger.json; the install guard and the nightly audit read it.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { advisoryDetails, advisoryIds, isMalicious } from './osv.mjs';
import { COOLDOWN_DAYS, facts, packageFiles, pythonName, resolveTree } from './registry.mjs';
import { scanFiles } from './rules.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const STATE = process.env.WORKBARN_SUPPLY_CHAIN_DIR || path.join(ROOT, 'data/platform/supply-chain');
const LEDGER = path.join(STATE, 'ledger.json');
const MIN_PROJECT_DAYS = 60;
/** Read by the whole world for this long, unusual but legal code is only noise; malware is on the list by then. */
const SETTLED = { versionDays: 30, projectDays: 365 };
/** The makers of the AI command lines, which already update themselves every day. */
const FIRST_PARTY = /^@(?:anthropic-ai|openai|google)\//;
/** Names that impostors imitate. */
const POPULAR = {
  npm: 'react lodash express axios chalk commander typescript webpack vite eslint prettier dotenv electron zod uuid moment dayjs debug semver glob rimraf yargs jest vitest mocha puppeteer playwright cheerio socket.io mongoose sequelize prisma next nuxt vue svelte angular rxjs redux tailwindcss postcss esbuild rollup babel-core cross-env nodemon ts-node jsonwebtoken bcrypt cors body-parser node-fetch request undici openai langchain discord.js telegraf ethers web3 sharp'.split(
    ' '
  ),
  PyPI: 'requests numpy pandas scipy matplotlib django flask fastapi pydantic sqlalchemy pytest setuptools urllib3 beautifulsoup4 selenium playwright pillow opencv-python torch tensorflow transformers openai anthropic langchain scikit-learn httpx aiohttp boto3 cryptography paramiko pyyaml jinja2 click rich tqdm uvicorn celery redis psycopg2 pymongo python-dateutil colorama litellm huggingface-hub'.split(
    ' '
  ),
  'crates.io':
    'serde tokio reqwest clap rand regex anyhow thiserror tracing hyper axum syn quote libc log chrono uuid rayon itertools futures bytes'.split(
      ' '
    ),
};
const EXIT = { pass: 0, ask: 3, block: 4 };
const ECOSYSTEMS = { npm: 'npm', pypi: 'PyPI', cargo: 'crates.io' };

export const keyOf = ({ ecosystem, name, version }) =>
  `${ecosystem}:${ecosystem === 'PyPI' ? pythonName(name) : name}@${version}`;

export function readLedger() {
  try {
    return JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  } catch {
    return {};
  }
}
/** Adds entries to what is on disk now (another conversation may have written meanwhile). */
export function remember(entries) {
  fs.mkdirSync(STATE, { recursive: true });
  const partial = `${LEDGER}.${process.pid}.tmp`;
  fs.writeFileSync(partial, JSON.stringify({ ...readLedger(), ...entries }, null, 1));
  fs.renameSync(partial, LEDGER);
}

const worst = (levels) => (levels.includes('block') ? 'block' : levels.includes('ask') ? 'ask' : 'pass');
/** True when one typing slip (a letter more, less, other or swapped) turns one name into the other. */
export function oneSlip(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 4) return false;
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  const [restA, restB] = [a.slice(start), b.slice(start)];
  if (restA.slice(1) === restB || restA === restB.slice(1) || restA.slice(1) === restB.slice(1)) return true;
  return restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2);
}
const days = (value) => (value === null ? 'unknown' : value < 1 ? 'under 1' : String(Math.floor(value)));
const place = (item) => `${item.file}:${item.line} ${item.text.slice(0, 140)}`;

const specName = { npm: /^(?:@[^/]+\/)?[^@]+/, PyPI: /^[A-Za-z0-9._-]+/, 'crates.io': /^[^@]+/ };

/** Everything an install of these names brings in. A name that cannot be found because the registry removed it as
 * malware is reported as malware, not as a typing mistake. */
export async function vetNames(ecosystem, specs, options = {}) {
  let packages;
  let cooldown = !specs.every((spec) => FIRST_PARTY.test(spec));
  try {
    try {
      packages = resolveTree[ecosystem](specs, { ...options, cooldown });
    } catch (error) {
      // Somebody asked for exactly a version that is still too young: look at it and say so.
      if (!cooldown || ecosystem === 'crates.io') throw error;
      cooldown = false;
      packages = resolveTree[ecosystem](specs, options);
    }
  } catch (error) {
    const names = specs.map((spec) => specName[ecosystem].exec(spec)?.[0]).filter(Boolean);
    const lists = await advisoryIds(names.map((name) => ({ ecosystem, name })));
    const bad = names.flatMap((name, index) => {
      const ids = lists[index].filter(isMalicious);
      return ids.length
        ? [
            {
              ecosystem,
              name,
              version: 'removed',
              verdict: 'block',
              reasons: [`listed as malicious: ${ids.join(', ')}`],
            },
          ]
        : [];
    });
    if (bad.length) return bad;
    const detail = String(error.stderr || error.message)
      .trim()
      .split('\n')
      .slice(0, 4)
      .join(' ');
    throw new Error(`could not find out what ${specs.join(' ')} installs: ${detail}`);
  }
  // `young`: the real install has to run without the cooldown too, or it would not find these versions.
  return Object.assign(await vetPackages(packages), { young: !cooldown });
}

/** Checks packages. `recheck: false` trusts what passed before without asking the network again. */
export async function vetPackages(packages, { deep = true, recheck = true } = {}) {
  const ledger = readLedger();
  const fresh = [];
  const results = [];
  for (const item of packages) {
    const known = ledger[keyOf(item)];
    if (known) results.push({ ...item, verdict: 'pass', reasons: [], known: true });
    else if (!fresh.some((other) => keyOf(other) === keyOf(item))) fresh.push(item);
  }
  if (!fresh.length && !recheck) return results;
  // The list of malicious packages is asked first and about everything, also about what passed before.
  const ids = await advisoryIds([...fresh, ...results]);
  results.forEach((result, index) => {
    const bad = ids[fresh.length + index].filter(isMalicious);
    if (bad.length) Object.assign(result, { verdict: 'block', reasons: [`listed as malicious: ${bad.join(', ')}`] });
  });
  const queue = fresh.map((item, index) => ({ item, ids: ids[index] }));
  const readAll = deep && fresh.length <= 120;
  // crates.io allows only few questions per second; for a whole foreign lock file the malware list has to do.
  if (fresh.length > 120 && fresh[0].ecosystem === 'crates.io') {
    for (const { item, ids: found } of queue.splice(0)) {
      const bad = found.filter(isMalicious);
      results.push({
        ...item,
        verdict: bad.length ? 'block' : 'pass',
        reasons: bad.length ? [`listed as malicious: ${bad.join(', ')}`] : [],
      });
    }
  }
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift())
        results.push(await judge(next.item, next.ids, readAll));
    })
  );
  return results;
}

async function judge(item, ids, readAll) {
  const bad = ids.filter(isMalicious);
  if (bad.length) return { ...item, verdict: 'block', reasons: [`listed as malicious: ${bad.join(', ')}`] };
  const reasons = [];
  const levels = [];
  const ask = (reason) => {
    levels.push('ask');
    reasons.push(reason);
  };
  let fact;
  try {
    fact = await facts(item);
  } catch (error) {
    return { ...item, verdict: 'ask', reasons: [`could not be checked: ${error.message}`] };
  }
  // Cargo cannot be told to pass over young versions, so its indirect ones count only when the project is young too.
  const carried = item.ecosystem === 'crates.io' && !item.direct && fact.projectAge >= SETTLED.projectDays;
  if ((fact.versionAge === null || fact.versionAge < COOLDOWN_DAYS) && !FIRST_PARTY.test(item.name) && !carried)
    ask(
      `this version is ${days(fact.versionAge)} days old (hijacked versions are usually found within ${COOLDOWN_DAYS} days)`
    );
  if (fact.projectAge === null || fact.projectAge < MIN_PROJECT_DAYS)
    ask(`the whole project is ${days(fact.projectAge)} days old`);
  const settled = fact.versionAge >= SETTLED.versionDays && fact.projectAge >= SETTLED.projectDays;
  const twin = item.direct && !settled && POPULAR[item.ecosystem].find((name) => oneSlip(name, item.name));
  if (twin) ask(`its name is one letter away from the well-known "${twin}"`);
  if (item.source) ask(`does not come from the public registry but from ${item.source}`);
  if (fact.runsOnInstall && !settled) ask('runs its own program while it is installed');
  if (fact.lostProof)
    ask('the version before had a proof of origin, this one has none (happens when an account is stolen)');
  const serious = ids.length
    ? [...(await advisoryDetails(ids)).values()].filter((entry) => !entry.withdrawn && entry.severity === 'CRITICAL')
    : [];
  if (serious.length)
    ask(
      `critical security holes: ${serious.map((entry) => `${entry.id} (fixed in ${entry.fixed[0] ?? '?'})`).join(', ')}`
    );
  if (readAll || item.direct || fact.runsOnInstall) {
    try {
      const files = await packageFiles(fact);
      if (!files && !settled) ask('too big to read automatically');
      for (const found of files ? scanFiles(files) : []) {
        // A published readme may show how to install something; that is not code of the package.
        if (found.rule === 'download-and-run' && /\.(md|txt)$|package\.json$/i.test(found.file)) continue;
        if (found.level === 'ask' && settled) continue;
        levels.push(found.level);
        reasons.push(`${found.why}: ${place(found)}`);
      }
    } catch (error) {
      ask(`its files could not be read: ${error.message}`);
    }
  }
  return { ...item, verdict: worst(levels), reasons };
}

/** A repository or file the owner already agreed to, exactly as it is now. */
export const approved = (result, ledger = readLedger()) =>
  result.verdict === 'ask' && ledger[keyOf(result)] ? { ...result, verdict: 'pass', known: true } : result;

const git = (args, cwd) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 180_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/** Files of a folder as path → content; programs are listed apart. */
function folderFiles(root) {
  const files = new Map();
  const programs = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.name === '.git' || entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(full);
      else if (/\.(exe|dll|msi|node|pyd|sys|scr|com|jar)$/i.test(entry.name)) programs.push(path.relative(root, full));
      else if (fs.statSync(full).size < 12_000_000)
        files.set(path.relative(root, full).replaceAll('\\', '/'), fs.readFileSync(full));
    }
  };
  visit(root);
  return { files, programs };
}

/** Windows Defender on a file or folder, without letting it delete anything. `null` when it is not available. */
export function defender(target) {
  if (process.platform !== 'win32') return null;
  const base = 'C:\\ProgramData\\Microsoft\\Windows Defender\\Platform';
  const newest = fs.existsSync(base) ? fs.readdirSync(base).toSorted().at(-1) : null;
  const program = [
    newest && path.join(base, newest, 'MpCmdRun.exe'),
    'C:\\Program Files\\Windows Defender\\MpCmdRun.exe',
  ].find((file) => file && fs.existsSync(file));
  if (!program) return null;
  try {
    execFileSync(program, ['-Scan', '-ScanType', '3', '-File', target, '-DisableRemediation'], {
      stdio: 'pipe',
      timeout: 600_000,
      windowsHide: true,
    });
    return 'clean';
  } catch (error) {
    return error.status === 2 ? 'threat' : null;
  }
}

async function github(pathname) {
  const token = process.env.GITHUB_TOKEN;
  const response = await fetch(`https://api.github.com/${pathname}`, {
    headers: { 'user-agent': 'supply-chain-check', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${pathname}`);
  return response.json();
}

export async function vetRepository(spec) {
  const [, repository, ref] = /^([\w.-]+\/[\w.-]+)(?:@(.+))?$/.exec(spec) ?? [];
  if (!repository) throw new Error(`write it as github:owner/repo or github:owner/repo@tag, not ${spec}`);
  const levels = [];
  const reasons = [];
  const add = (level, reason) => {
    levels.push(level);
    reasons.push(reason);
  };
  const info = await github(`repos/${repository}`);
  const projectAge = (Date.now() - Date.parse(info.created_at)) / 86_400_000;
  if (projectAge < MIN_PROJECT_DAYS)
    add('ask', `the project is ${days(projectAge)} days old (${info.stargazers_count} stars; stars can be bought)`);
  else if (info.stargazers_count < 50) add('ask', `hardly anyone uses it: ${info.stargazers_count} stars`);
  if (info.full_name.toLowerCase() !== repository.toLowerCase())
    add('ask', `the project now belongs to ${info.full_name}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'workbarn-vet-'));
  let commit;
  try {
    // No checkout filters, hooks or submodules: nothing of the repository runs.
    git(
      [
        'clone',
        '-q',
        '--depth',
        '1',
        '-c',
        'core.hooksPath=',
        '-c',
        'filter.lfs.smudge=',
        '-c',
        'filter.lfs.required=false',
        ...(ref ? ['-b', ref] : []),
        `https://github.com/${repository}`,
        'source',
      ],
      work
    );
    const source = path.join(work, 'source');
    commit = git(['rev-parse', 'HEAD'], source).trim();
    const { files, programs } = folderFiles(source);
    for (const found of scanFiles(files)) add(found.level, `${found.why}: ${place(found)}`);
    if (programs.length) add('ask', `ready-made programs in the source: ${programs.slice(0, 6).join(', ')}`);
    if (defender(source) === 'threat') add('block', 'Windows Defender reports a threat in it');
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
  return { ecosystem: 'github', name: repository, version: commit, verdict: worst(levels), reasons };
}

export async function vetFile(target, release) {
  const full = path.resolve(target);
  const folder = fs.statSync(full).isDirectory();
  const levels = [];
  const reasons = [];
  const add = (level, reason) => {
    levels.push(level);
    reasons.push(reason);
  };
  const scanned = defender(full);
  if (scanned === 'threat') add('block', 'Windows Defender reports a threat in it');
  if (scanned === null) add('ask', 'Windows Defender could not scan it');
  let version;
  if (folder) {
    const { files, programs } = folderFiles(full);
    for (const found of scanFiles(files)) add(found.level, `${found.why}: ${place(found)}`);
    if (programs.length) add('ask', `check its programs one by one: ${programs.slice(0, 8).join(', ')}`);
    const hash = createHash('sha256');
    for (const [name, data] of [...files].toSorted(([a], [b]) => (a < b ? -1 : 1))) hash.update(name).update(data);
    version = hash.digest('hex');
  } else {
    version = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    let official = false;
    if (release) {
      const [repository, tag] = release.split('@');
      const { assets } = await github(`repos/${repository}/releases/tags/${tag}`);
      official = assets.some((asset) => asset.digest === `sha256:${version}`);
      if (!official) add('block', `it is not one of the files published in ${release}`);
    }
    const signature = process.platform === 'win32' ? signer(full) : '';
    if (!signature && !official)
      add('ask', 'no valid signature, and not compared with an official release (use --release owner/repo@tag)');
    else if (signature) reasons.push(`signed by ${signature}`);
  }
  return { ecosystem: 'file', name: path.basename(full), version, verdict: worst(levels), reasons };
}

function signer(file) {
  const script =
    '$s=Get-AuthenticodeSignature -LiteralPath $env:VET_FILE; if($s.Status -eq "Valid"){$s.SignerCertificate.Subject}';
  return execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    env: { ...process.env, VET_FILE: file },
    windowsHide: true,
  }).trim();
}

/** One line per package with something to say, then what to do. */
export function report(results) {
  const verdict = worst(results.map((result) => result.verdict));
  const lines = [];
  for (const result of results.filter((item) => item.verdict !== 'pass')) {
    lines.push(`${result.verdict.toUpperCase()}  ${keyOf(result)}`);
    for (const reason of result.reasons.slice(0, 8)) lines.push(`    - ${reason}`);
  }
  const fresh = results.filter((item) => !item.known).length;
  lines.push(`Checked ${results.length} packages or files (${fresh} new): ${verdict.toUpperCase()}`);
  if (verdict === 'ask')
    lines.push(
      'Not installed. Read the places named above, then tell the owner in plain words what was found and whether you advise it.',
      `Only after the owner says yes: node "${fileURLToPath(import.meta.url)}" approve <name as listed above> [more names] --words "<their words>"`
    );
  if (verdict === 'block')
    lines.push('Not installed. Do not look for a way around this; tell the owner and use something else.');
  return { verdict, text: lines.join('\n') };
}

/** Remembers what passed. */
export function rememberPassed(results, line) {
  const at = new Date().toISOString();
  const passed = results.filter((item) => item.verdict === 'pass' && !item.known).map(keyOf);
  if (line && results.every((item) => item.verdict === 'pass')) passed.push(line);
  if (passed.length) remember(Object.fromEntries(passed.map((key) => [key, { by: 'check', at }])));
}

function approve(args) {
  const at = args.indexOf('--words');
  const words = at >= 0 ? args[at + 1]?.trim() : '';
  const names = at >= 0 ? args.slice(0, at) : args;
  if (!words || !names.length) throw new Error('usage: approve <name> [more names] --words "<what the owner said>"');
  if (names.some((name) => !/^(npm|PyPI|crates\.io|github|file|url):.+@.+$/.test(name)))
    throw new Error('give the names as the check listed them, with the version');
  return names;
}

async function main(args) {
  if (args[0] === 'approve') {
    const names = approve(args.slice(1));
    const packages = names
      .filter((name) => /^(npm|PyPI|crates\.io):/.test(name))
      .map((name) => {
        const [, ecosystem, rest, version] = /^([^:]+):(.+)@([^@]+)$/.exec(name);
        return { ecosystem, name: rest, version };
      });
    const bad = (await advisoryIds(packages)).flatMap((ids) => ids.filter(isMalicious));
    if (bad.length) throw new Error(`listed as malicious (${bad.join(', ')}); this cannot be approved`);
    const words = args[args.indexOf('--words') + 1];
    remember(Object.fromEntries(names.map((name) => [name, { by: 'owner', at: new Date().toISOString(), words }])));
    console.log(`Approved: ${names.join(', ')}`);
    return 0;
  }
  const release = args.includes('--release') ? args[args.indexOf('--release') + 1] : undefined;
  const targets = args.filter((arg, index) => arg !== '--release' && args[index - 1] !== '--release');
  if (!targets.length) throw new Error('nothing to check; see the top of this file');
  const results = [];
  const ledger = readLedger();
  for (const target of targets) {
    const [, kind, rest] = /^(npm|pypi|cargo|github|file):(.+)$/.exec(target) ?? [];
    if (!kind) throw new Error(`${target}: start it with npm:, pypi:, cargo:, github: or file:`);
    if (kind === 'github' || kind === 'file') {
      const result = kind === 'github' ? await vetRepository(rest) : await vetFile(rest, release);
      results.push(approved(result, ledger));
    } else {
      results.push(...(await vetNames(ECOSYSTEMS[kind], [rest])));
    }
  }
  rememberPassed(results);
  const { verdict, text } = report(results);
  console.log(text);
  return EXIT[verdict];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (error) => {
      console.error(`The check did not finish: ${error.message}\nNothing was approved. Do not install it unchecked.`);
      process.exitCode = 3;
    }
  );
