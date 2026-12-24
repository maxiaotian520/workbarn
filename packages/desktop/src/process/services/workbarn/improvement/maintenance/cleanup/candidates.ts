/**
 * Weekly project clean-up, part 1: which files and folders may be judged at all. Everything here is read-only and
 * decided by fixed rules, so the model that judges them later can never reach source code, training data, a tracked
 * file or anything still in use: only what this list names can be removed.
 */
import fs from 'node:fs';
import path from 'node:path';

const DAY = 86_400_000;
/** User, 2026-12-23: leftovers older than one month go. */
export const OLD_AFTER_MS = 30 * DAY;
/** How deep a folder with old and new content is looked into for parts that are old as a whole. */
const MAX_DEPTH = 5;
const SAMPLES = 12;
const EXCERPT = 500;

export type CleanupPlace = {
  root: string;
  /** Project or conversation shown to the judge and in the report. */
  label: string;
  /**
   * `scratch`: everything inside was made by conversations. `project`: the user's project folder, where only scratch
   * folders and loose documents at the top are looked at.
   */
  kind: 'scratch' | 'project';
  /** Where relative paths start when `root` is a folder inside a project; default `root`. */
  base?: string;
  /** Files the project's git repository tracks, relative to `root` with `/`. */
  tracked?: ReadonlySet<string>;
  /** Texts that describe the project (change log, notes): a mention there is a hint for the judge. */
  notes?: Array<{ name: string; text: string }>;
};

export type Candidate = {
  id: string;
  path: string;
  label: string;
  place: CleanupPlace;
  folder: boolean;
  /** A large set of files of one type in one folder, judged together; `path` is then `<folder>\\*.<type>`. */
  members?: string[];
  files: number;
  bytes: number;
  /** Newest change or creation of anything inside, ms. */
  newest: number;
  samples: string[];
  excerpt: string;
  mentionedIn: string[];
};

/** Folders of a project that hold working files by name; children are judged one by one. */
const SCRATCH =
  /^(\.?te?mp|\.?scratch|work|outputs?|reports?|artifacts|logs?|screenshots?|exports?|downloads?|drafts?)$/i;
/** Folders that are one throwaway thing by name (`tmp_render`, `probe-2`). */
const THROWAWAY = /^\.?(te?mp|scratch|probe)[-_ ]?.+$/i;
const LOOSE =
  /\.(docx?|xlsx?|pptx?|pdf|md|txt|csv|html?|png|jpe?g|gif|webp|svg|mp4|mov|mp3|wav|zip|7z|rar|gz|log|out|json|jsonl|patch|diff|b64|bak|old)$/i;
/** Written records and sign-in data: never judged, and a folder that holds one is never taken as a whole. */
const STANDING =
  /^(explanation|project_map|agents|claude|notes|keep)\.md$|^project\.json$|^\.env|\.(pem|key|pfx|p12|kdbx)$|(credential|secret|token|password)[^.]*(\.(json|txt|ya?ml|ini|toml|cfg|dat|csv|xlsx|docx))?$/i;
/** Belongs to the project when it lies in the project's own folder; in a downloaded package it means nothing. */
const PROJECT_FILE =
  /^(readme|license|notice|contributing|changelog)([._ -].*)?$|^(package(-lock)?|tsconfig|config|settings)\.json$|^requirements.*\.txt$|^\.git/i;
/** This many old files of one type in one folder are judged as one item. */
const GROUP = 25;
const KEEP_MARK = /KEEP\s*[：:]/;
const TEXT = /\.(md|txt|csv|html?|json|jsonl|log|py|js|mjs|cjs|ts|ps1|sh|cmd|patch|diff)$/i;

type Measure = { files: number; bytes: number; newest: number; protectedInside: boolean; samples: string[] };

/** Copies keep the old change time but get a new creation time: the later one says how long a file has been here. */
const stamp = (stat: fs.Stats): number => Math.max(stat.mtimeMs, stat.birthtimeMs);

const entries = (folder: string): fs.Dirent[] => fs.readdirSync(folder, { withFileTypes: true });

