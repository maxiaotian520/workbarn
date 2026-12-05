import type { LibraryItem, LibraryKind, LibraryOrigin, LibraryOwner } from '@/common/platformTypes';

/** Display order of the origin sections. */
export const ORIGINS: LibraryOrigin[] = ['project', 'learned', 'imported', 'configured', 'builtin'];
export const ORIGIN_LABEL: Record<LibraryOrigin, string> = {
  project: 'settings.library.originProject',
  learned: 'settings.library.originLearned',
  imported: 'settings.library.originImported',
  configured: 'settings.library.originConfigured',
  builtin: 'settings.library.originBuiltin',
};
export const ORIGIN_HINT: Record<LibraryOrigin, string> = {
  project: 'settings.library.originProjectHint',
  learned: 'settings.library.originLearnedHint',
  imported: 'settings.library.originImportedHint',
  configured: 'settings.library.originConfiguredHint',
  builtin: 'settings.library.originBuiltinHint',
};
export const OWNERS: LibraryOwner[] = ['claude', 'codex', 'workbarn'];
/** Product names are not translated. */
export const OWNER_NAMES: Record<LibraryOwner, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  workbarn: 'Workbarn',
};
/** Groups with a translated label; any other group (e.g. a plugin name) is shown as is. */
export const GROUP_KEYS: Record<string, string> = {
  'claude-synced': 'settings.library.groupClaudeSynced',
  'codex-approvals': 'settings.library.groupCodexApprovals',
  'codex-memories': 'settings.library.groupCodexMemories',
};

export type LibraryFilter = {
  kind: LibraryKind;
  origin: LibraryOrigin | 'all';
  owner: LibraryOwner | 'all';
  query: string;
};

const matches = (item: LibraryItem, query: string): boolean => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = [item.name, item.description, item.project, item.group, item.path, OWNER_NAMES[item.owner]]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return words.every((word) => text.includes(word));
};

/** Entries of one kind that pass the origin, tool and search filters. */
export const filterItems = (items: LibraryItem[], filter: LibraryFilter): LibraryItem[] =>
  items.filter(
    (item) =>
      item.kind === filter.kind &&
      (filter.origin === 'all' || item.origin === filter.origin) &&
      (filter.owner === 'all' || item.owner === filter.owner) &&
      matches(item, filter.query)
  );

/** Entries per kind, for the tab counters. */
export function countByKind(items: LibraryItem[]): Record<LibraryKind, number> {
  const counts: Record<LibraryKind, number> = { rule: 0, memory: 0, skill: 0 };
  for (const item of items) counts[item.kind] += 1;
  return counts;
}

/** Sections by origin (in `ORIGINS` order); inside, global entries first, then by project, group and name. */
export function groupByOrigin(items: LibraryItem[]): { origin: LibraryOrigin; items: LibraryItem[] }[] {
  const key = (item: LibraryItem): string =>
    [item.project ? '1' + item.project : '0', item.group ?? '', item.name].join('\u0000').toLowerCase();
  return ORIGINS.map((origin) => ({
    origin,
    items: items.filter((item) => item.origin === origin).toSorted((a, b) => key(a).localeCompare(key(b))),
  })).filter((section) => section.items.length > 0);
}

export const formatSize = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1048576).toFixed(1)} MB`;
