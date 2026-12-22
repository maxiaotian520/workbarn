/**
 * The weekly look at the whole platform folder, run by Clean-Leftovers.ps1 after its weekly clean-up:
 *
 *   node scripts/workbarn/weekly-scan.mjs <platform folder>
 *
 * It deletes nothing. It writes data/platform/weekly-scan/<date>.md (in the owner's language) with what was cleaned,
 * how the source and the data grew since the last scan, source files nothing uses, and leftovers only the owner can
 * judge. Numbers for the next comparison go to history.json next to it.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? '.');
const outDir = path.join(root, 'data/platform/weekly-scan');
const KEEP_REPORTS = 26;
const CODE = /\.(ts|tsx|mts|cts|js|mjs|cjs|jsx|rs|css|ps1|py|sh)$/;
const now = new Date();
const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
};
const list = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};
const git = (...args) => {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
};

/** Bytes in a folder; links are not followed. */
function sizeOf(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of list(current)) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        try {
          total += fs.lstatSync(full).size;
        } catch {
          // Gone in the meantime.
        }
      }
    }
  }
  return total;
}

/** Tracked and new source files (what .gitignore hides is not source), with their text. */
function readSource() {
  const names = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0');
  const files = new Map();
  for (const name of new Set(names)) {
    if (!CODE.test(name)) continue;
    try {
      files.set(name, fs.readFileSync(path.join(root, name), 'utf8'));
    } catch {
      // Deleted but not committed yet.
    }
  }
  return files;
}

const isTest = (name) => /(^|\/)(tests?|__tests__)\/|\.(test|spec|bench)\.[a-z]+$/.test(name);

function countLines(files) {
  const areas = {};
  for (const [name, text] of files) {
    const area = isTest(name) ? 'tests' : name.includes('/') ? name.split('/')[0] : '(root)';
    areas[area] ??= { files: 0, lines: 0 };
    areas[area].files += 1;
    areas[area].lines += text.split('\n').length;
  }
  return areas;
}

