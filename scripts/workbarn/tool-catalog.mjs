/**
 * Keeps the map's tool catalogue (module 工具目录, read by every conversation) honest; run by Clean-Leftovers.ps1:
 *
 *   node scripts/workbarn/tool-catalog.mjs <platform folder> [--dry-run]
 *
 * It compares what is installed for everybody (Settings → Tools connections, W:\Tools-style tool folder, runtime
 * tools, global skills) with the names in that section and writes what is missing into one 待登记 line, so the next
 * agent that reads the catalogue completes it. It also takes the desktop-control connection out of the always-on list
 * when its consent patch is gone (an upgrade overwrites it): unpatched, it takes the desktop when nobody answers.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const MODULE = '工具目录';
const PENDING = '- 待登记（每晚自动查出）：';
/** Parts of Workbarn itself, or behind a connection that is listed under its own name. */
const RUNTIME_PARTS =
  /^(node_modules|speech|memory-engine|mail-guard|.+-mcp|python|codex-memory.*|.+\.(exe|pdb|cjs|json|md))$/;

const list = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.'));
  } catch {
    return [];
  }
};
const folders = (dir) =>
  list(dir)
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name);

/** Names of everything installed for all projects. */
export function installed(root, toolsDir) {
  const names = new Set(folders(toolsDir));
  for (const dir of ['runtime', 'runtime/search'])
    for (const name of folders(path.join(root, dir)))
      if (name !== 'search' && !RUNTIME_PARTS.test(name)) names.add(name);
  for (const dir of [
    'data/cli-home/claude/skills',
    'data/cli-home/codex/skills',
    'data/desktop/workbarn/skills/users/system_default_user',
  ])
    for (const name of folders(path.join(root, dir)))
      if (fs.existsSync(path.join(root, dir, name, 'SKILL.md'))) names.add(name);
  const database = path.join(root, 'data/desktop/workbarn/workbarn-backend.db');
  if (fs.existsSync(database)) {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      for (const row of db.prepare('SELECT name FROM mcp_servers WHERE deleted_at IS NULL').all())
        names.add(String(row.name));
    } finally {
      db.close();
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** The map with its 待登记 line brought up to date, and the names on that line. Unchanged without the module. */
export function refresh(map, names) {
  const eol = map.includes('\r\n') ? '\r\n' : '\n';
  const lines = map.split(/\r?\n/);
  const start = lines.indexOf('### ' + MODULE);
  if (start < 0) return { map, missing: [] };
  const next = lines.findIndex((line, index) => index > start && /^#{2,3} /.test(line));
  const section = lines.slice(start + 1, next < 0 ? undefined : next).filter((line) => !line.startsWith(PENDING));
  const known = section.join('\n').toLowerCase();
  const missing = names.filter((name) => !known.includes(name.toLowerCase()));
  if (missing.length) section.unshift(PENDING + missing.join('、'));
  lines.splice(start + 1, (next < 0 ? lines.length : next) - start - 1, ...section);
  return { map: lines.join(eol), missing };
}

/** Takes windows-mcp off the always-on list unless both parts of its consent patch are in place. */
export function guardDesktopControl(config, sources) {
  const always = Array.isArray(config.always) ? config.always : [];
  if (!always.includes('windows-mcp')) return null;
  if (sources.length === 2 && sources.every((text) => /LOCAL PATCH \(Workbarn, 2026-12-24\)/.test(text))) return null;
  return { ...config, always: always.filter((name) => name !== 'windows-mcp') };
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};
function replaceFile(file, text) {
  fs.writeFileSync(file + '.tmp', text);
  fs.renameSync(file + '.tmp', file);
}

function main() {
  const root = path.resolve(process.argv[2] ?? '.');
  const dry = process.argv.includes('--dry-run');
  const toolsDir = path.join(path.dirname(root), 'Tools');
  const mapFile = path.join(root, 'data/knowledge/map.md');
  const before = readText(mapFile);
  if (before) {
    const { map, missing } = refresh(before, installed(root, toolsDir));
    if (map !== before && !dry) replaceFile(mapFile, map);
    const listed = before.includes('### ' + MODULE);
    console.log(
      `      tool catalogue: ${!listed ? 'not on the map' : missing.length ? 'not listed yet: ' + missing.join(', ') : 'complete'}`
    );
  }
  const hubFile = path.join(root, 'data/platform/mcp-hub.json');
  const hub = readText(hubFile);
  if (hub) {
    const code = path.join(toolsDir, 'WindowsMCP/.venv/Lib/site-packages/windows_mcp');
    const sources = ['desktop/control.py', 'tools/control_notifications.py'].map((file) =>
      readText(path.join(code, file))
    );
    const safer = guardDesktopControl(JSON.parse(hub), sources);
    if (safer) {
      if (!dry) replaceFile(hubFile, JSON.stringify(safer, null, 2) + '\n');
      console.log('      windows-mcp taken off the always-on list: its consent patch is missing');
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
