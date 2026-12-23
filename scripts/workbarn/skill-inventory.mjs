// Lists every skill the agents on this computer can load: where it is, who owns it, its size, how often it was used,
// its other copies, and the model names it mentions. Read-only except for the report.
//
//   node scripts/workbarn/skill-inventory.mjs [--out <folder>] [--days 60] [--no-usage]
//
// The monthly skill review (data/knowledge/skill-review.md) starts from this list.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKIP = new Set([
  'node_modules',
  '.git',
  '.trash',
  '.staging',
  'cache',
  '.remote-plugin-install-staging',
  'site-packages',
]);
const slash = (file) => file.replaceAll('\\', '/');

/** Every SKILL.md below `root`, at most `depth` folders down. */
export function findSkills(root, depth = 8) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  if (entries.some((entry) => entry.isFile() && entry.name === 'SKILL.md')) return [path.join(root, 'SKILL.md')];
  if (depth === 0) return [];
  return entries
    .filter((entry) => entry.isDirectory() && !SKIP.has(entry.name) && !entry.name.startsWith('.replaced-'))
    .flatMap((entry) => findSkills(path.join(root, entry.name), depth - 1));
}

/** Name and description from the YAML front matter (single-line, quoted or folded values). */
export function frontMatter(text) {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const read = (key) => {
    const match = new RegExp(`^${key}:[ \\t]*(.*(?:\\r?\\n[ \\t]+.*)*)`, 'm').exec(block);
    return (match?.[1] ?? '')
      .replace(/^[>|][+-]?/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^(["'])(.*)\1$/, '$2');
  };
  return { name: read('name'), description: read('description') };
}

/** Model names written into the text; a reviewer decides whether they are out of date. */
export function modelNames(text) {
  const found = text.match(
    /\b(?:gpt-\d[\w.]*(?:-[a-z]+)?|claude-(?:opus|sonnet|haiku|fable)-[\w.-]*\w|(?:Opus|Sonnet|Haiku|Fable|Gemini) \d(?:\.\d+)?)/gi
  );
  return [...new Set(found ?? [])];
}

/** Windows paths written into the text that do not exist here, such as a drive of an earlier computer. */
export function missingPaths(text) {
  const missing = new Set();
  for (const match of text.matchAll(/(?<![\w])[A-Z]:[\\/][\w.\-\\/~+@]+/g)) {
    const next = text[match.index + match[0].length] ?? '';
    // The rest is a placeholder (`<project>`, `*`, `$name`), or a name with characters this pattern does not follow.
    if (/[<*{$%[(\u4e00-\u9fff]/.test(next)) continue;
    const found = match[0].replace(/[.\\/]+$/, '');
    // `C:\\Program Files` is cut at the space; only a file name or a missing drive is certain then.
    if (next === ' ' && !/\.\w{2,4}$/.test(found) && fs.existsSync(found.slice(0, 2) + '\\')) continue;
    if (found.length > 3 && !fs.existsSync(found)) missing.add(found);
  }
  return [...missing];
}

/** Bytes of all files in the skill folder: what a skill can bring in beyond SKILL.md. */
function folderBytes(directory, depth = 4) {
  let total = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const full = path.join(directory, entry.name);
    if (entry.isFile()) total += fs.statSync(full).size;
    else if (entry.isDirectory() && depth > 0) total += folderBytes(full, depth - 1);
  }
  return total;
}

/** Where to look, and who owns what is found there. */
export function skillRoots(platform, home) {
  const data = path.join(platform, 'data');
  const list = [
    ['own', path.join(home, '.claude', 'skills')],
    ['own', path.join(home, '.codex', 'skills')],
    ['own', path.join(data, 'cli-home', 'claude', 'skills')],
    ['own', path.join(data, 'cli-home', 'codex', 'skills')],
    ['own', path.join(data, 'desktop', 'workbarn', 'skills')],
    ['own', path.join(data, 'knowledge', 'coding', 'skill')],
    ['own', 'W:\\Tools\\agent-rules\\skills'],
    ['project', path.join(platform, '.claude', 'skills')],
    ['builtin', path.join(data, 'desktop', 'workbarn', 'builtin-skills')],
    ['vendor', path.join(data, 'cli-home', 'claude', 'plugins')],
    ['vendor', path.join(data, 'cli-home', 'codex', 'plugins')],
    ['vendor', path.join(data, 'platform', 'accounts')],
  ];
  const workspaces = new Set();
  const registries = [path.join(data, 'knowledge', 'registry.json'), path.join(data, 'apps', 'registry.json')];
  for (const file of registries)
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const rows = value.projects ?? value.apps ?? value;
      for (const row of Array.isArray(rows) ? rows : Object.values(rows)) {
        const folder = row?.workspace ?? row?.path ?? row?.directory;
        if (typeof folder === 'string' && path.isAbsolute(folder) && !/-temp-[0-9a-f]+$/i.test(folder))
          workspaces.add(folder);
      }
    } catch {
      /* No registry: only the shared places. */
    }
  for (const folder of workspaces)
    for (const sub of ['.claude/skills', '.agents/skills', '.codex/skills', 'skills'])
      list.push(['project', path.join(folder, sub)]);
  return list;
}

const ownerOf = (owner, file) => (owner === 'own' && /\/(synced|\.system)\//.test(slash(file)) ? 'vendor' : owner);

/** The file in line-aligned pieces: a session file can be larger than the longest string Node allows (512 MB). */
export function* chunks(file, size = 32 * 1024 * 1024) {
  const handle = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(size);
    let rest = '';
    for (;;) {
      const read = fs.readSync(handle, buffer, 0, size, null);
      if (!read) break;
      const text = rest + buffer.toString('latin1', 0, read);
      const cut = text.lastIndexOf('\n') + 1;
      // A single line longer than a piece (an embedded image) cannot hold a skill call we need: keep only its end.
      rest = cut ? text.slice(cut) : text.slice(-1000);
      if (cut) yield text.slice(0, cut);
    }
    if (rest) yield rest;
  } finally {
    fs.closeSync(handle);
  }
}

/** Times each skill was called with the Skill tool, from the CLIs' own session files (read-only). */
export function countUsage(platform, days, budgetMs = 60_000) {
  const counts = {};
  const started = Date.now();
  let files = 0;
  let complete = true;
  const pattern = /"name":"Skill","input":\{"skill":"([^"]{1,80})"/g;
  const visit = (directory) => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (Date.now() - started > budgetMs) {
        complete = false;
        return;
      }
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name.endsWith('.jsonl') && Date.now() - fs.statSync(full).mtimeMs < days * 86_400_000) {
        files++;
        for (const text of chunks(full))
          for (const [, name] of text.matchAll(pattern)) {
            const short = name.split(':').at(-1);
            counts[short] = (counts[short] ?? 0) + 1;
          }
      }
    }
  };
  const accounts = path.join(platform, 'data', 'platform', 'accounts');
  visit(path.join(platform, 'data', 'cli-home', 'claude', 'projects'));
  if (fs.existsSync(accounts))
    for (const name of fs.readdirSync(accounts)) visit(path.join(accounts, name, 'projects'));
  return { counts, files, complete };
}