/** Desktop source files no other file imports or names. A hint, not a verdict: some are loaded in unusual ways. */
function findUnused(files) {
  const base = 'packages/desktop/src/';
  const aliases = [
    ['@process/', `${base}process/`],
    ['@renderer/', `${base}renderer/`],
    ['@worker/', `${base}process/worker/`],
    ['@/', base],
  ];
  const resolve = (from, spec) => {
    const alias = aliases.find(([prefix]) => spec.startsWith(prefix));
    if (!alias && !spec.startsWith('.')) return null;
    const target = alias ? alias[1] + spec.slice(alias[0].length) : path.posix.join(path.posix.dirname(from), spec);
    const bare = target.replace(/[?#].*$/, '');
    const stem = bare.replace(/\.(js|mjs|cjs|jsx)$/, '');
    const guesses = [
      bare,
      `${stem}.ts`,
      `${stem}.tsx`,
      `${bare}.ts`,
      `${bare}.tsx`,
      `${bare}/index.ts`,
      `${bare}/index.tsx`,
    ];
    return guesses.find((name) => files.has(name)) ?? null;
  };
  const usedByCode = new Set();
  const usedByTests = new Set();
  const globbed = [];
  let mentions = '';
  for (const [name, text] of files) {
    const used = isTest(name) ? usedByTests : usedByCode;
    for (const match of text.matchAll(
      /(?:\bfrom|\bimport|\brequire|\bimport\.meta\.resolve|\bnew URL|\b(?:vi|jest)\.\w+)\s*\(?\s*(['"`])([^'"`\n]+)\1/g
    )) {
      const target = resolve(name, match[2]);
      if (target && target !== name) used.add(target);
    }
    if (text.includes('import.meta.glob')) globbed.push(`${path.posix.dirname(name)}/`);
    // Build configuration and scripts name their entry files as plain text.
    if (!name.startsWith(base) && !isTest(name)) mentions += `${text}\n`;
  }
  for (const name of git('ls-files', '-z', '--', '*.html', '*.json', '*.yml', '*.yaml').split('\0')) {
    if (!name || name.endsWith('lock.json') || /(^|\/)locales\//.test(name)) continue;
    try {
      mentions += `${fs.readFileSync(path.join(root, name), 'utf8')}\n`;
    } catch {
      // Not on disk.
    }
  }
  const nowhere = [];
  const testsOnly = [];
  for (const name of files.keys()) {
    if (!name.startsWith(base) || !/\.tsx?$/.test(name) || name.endsWith('.d.ts') || isTest(name)) continue;
    if (usedByCode.has(name) || globbed.some((dir) => name.startsWith(dir))) continue;
    const short = name.slice(base.length).replace(/\.tsx?$/, '');
    // Build files often name an entry by its last folder and file only (`improvement/worker.ts`).
    if (mentions.includes(short) || mentions.includes(short.split('/').slice(-2).join('/'))) continue;
    (usedByTests.has(name) ? testsOnly : nowhere).push(name);
  }
  return { nowhere: nowhere.toSorted(), testsOnly: testsOnly.toSorted() };
}

/** Source files with the same content, 40 lines or more. */
function findCopies(files) {
  const byHash = new Map();
  for (const [name, text] of files) {
    // Every language has the same index file on purpose.
    if (text.split('\n').length < 40 || name.includes('/locales/')) continue;
    const hash = createHash('sha1').update(text.replace(/\r\n/g, '\n')).digest('hex');
    byHash.set(hash, [...(byHash.get(hash) ?? []), name]);
  }
  return [...byHash.values()].filter((names) => names.length > 1);
}

function measureAreas() {
  const areas = {};
  for (const entry of list(path.join(root, 'data')))
    if (entry.isDirectory()) areas[`data/${entry.name}`] = sizeOf(path.join(root, 'data', entry.name));
  for (const name of [
    'releases',
    '.git',
    '.private',
    '.tmp',
    '.updates',
    '.build-cache',
    'reports',
    'out',
    'core/target',
    'fleet',
  ]) {
    if (fs.existsSync(path.join(root, name))) areas[name] = sizeOf(path.join(root, name));
  }
  return areas;
}

/** Things the clean-up leaves alone on purpose, because only the owner knows whether they still matter. */
function findUndecided() {
  const found = [];
  const old = (full, days) => {
    try {
      return now - fs.statSync(full).mtimeMs > days * 864e5;
    } catch {
      return false;
    }
  };
  const mb = (full) => `${Math.round(sizeOf(full) / 1048576)} MB`;
  for (const worktree of git('worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .slice(1)) {
    const full = worktree.slice(9);
    found.push(`工作副本 \`${path.relative(root, full).replaceAll('\\', '/')}\`（${mb(full)}）`);
  }
  for (const branch of git('branch', '--no-merged', 'main', '--format=%(refname:short) %(committerdate:short)')
    .split('\n')
    .filter(Boolean)) {
    const [name, date] = branch.split(' ');
    found.push(`没并进主线的本地分支 \`${name}\`（最后提交 ${date}）`);
  }
  for (const entry of list(path.join(root, '.private'))) {
    const full = path.join(root, '.private', entry.name);
    if (entry.isDirectory() && entry.name !== 'rewrite' && old(full, 7))
      found.push(`\`.private/${entry.name}\`（${mb(full)}，一周没动过）`);
  }
  const runs = new Set((readJson(path.join(root, 'data/platform/updates.json'), {}).runs ?? []).map((run) => run.id));
  for (const entry of list(path.join(root, 'data/backups'))) {
    const full = path.join(root, 'data/backups', entry.name);
    if (entry.isDirectory() && !runs.has(entry.name))
      found.push(`手动备份 \`data/backups/${entry.name}\`（${mb(full)}）`);
  }
  return found;
}

const NAMES = {
  'unregistered release': '没登记的旧版本',
  'old install backup': '旧的安装备份',
  'install rehearsal': '安装演练副本',
  'test folder': '测试目录',
  'validation profile': '界面验收副本',
  'build worktree': '编译用的工作副本',
  'build scripts': '编译脚本和日志',
  'finished task': '用完的计划任务',
  'build temp file': '编译临时文件',
  'backend debug output': '后端调试编译结果',
  'temporary file': '临时目录里的旧文件',
  'test profile': '测试用的应用副本',
};
const AREAS = {
  packages: '桌面界面',
  core: '后端',
  tests: '测试',
  connectors: '连接程序',
  fleet: '舰队',
  scripts: '脚本',
  tools: '工具',
};
const gb = (bytes) =>
  bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GB` : `${Math.round(bytes / 1048576)} MB`;
const signed = (value, text) => (value === 0 ? '没变' : `${value > 0 ? '+' : '−'}${text(Math.abs(value))}`);

const historyFile = path.join(outDir, 'history.json');
const history = readJson(historyFile, []).filter((entry) => entry.date !== today);
const before = history.at(-1);
const cleaned = readJson(path.join(root, 'data/platform/weekly-clean.json'), { items: [], lines: [] });
const pointer = readJson(path.join(root, 'current-release.json'), {});
const keep = readJson(path.join(root, 'data/platform/release-retention.json'), {}).keep;

const files = readSource();
const source = countLines(files);
const sizes = measureAreas();
const unused = findUnused(files);
const copies = findCopies(files);
const undecided = findUndecided();
const releases = list(path.join(root, 'releases'))
  .filter((entry) => entry.isDirectory() && entry.name !== 'installers')
  .map((entry) => entry.name);

const lines = [`# 每周扫描 ${today}`, ''];
lines.push(before ? `和上次（${before.date}）比较。` : '第一次扫描，下次开始有对比。', '');

lines.push('## 清掉了什么', '');
const items = [cleaned.items ?? []].flat();
if (items.length)
  for (const item of items) lines.push(`- ${NAMES[item.what] ?? item.what}：${item.count} 个，${gb(item.bytes)}`);
else lines.push('- 没有要清的');
lines.push('', `硬盘还剩 ${cleaned.freeGB ?? '?'} GB。`, '');

lines.push('## 版本', '');
const running = pointer.path ? path.win32.basename(pointer.path) : '';
lines.push(`规则：正在用的 1 个，加之前的 ${keep ? keep - 1 : '?'} 个。现在有 ${releases.length} 个：`, '');
for (const name of releases) lines.push(`- \`${name}\`${name === running ? '（正在用）' : ''}`);
lines.push('');

const total = (areas) => Object.values(areas).reduce((sum, area) => sum + area.lines, 0);
lines.push('## 源码', '', '| 部分 | 文件 | 行数 | 比上次 |', '|---|---:|---:|---:|');
for (const [name, area] of Object.entries(source).toSorted((a, b) => b[1].lines - a[1].lines)) {
  const change = before
    ? signed(area.lines - (before.source[name]?.lines ?? 0), (n) => n.toLocaleString('en-US'))
    : '—';
  lines.push(`| ${AREAS[name] ?? name} | ${area.files} | ${area.lines.toLocaleString('en-US')} | ${change} |`);
}
lines.push(
  `| **合计** | | ${total(source).toLocaleString('en-US')} | ${before ? signed(total(source) - total(before.source), (n) => n.toLocaleString('en-US')) : '—'} |`,
  ''
);

lines.push('## 占用空间', '', '| 目录 | 大小 | 比上次 |', '|---|---:|---:|');
for (const [name, bytes] of Object.entries(sizes)
  .toSorted((a, b) => b[1] - a[1])
  .filter(([, bytes]) => bytes > 50 * 1048576)) {
  const change = bytes - (before?.sizes[name] ?? 0);
  lines.push(
    `| \`${name}\` | ${gb(bytes)} | ${before ? (Math.abs(change) < 1048576 ? '没变' : signed(change, gb)) : '—'} |`
  );
}
lines.push('', '对话、记忆、账号、语音模型都在 `data` 里，不会自动清。', '');

lines.push('## 疑似多余的代码（只列出，不自动删）', '');
const show = (title, names) => {
  lines.push(`${title}：${names.length} 个`, '');
  for (const name of names.slice(0, 40)) lines.push(`- \`${name}\``);
  if (names.length > 40) lines.push(`- ……还有 ${names.length - 40} 个`);
  lines.push('');
};
show('没有任何文件用到', unused.nowhere);
show('只有测试用到', unused.testsOnly);
show(
  '内容完全一样的文件',
  copies.map((names) => names.join('` = `'))
);

lines.push('## 要你决定的', '');
for (const line of undecided) lines.push(`- ${line}`);
if (!undecided.length) lines.push('- 没有');
lines.push('');

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, `${today}.md`), lines.join('\n'));
history.push({ date: today, source, sizes, unused: unused.nowhere.length });
fs.writeFileSync(historyFile, JSON.stringify(history.slice(-KEEP_REPORTS), null, 1));
for (const name of list(outDir)
  .map((entry) => entry.name)
  .filter((name) => /^\d{4}-\d\d-\d\d\.md$/.test(name))
  .toSorted()
  .slice(0, -KEEP_REPORTS)) {
  fs.rmSync(path.join(outDir, name));
}
console.log(`      weekly report: ${path.join(outDir, `${today}.md`)}`);