/** Size and age of a folder; links are not followed. Undefined when part of it cannot be read. */
function measure(folder: string): Measure | undefined {
  const result: Measure = { files: 0, bytes: 0, newest: 0, protectedInside: false, samples: [] };
  const stack = [folder];
  try {
    while (stack.length) {
      const current = stack.pop()!;
      for (const entry of entries(current)) {
        const full = path.join(current, entry.name);
        // What a link points to is somebody else's; the folder that holds the link is left alone.
        if (entry.isSymbolicLink()) result.protectedInside = true;
        else if (entry.isDirectory()) {
          if (entry.name === '.git') result.protectedInside = true;
          else stack.push(full);
        } else {
          const stat = fs.lstatSync(full);
          result.files += 1;
          result.bytes += stat.size;
          result.newest = Math.max(result.newest, stamp(stat));
          if (STANDING.test(entry.name) && !full.includes(`${path.sep}node_modules${path.sep}`))
            result.protectedInside = true;
          if (result.samples.length < SAMPLES) result.samples.push(path.relative(folder, full));
        }
      }
    }
  } catch {
    return undefined;
  }
  return result;
}

function head(file: string, length: number): string {
  let handle: number | undefined;
  try {
    handle = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(length * 3);
    return buffer.toString('utf8', 0, fs.readSync(handle, buffer, 0, buffer.length, 0)).slice(0, length);
  } catch {
    return '';
  } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
}

/** Paths compared without case, slash direction or JSON's doubled backslashes. */
export const plainPath = (text: string): string =>
  text
    .toLowerCase()
    .replaceAll('/', '\\')
    .replace(/\\{2,}/g, '\\');

/** Whether text of something that runs (scheduled job, connection, process) names this item. */
export function isReferenced(item: string, root: string, references: string): boolean {
  const relative = plainPath(path.relative(root, item));
  return references.includes(plainPath(item)) || (relative.length >= 6 && references.includes(relative));
}

/** Joins large sets of files of one type in one folder, so thousands of files do not need thousands of answers. */
function grouped(rows: Candidate[]): Candidate[] {
  const sets = new Map<string, Candidate[]>();
  const result: Candidate[] = [];
  for (const row of rows) {
    if (row.folder) {
      result.push(row);
      continue;
    }
    const key = path.join(path.dirname(row.path), '*' + path.extname(row.path).toLowerCase());
    sets.set(key, [...(sets.get(key) ?? []), row]);
  }
  for (const [key, set] of sets) {
    if (set.length < GROUP) {
      result.push(...set);
      continue;
    }
    const step = Math.ceil(set.length / SAMPLES);
    result.push({
      ...set[0],
      path: key,
      members: set.map((row) => row.path),
      files: set.length,
      bytes: set.reduce((sum, row) => sum + row.bytes, 0),
      newest: Math.max(...set.map((row) => row.newest)),
      samples: set.filter((_, index) => index % step === 0).map((row) => path.basename(row.path)),
      mentionedIn: [...new Set(set.flatMap((row) => row.mentionedIn))],
    });
  }
  return result;
}

/**
 * Everything in `places` that is wholly older than a month and not excluded by a fixed rule. The largest projects come
 * first; within one, neighbours stay together, so versions of the same thing are judged side by side.
 */