export function inventory(roots, usage = {}) {
  const groups = new Map();
  const seen = new Set();
  for (const [owner, root] of roots)
    for (const file of findSkills(root)) {
      const real = slash(fs.realpathSync(file)).toLowerCase();
      if (seen.has(real)) continue;
      seen.add(real);
      const text = fs.readFileSync(file, 'utf8');
      const hash = createHash('sha256').update(text).digest('hex').slice(0, 10);
      const { name, description } = frontMatter(text);
      const folder = path.basename(path.dirname(file));
      const who = ownerOf(owner, file);
      const key = `${who}:${folder}`;
      const copy = { path: slash(file), hash, bytes: Buffer.byteLength(text) };
      const row = groups.get(key);
      if (row) {
        row.copies.push(copy);
        continue;
      }
      groups.set(key, {
        name: name || folder,
        owner: who,
        bytes: copy.bytes,
        folderBytes: folderBytes(path.dirname(file)),
        descriptionLength: description.length,
        uses: usage[folder] ?? usage[name] ?? 0,
        models: modelNames(text),
        missing: missingPaths(text),
        copies: [copy],
      });
    }
  return [...groups.values()]
    .map((row) => ({ ...row, copiesDiffer: new Set(row.copies.map((copy) => copy.hash)).size > 1 }))
    .toSorted((a, b) => a.owner.localeCompare(b.owner) || b.bytes - a.bytes);
}

export function report(rows, usage, days) {
  const lines = [`# Skills 清单 ${new Date().toISOString().slice(0, 10)}`, ''];
  lines.push(
    usage
      ? `使用次数：最近 ${days} 天 Claude 对话里主动调用的次数（读了 ${usage.files} 个会话文件${usage.complete ? '' : '，时间到了没读完'}）。Codex 直接读文件，不计在内。`
      : '没有统计使用次数。'
  );
  for (const owner of ['own', 'project', 'builtin', 'vendor']) {
    const list = rows.filter((row) => row.owner === owner);
    lines.push(
      '',
      `## ${owner}（${list.length} 个，正文共 ${Math.round(list.reduce((sum, row) => sum + row.bytes, 0) / 1024)} KB）`,
      ''
    );
    lines.push(
      '| Skill | 正文 KB | 整个文件夹 KB | 简介字数 | 用过 | 副本 | 写到的模型 | 位置 |',
      '|---|---|---|---|---|---|---|---|'
    );
    for (const row of list)
      lines.push(
        `| ${row.name} | ${(row.bytes / 1024).toFixed(1)} | ${(row.folderBytes / 1024).toFixed(0)} | ${row.descriptionLength} | ${row.uses} | ${row.copies.length}${row.copiesDiffer ? '（内容不同）' : ''} | ${row.models.join(', ')} | ${row.copies[0].path} |`
      );
  }
  const broken = rows.filter((row) => row.missing?.length && row.owner !== 'vendor');
  if (broken.length) {
    lines.push('', '## 写到的路径在这台电脑上不存在（可能是例子，逐个核对）', '');
    for (const row of broken) lines.push(`- ${row.owner} / ${row.name}：${row.missing.join('、')}`);
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const option = (name) => {
    const index = process.argv.indexOf(name);
    return index > 0 ? process.argv[index + 1] : undefined;
  };
  const platform = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const days = Number(option('--days') ?? 60);
  const usage = process.argv.includes('--no-usage') ? undefined : countUsage(platform, days);
  const rows = inventory(skillRoots(platform, os.homedir()), usage?.counts);
  const text = report(rows, usage, days);
  const out = option('--out');
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'inventory.md'), text);
    fs.writeFileSync(path.join(out, 'inventory.json'), JSON.stringify(rows, null, 1));
    console.log(`${rows.length} skills -> ${path.resolve(out)}`);
  } else console.log(text);
}
