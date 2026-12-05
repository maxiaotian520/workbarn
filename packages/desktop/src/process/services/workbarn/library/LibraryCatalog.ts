import fs from 'node:fs';
import path from 'node:path';
import type {
  LibraryCatalog,
  LibraryFile,
  LibraryItem,
  LibraryKind,
  LibraryOrigin,
  LibraryOwner,
} from '@/common/platformTypes';
import { atomicWrite, hash, identity, object, readJson } from '../memory/io';

/** Where the catalog looks. Everything is injectable so tests run against a temporary home. */
export type LibraryPaths = {
  /** The user's home folder (holds `.claude` and `.codex`). */
  home: string;
  /** Workbarn platform root. */
  root: string;
  /** Workbarn knowledge folder (`data/knowledge`). */
  knowledge: string;
  /** Workbarn desktop data folder (`data/desktop`), which holds Workbarn's own skills. */
  desktop: string;
  /** Where copies of files are kept before Workbarn saves an edit. */
  backups: string;
};

type Found = Omit<LibraryItem, 'id' | 'size' | 'modifiedAt' | 'name' | 'description'> & {
  name?: string;
  description?: string;
};

const MAX_ITEMS = 3000;
const MAX_DEPTH = 6;
/** Files larger than this are shown truncated and cannot be edited in place. */
const MAX_EDIT_BYTES = 512 * 1024;
const PROJECT_RULE_FILES = ['CLAUDE.md', '.claude/CLAUDE.md', 'AGENTS.md', 'Explanation.md'];
const PROJECT_SKILL_DIRS = ['.claude/skills', '.codex/skills', '.agents/skills'];

export const libraryId = (file: string): string => hash(identity(path.resolve(file))).slice(0, 24);