export function findCandidates(places: CleanupPlace[], references: string, now: number): Candidate[] {
  const cutoff = now - OLD_AFTER_MS;
  const plain = plainPath(references);
  const found: Candidate[] = [];
  const add = (place: CleanupPlace, full: string, folder: boolean, size: Omit<Measure, 'protectedInside'>): void => {
    if (isReferenced(full, place.base ?? place.root, plain)) return;
    const name = path.basename(full);
    const described = folder
      ? size.samples.map((sample) => path.join(full, sample)).find((file) => /\.(md|txt)$/i.test(file))
      : full;
    const excerpt = described && TEXT.test(described) ? head(described, EXCERPT) : '';
    found.push({
      id: '',
      path: full,
      label: place.label,
      place,
      folder,
      files: size.files,
      bytes: size.bytes,
      newest: size.newest,
      samples: folder ? size.samples : [],
      excerpt,
      mentionedIn: (place.notes ?? []).filter((note) => note.text.includes(name)).map((note) => note.name),
    });
  };
  const isTracked = (place: CleanupPlace, full: string): boolean => {
    if (!place.tracked?.size) return false;
    const relative = path.relative(place.root, full).replaceAll('\\', '/');
    if (place.tracked.has(relative)) return true;
    for (const file of place.tracked) if (file.startsWith(relative + '/')) return true;
    return false;
  };
  const visitFile = (place: CleanupPlace, full: string): void => {
    const name = path.basename(full);
    if (STANDING.test(name) || (place.kind === 'project' && PROJECT_FILE.test(name)) || isTracked(place, full)) return;
    try {
      const stat = fs.lstatSync(full);
      const newest = stamp(stat);
      if (!stat.isFile() || newest >= cutoff) return;
      if (TEXT.test(name) && KEEP_MARK.test(head(full, EXCERPT))) return;
      add(place, full, false, { files: 1, bytes: stat.size, newest, samples: [] });
    } catch {
      // Gone or not readable: not a candidate.
    }
  };
  const visitFolder = (place: CleanupPlace, full: string, depth: number): void => {
    let children: fs.Dirent[];
    try {
      children = entries(full);
    } catch {
      return;
    }
    // A marked folder stays as it is, and so does a repository: it can hold work that was never pushed.
    if (children.some((child) => child.name === '.git' || /^keep\.md$/i.test(child.name))) return;
    const size = measure(full);
    if (!size?.files) return;
    if (size.newest < cutoff && !size.protectedInside && !isTracked(place, full)) {
      add(place, full, true, size);
      return;
    }
    if (depth < MAX_DEPTH) visitChildren(place, children, full, depth + 1);
  };
  const visitChildren = (place: CleanupPlace, children: fs.Dirent[], folder: string, depth: number): void => {
    for (const child of children) {
      const full = path.join(folder, child.name);
      if (child.isSymbolicLink()) continue;
      if (child.isDirectory()) visitFolder(place, full, depth);
      else visitFile(place, full);
    }
  };
  for (const place of places) {
    let top: fs.Dirent[];
    try {
      // A place that is itself a link leads somewhere this list was not made for.
      if (fs.lstatSync(place.root).isSymbolicLink()) continue;
      top = entries(place.root);
    } catch {
      continue;
    }
    if (place.kind === 'scratch') {
      visitChildren(place, top, place.root, 1);
      continue;
    }
    for (const child of top) {
      const full = path.join(place.root, child.name);
      if (child.isSymbolicLink()) continue;
      if (child.isFile()) {
        if (LOOSE.test(child.name)) visitFile(place, full);
      } else if (THROWAWAY.test(child.name)) visitFolder(place, full, 1);
      else if (SCRATCH.test(child.name)) {
        try {
          const inside = entries(full);
          if (!inside.some((entry) => entry.name === '.git' || /^keep\.md$/i.test(entry.name)))
            visitChildren(place, inside, full, 2);
        } catch {
          // Not readable: left alone.
        }
      }
    }
  }
  const weight = new Map<string, number>();
  for (const row of found) weight.set(row.label, (weight.get(row.label) ?? 0) + row.bytes);
  return grouped(found)
    .toSorted(
      (a, b) =>
        weight.get(b.label)! - weight.get(a.label)! ||
        a.label.localeCompare(b.label) ||
        a.path.localeCompare(b.path, undefined, { numeric: true })
    )
    .map((row, index) => ({ ...row, id: `c${index + 1}` }));
}

/** The parts of a folder that holds both things to keep and clutter, to be judged one by one. */
export const partsOf = (row: Candidate, references: string, now: number): Candidate[] =>
  findCandidates(
    [{ ...row.place, root: row.path, base: row.place.base ?? row.place.root, kind: 'scratch' }],
    references,
    now
  );

/** Whether a candidate is still exactly what was judged: nothing added, changed or put in its place meanwhile. */
export function isUnchanged(row: Candidate): boolean {
  try {
    if (row.members) {
      const stats = row.members.map((file) => fs.lstatSync(file));
      return (
        stats.every((stat) => stat.isFile()) &&
        stats.reduce((sum, stat) => sum + stat.size, 0) === row.bytes &&
        Math.max(...stats.map(stamp)) === row.newest
      );
    }
    const stat = fs.lstatSync(row.path);
    if (stat.isSymbolicLink() || stat.isDirectory() !== row.folder) return false;
    if (!row.folder) return stat.size === row.bytes && stamp(stat) === row.newest;
    const size = measure(row.path);
    return size?.files === row.files && size.bytes === row.bytes && size.newest === row.newest;
  } catch {
    return false;
  }
}
