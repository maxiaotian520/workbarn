/**
 * Weekly project clean-up, part 2: where to look, and what is in use. Whatever cannot be found out here (the
 * conversation list, the connections, the running processes) throws, and then the clean-up removes nothing that week.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { InstalledApp, KnowledgeProject } from '@/common/platformTypes';
import type { runCommand } from '../../../processTools';
import { OLD_AFTER_MS, plainPath, type CleanupPlace } from './candidates';

const PAGE = 100;

export type ScopeDeps = {
  root: string;
  /** `data/desktop`. */
  desktopData: string;
  projects: () => KnowledgeProject[];
  resolveWorkspace: (project: KnowledgeProject) => string;
  /** `data/knowledge/projects/<id>/notes.md`. */
  notesFile: (projectId: string) => string;
  apps: () => InstalledApp[];
  backend: (method: 'GET', relative: string) => Promise<unknown>;
  run: typeof runCommand;
  now: () => Date;
};

type ConversationRow = {
  id: string;
  name?: string;
  status?: string;
  pinned?: boolean;
  project_id?: string;
  modified_at?: number;
  extra?: { workspace?: string };
};

const read = (file: string): string => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};
const folders = (parent: string): string[] => {
  try {
    return fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(parent, entry.name));
  } catch {
    return [];
  }
};
const within = (parent: string, child: string): boolean =>
  plainPath(path.resolve(child) + path.sep).startsWith(plainPath(path.resolve(parent) + path.sep));

async function conversations(deps: ScopeDeps): Promise<ConversationRow[]> {
  const rows = new Map<string, ConversationRow>();
  let cursor = '';
  for (;;) {
    const page = (await deps.backend('GET', `/api/conversations?limit=${PAGE}${cursor}`)) as {
      items?: ConversationRow[];
      has_more?: boolean;
    };
    if (!Array.isArray(page?.items)) throw new Error('The conversation list could not be read.');
    const before = rows.size;
    for (const row of page.items) rows.set(row.id, row);
    if (!page.has_more) return [...rows.values()];
    // The same page again would mean the rest is unknown: stop instead of taking those conversations for deleted.
    if (rows.size === before) throw new Error('The conversation list could not be read to its end.');
    cursor = '&cursor=' + encodeURIComponent(page.items.at(-1)!.id);
  }
}

/** Files git tracks below `folder`; undefined outside a repository. */
async function trackedFiles(deps: ScopeDeps, folder: string): Promise<Set<string> | undefined> {
  let parent = path.resolve(folder);
  while (!fs.existsSync(path.join(parent, '.git'))) {
    if (path.dirname(parent) === parent) return undefined;
    parent = path.dirname(parent);
  }
  const output = await deps.run('git', ['ls-files', '-z'], folder, { timeout: 60_000 });
  return new Set(output.split('\0').filter(Boolean));
}

/** Conversation folders, the artifact folders and the projects' own folders; private projects are left out. */
export async function cleanupPlaces(deps: ScopeDeps): Promise<CleanupPlace[]> {
  const projects = deps.projects();
  const hidden = projects.filter((project) => project.private);
  const hiddenIds = new Set(hidden.map((project) => project.id));
  const hiddenFolders = hidden.map((project) => deps.resolveWorkspace(project));
  const isHidden = (folder: string): boolean =>
    hiddenFolders.some((secret) => within(secret, folder) || within(folder, secret));
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const places: CleanupPlace[] = [];

  const byFolder = new Map<string, ConversationRow[]>();
  for (const row of await conversations(deps)) {
    const key = row.extra?.workspace ? plainPath(path.resolve(row.extra.workspace)) : '';
    if (key) byFolder.set(key, [...(byFolder.get(key) ?? []), row]);
  }
  const cutoff = deps.now().getTime() - OLD_AFTER_MS;
  const users = path.join(deps.desktopData, 'workbarn', 'conversations', 'users');
  // users/<user>/<year>/<month>/<day>/<conversation>
  let level = [users];
  for (let depth = 0; depth < 5; depth += 1) level = level.flatMap(folders);
  for (const root of level) {
    const rows = byFolder.get(plainPath(root)) ?? [];
    const inUse = rows.some(
      (row) =>
        row.pinned ||
        row.status === 'running' ||
        !((row.modified_at ?? Infinity) < cutoff) ||
        hiddenIds.has(row.project_id ?? '')
    );
    if (inUse || isHidden(root)) continue;
    const title = rows.map((row) => row.name).find(Boolean);
    places.push({ root, kind: 'scratch', label: title ? `conversation: ${title}` : 'conversation (deleted)' });
  }

  for (const root of folders(path.join(deps.root, 'data', 'artifacts'))) {
    const id = path.basename(root);
    if (hiddenIds.has(id)) continue;
    const notes = [{ name: 'notes.md', text: read(deps.notesFile(id)) }];
    if (id === 'platform') notes.push({ name: 'Explanation.md', text: read(path.join(deps.root, 'Explanation.md')) });
    places.push({ root, kind: 'scratch', label: `artifacts: ${names.get(id) ?? id}`, notes });
  }

  const seen = new Set<string>();
  for (const project of projects) {
    const root = path.resolve(deps.resolveWorkspace(project));
    const key = plainPath(root);
    if (seen.has(key) || !fs.existsSync(root) || isHidden(root)) continue;
    seen.add(key);
    const isShared = root === path.parse(root).root || within(root, os.homedir()) || within(root, deps.root);
    // Conversation folders are handled above; a platform folder or its backup has its own clean-up.
    if (isShared || within(users, root) || fs.existsSync(path.join(root, 'current-release.json'))) continue;
    try {
      places.push({
        root,
        kind: 'project',
        label: project.name,
        tracked: await trackedFiles(deps, root),
        notes: [
          { name: 'Explanation.md', text: read(path.join(root, 'Explanation.md')) },
          { name: 'PROJECT_MAP.md', text: read(path.join(root, 'PROJECT_MAP.md')) },
          { name: 'notes.md', text: read(deps.notesFile(project.id)) },
        ],
      });
    } catch (error) {
      // Without the list of tracked files the project's own files cannot be told apart: leave the project alone.
      console.warn('[project-cleanup] skipped', root, (error as Error).message);
    }
  }
  return places;
}

/** What starts by itself or runs now, as text: scheduled jobs, connections, apps, workspaces, tasks and processes. */
export async function cleanupReferences(deps: ScopeDeps): Promise<string> {
  const jobs = await deps.backend('GET', '/api/cron/jobs');
  const servers = await deps.backend('GET', '/api/mcp/servers');
  if (!Array.isArray(jobs) || !Array.isArray(servers)) throw new Error('The jobs or connections could not be read.');
  const script =
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8;' +
    'Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine };' +
    "'--tasks--';" +
    "Get-ScheduledTask | Where-Object { $_.TaskPath -notlike '\\Microsoft\\*' } | ForEach-Object { $_.Actions } |" +
    ' ForEach-Object { "$($_.Execute) $($_.Arguments) $($_.WorkingDirectory)" }; \'--end--\'';
  const running = await deps.run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    os.tmpdir(),
    { timeout: 60_000 }
  );
  if (!running.includes('--tasks--') || !running.includes('--end--'))
    throw new Error('The running programs could not be read.');
  return [
    JSON.stringify(jobs),
    JSON.stringify(servers),
    JSON.stringify(deps.apps()),
    ...deps.projects().map((project) => deps.resolveWorkspace(project)),
    running,
  ].join('\n');
}