const isFile = (file: string): boolean => {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};
const isDirectory = (directory: string): boolean => {
  try {
    const stat = fs.lstatSync(directory);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};
const children = (directory: string): fs.Dirent[] => {
  try {
    return fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Every `SKILL.md` below `directory`, skipping hidden folders (trash, sync buckets) unless `hidden` allows them. */
function skillFiles(directory: string, hidden: string[] = [], depth = 0): string[] {
  if (depth > MAX_DEPTH || !isDirectory(directory)) return [];
  const own = path.join(directory, 'SKILL.md');
  if (depth > 0 && isFile(own)) return [own];
  return children(directory)
    .filter((entry) => entry.isDirectory() && (!entry.name.startsWith('.') || hidden.includes(entry.name)))
    .flatMap((entry) => skillFiles(path.join(directory, entry.name), hidden, depth + 1));
}
const filesWith = (directory: string, suffix: string): string[] =>
  children(directory)
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(suffix))
    .map((entry) => path.join(directory, entry.name));

/** `name` and `description` from a skill's front matter; falls back to the folder name. */
export function frontMatter(text: string): { name?: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return {};
  const field = (key: string): string | undefined => {
    const line = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(match[1])?.[1]?.trim();
    if (!line) return undefined;
    const value = line.replace(/^["']|["']$/g, '').trim();
    return value && value !== '|' && value !== '>' ? value : undefined;
  };
  return { name: field('name'), description: field('description') };
}
function head(file: string, bytes = 4096): string {
  const descriptor = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    return buffer.subarray(0, fs.readSync(descriptor, buffer, 0, bytes, 0)).toString('utf8');
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Real projects Workbarn knows about; temporary chat folders and test fixtures are left out. */
export function libraryProjects(paths: LibraryPaths): { name: string; workspace: string; id: string }[] {
  let registry: unknown;
  try {
    registry = readJson<unknown>(path.join(paths.knowledge, 'registry.json'), {});
  } catch {
    return [];
  }
  const rows = Array.isArray(object(registry).projects) ? (object(registry).projects as unknown[]) : [];
  const internal = ['data', 'reports', 'releases', '.updates'].map((name) => identity(path.join(paths.root, name)));
  const seen = new Set<string>();
  const result: { name: string; workspace: string; id: string }[] = [];
  for (const raw of rows) {
    const row = object(raw);
    if (typeof row.workspace !== 'string' || typeof row.id !== 'string') continue;
    const workspace = path.resolve(row.workspace);
    const key = identity(workspace);
    if (seen.has(key) || internal.some((prefix) => key === prefix || key.startsWith(prefix + path.sep))) continue;
    if (/[\\/](claude|codex|gemini)-temp-[^\\/]+$/i.test(workspace) || !isDirectory(workspace)) continue;
    seen.add(key);
    result.push({ id: row.id, name: typeof row.name === 'string' ? row.name : path.basename(workspace), workspace });
  }
  return result;
}

/** Claude Code plugins installed for the user, with whether `settings.json` turns them on. */
function claudePlugins(home: string): { name: string; directory: string; enabled: boolean }[] {
  try {
    const installed = object(readJson<unknown>(path.join(home, '.claude/plugins/installed_plugins.json'), {}));
    const settings = object(readJson<unknown>(path.join(home, '.claude/settings.json'), {}));
    const enabled = object(settings.enabledPlugins);
    return Object.entries(object(installed.plugins)).flatMap(([key, value]) => {
      const install = Array.isArray(value) ? object(value[0]) : {};
      if (typeof install.installPath !== 'string') return [];
      return [{ name: key.split('@')[0], directory: install.installPath, enabled: enabled[key] !== false }];
    });
  } catch {
    return [];
  }
}

/** Every place a rule, memory or skill lives, classified by kind, owner and origin. */
export function discover(paths: LibraryPaths): Found[] {
  const { home, knowledge, desktop } = paths;
  const found: Found[] = [];
  const add = (
    kind: LibraryKind,
    owner: LibraryOwner,
    origin: LibraryOrigin,
    file: string,
    extra: Partial<Found> = {}
  ): void => {
    if (isFile(file)) found.push({ kind, owner, origin, path: file, editable: false, ...extra });
  };
  const projects = libraryProjects(paths);

  // Rules: global instruction files first, then each project's own.
  add('rule', 'claude', 'configured', path.join(home, '.claude/CLAUDE.md'), { editable: true });
  add('rule', 'codex', 'configured', path.join(home, '.codex/AGENTS.md'), { editable: true });
  for (const file of filesWith(path.join(home, '.codex/rules'), '.rules'))
    add('rule', 'codex', 'learned', file, { group: 'codex-approvals' });
  add('rule', 'workbarn', 'configured', path.join(knowledge, 'preferences.md'), { editable: true });
  for (const project of projects) {
    for (const name of PROJECT_RULE_FILES)
      add('rule', name === 'AGENTS.md' ? 'codex' : 'claude', 'project', path.join(project.workspace, name), {
        project: project.name,
        editable: true,
      });
    for (const file of filesWith(path.join(project.workspace, '.claude/rules'), '.md'))
      add('rule', 'claude', 'project', file, { project: project.name, editable: true });
  }

  // Memory: Workbarn project notes, then what the CLIs learned on their own.
  for (const entry of children(path.join(knowledge, 'projects'))) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(knowledge, 'projects', entry.name);
    let name = entry.name;
    try {
      name = String(object(readJson<unknown>(path.join(directory, 'project.json'), {})).name || entry.name);
    } catch {
      /* A damaged project file keeps the folder name. */
    }
    const notes = path.join(directory, 'notes.md');
    if (isFile(notes) && fs.statSync(notes).size > 0)
      add('memory', 'workbarn', 'project', notes, { project: name, editable: true });
  }
  for (const entry of children(path.join(home, '.claude/projects'))) {
    if (!entry.isDirectory()) continue;
    for (const file of filesWith(path.join(home, '.claude/projects', entry.name, 'memory'), '.md'))
      add('memory', 'claude', 'learned', file, { project: entry.name, editable: true });
  }
  for (const name of ['MEMORY.md', 'memory_summary.md'])
    add('memory', 'codex', 'learned', path.join(home, '.codex/memories', name), { editable: true });

  // Skills: personal and synced Claude skills, installed plugins, Codex, Workbarn and projects.
  for (const file of skillFiles(path.join(home, '.claude/skills'))) {
    const synced = file.includes(path.join('.claude', 'skills', 'synced'));
    add('skill', 'claude', synced ? 'imported' : 'learned', file, {
      group: synced ? 'claude-synced' : undefined,
      editable: !synced,
    });
  }
  // Plugins synced from the Claude account: plugins/synced/<bucket>/<plugin>[~variant]/…/SKILL.md
  const syncedPlugins = path.join(home, '.claude/plugins/synced');
  for (const file of skillFiles(syncedPlugins)) {
    const plugin = path.relative(syncedPlugins, file).split(path.sep)[1] ?? '';
    add('skill', 'claude', 'imported', file, { group: plugin.replace(/~.*$/, '') || 'claude-synced' });
  }
  for (const plugin of claudePlugins(home))
    for (const file of skillFiles(plugin.directory))
      add('skill', 'claude', 'imported', file, { group: plugin.name, disabled: !plugin.enabled });
  for (const file of skillFiles(path.join(home, '.codex/skills'), ['.system'])) {
    const system = file.includes(path.join('skills', '.system'));
    add('skill', 'codex', system ? 'builtin' : 'learned', file, { editable: !system });
  }
  for (const file of skillFiles(path.join(home, '.codex/memories/skills')))
    add('skill', 'codex', 'learned', file, { group: 'codex-memories', editable: true });
  for (const file of skillFiles(path.join(desktop, 'workbarn/builtin-skills')))
    add('skill', 'workbarn', 'builtin', file);
  for (const file of skillFiles(path.join(desktop, 'workbarn/skills/users')))
    add('skill', 'workbarn', 'imported', file, { editable: true });
  for (const project of projects)
    for (const directory of PROJECT_SKILL_DIRS)
      for (const file of skillFiles(path.join(project.workspace, directory)))
        add('skill', directory.startsWith('.claude') ? 'claude' : 'codex', 'project', file, {
          project: project.name,
          editable: true,
        });
  return found;
}

/** Turns found files into catalog entries with names, descriptions, sizes and dates. */
function describe(row: Found): LibraryItem | null {
  try {
    const stat = fs.statSync(row.path);
    const meta = row.kind === 'skill' ? frontMatter(head(row.path)) : {};
    const name = meta.name || (row.kind === 'skill' ? path.basename(path.dirname(row.path)) : path.basename(row.path));
    return {
      ...row,
      id: libraryId(row.path),
      name,
      description: meta.description,
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      editable: row.editable && stat.size <= MAX_EDIT_BYTES,
    };
  } catch {
    return null;
  }
}

/** Rules, memories and skills of Claude Code, Codex and Workbarn, in one catalog the Settings page manages. */
export class LibraryCatalogService {
  private cache: Map<string, LibraryItem> | null = null;
  constructor(
    private readonly paths: LibraryPaths,
    private readonly now: () => Date = () => new Date()
  ) {}

  scan(): LibraryCatalog {
    const seen = new Set<string>();
    const items: LibraryItem[] = [];
    // Sync can leave several copies of one plugin's skills; only the newest copy of each is listed.
    const copies = new Map<string, number>();
    for (const row of discover(this.paths)) {
      const item = describe(row);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      if (item.kind === 'skill' && item.origin === 'imported') {
        const key = [item.owner, item.group ?? '', item.name].join('\u0000').toLowerCase();
        const index = copies.get(key);
        if (index !== undefined) {
          if (item.modifiedAt > items[index].modifiedAt) items[index] = item;
          continue;
        }
        copies.set(key, items.length);
      }
      items.push(item);
      if (items.length >= MAX_ITEMS) break;
    }
    this.cache = new Map(items.map((item) => [item.id, item]));
    return { items, scannedAt: this.now().toISOString() };
  }

  /** Only files the catalog itself found can be read or written. */
  private item(id: unknown): LibraryItem {
    const key = String(id ?? '');
    const item = (this.cache ?? (this.scan(), this.cache))?.get(key);
    if (!item) throw new Error('This entry is no longer in the library; refresh the list.');
    return item;
  }

  read(id: unknown): LibraryFile {
    const item = this.item(id);
    const buffer = fs.readFileSync(item.path);
    const truncated = buffer.length > MAX_EDIT_BYTES;
    const text = buffer.subarray(0, MAX_EDIT_BYTES).toString('utf8');
    return { item, text, hash: hash(buffer.toString('utf8')), truncated };
  }

  /** Saves an edit after copying the current file into the backup folder; refuses when the file changed meanwhile. */
  save(id: unknown, text: unknown, expected: unknown): LibraryFile {
    const item = this.item(id);
    if (!item.editable) throw new Error('This entry is read-only here.');
    if (typeof text !== 'string') throw new Error('Nothing to save.');
    if (Buffer.byteLength(text, 'utf8') > MAX_EDIT_BYTES) throw new Error('The text is too long.');
    const current = fs.readFileSync(item.path, 'utf8');
    if (hash(current) !== expected) throw new Error('The file was changed elsewhere; reopen it before saving.');
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    atomicWrite(path.join(this.paths.backups, item.id, `${stamp}-${path.basename(item.path)}`), current);
    atomicWrite(item.path, text);
    this.cache = null;
    const stat = fs.statSync(item.path);
    const updated = { ...item, size: stat.size, modifiedAt: stat.mtime.toISOString() };
    return { item: updated, text, hash: hash(text), truncated: false };
  }

  /** The file a reveal request should show in Explorer. */
  pathOf(id: unknown): string {
    return this.item(id).path;
  }
}
