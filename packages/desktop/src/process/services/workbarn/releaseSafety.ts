import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { UpdateFeature } from '@/common/platformTypes';
import { inside } from './processTools';

const digest = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
export function selectionDigest(features: UpdateFeature[]): string {
  return digest(
    JSON.stringify(
      features
        .map(
          ({
            id,
            commit,
            plan,
            tests,
            replaces,
            replacementApproved,
            origin,
            requestId,
            implementationEngine,
            implementationModel,
            implementationEffort,
          }) => ({
            id,
            commit,
            plan,
            tests,
            replaces,
            replacementApproved,
            origin,
            requestId,
            implementationEngine,
            implementationModel,
            implementationEffort,
          })
        )
        .toSorted((a, b) => a.id.localeCompare(b.id))
    )
  );
}
/** Reports hashing progress so a slow but working check can be told apart from a stalled one. */
export type ManifestProgress = (hashed: number, total: number) => void;
/** Number of hashed files between two progress reports. */
const PROGRESS_STEP = 2000;
/** Hash immutable release contents once, checking junctions without following them twice. */
export async function releaseManifest(release: string, onProgress?: ManifestProgress): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const directories = [release];
  const files: { full: string; relative: string }[] = [];
  while (directories.length) {
    const batch = directories.splice(0, 16);
    await Promise.all(
      batch.map(async (directory) => {
        for (const entry of await fs.promises.readdir(directory, { withFileTypes: true })) {
          const full = path.join(directory, entry.name);
          const relative = path.relative(release, full).replaceAll('\\', '/');
          if (entry.isSymbolicLink()) {
            const actual = inside(release, await fs.promises.realpath(full));
            result[relative] = 'link:' + path.relative(release, actual).replaceAll('\\', '/');
          } else if (entry.isDirectory()) directories.push(full);
          else if (entry.isFile()) files.push({ full, relative });
        }
      })
    );
  }
  // Bound parallel reads: the Windows filesystem and antivirus make serial tiny-file reads slow.
  let cursor = 0;
  let hashed = 0;
  await Promise.all(
    Array.from({ length: 24 }, async () => {
      while (cursor < files.length) {
        const file = files[cursor++];
        result[file.relative] = digest(await fs.promises.readFile(file.full));
        if (++hashed % PROGRESS_STEP === 0) onProgress?.(hashed, files.length);
      }
    })
  );
  onProgress?.(hashed, files.length);
  return Object.fromEntries(Object.entries(result).toSorted(([a], [b]) => a.localeCompare(b)));
}

/**
 * What a release looks like without reading its files: every path with its size and time of change. Taken right after
 * `verifyRelease` checked every byte, it tells later, in seconds instead of minutes, that nothing was touched since.
 */
export async function releaseStamp(release: string): Promise<string> {
  const rows: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        const full = path.join(directory, entry.name);
        const relative = path.relative(release, full).replaceAll('\\', '/');
        if (entry.isDirectory()) return visit(full);
        const stat = await fs.promises.lstat(full);
        rows.push(`${relative}|${entry.isSymbolicLink() ? 'link' : stat.size}|${Math.trunc(stat.mtimeMs)}`);
      })
    );
  };
  await visit(release);
  return digest(rows.toSorted().join('\n'));
}

export async function verifyRelease(
  release: string,
  receiptFile: string,
  selection: UpdateFeature[],
  onProgress?: ManifestProgress
): Promise<void> {
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8')) as {
    selection: string;
    files: Record<string, string>;
  };
  const validation = JSON.parse(fs.readFileSync(path.join(release, 'validation.json'), 'utf8')) as { passed?: boolean };
  if (validation.passed !== true || !fs.existsSync(path.join(release, 'Workbarn.exe')))
    throw new Error('Candidate validation or executable is missing.');
  if (receipt.selection !== selectionDigest(selection))
    throw new Error('Approved plans changed after this build; prepare a new candidate.');
  if (JSON.stringify(await releaseManifest(release, onProgress)) !== JSON.stringify(receipt.files))
    throw new Error('Candidate files changed after validation; activation was refused.');
}
/** SQLite's online backup API captures committed WAL data while WorkbarnCore remains open. */
/** More pages than any of Workbarn's databases has: "the rest of the database" for one backup step. */
const WHOLE_DATABASE = 2_000_000_000;

/**
 * Copies a SQLite database that may be in use. SQLite's online backup starts over whenever another process writes
 * to the source between two steps; at the default 100 pages a step, the backend database of a running Workbarn
 * (a conversation is streaming) never finishes and is read and rewritten for as long as the caller waits. After
 * the first step the rest is copied in a single step, so a write can restart the copy at most once.
 */
export async function backupDatabase(source: string, target: string): Promise<void> {
  const { default: Database } = await import('better-sqlite3');
  const database = new Database(source, { readonly: true, fileMustExist: true });
  try {
    await database.backup(target, { progress: () => WHOLE_DATABASE });
  } finally {
    database.close();
  }
}

export async function backupDesktop(root: string, runId: string): Promise<string> {
  const backup = inside(path.join(root, 'data/backups'), path.join(root, 'data/backups', runId));
  const desktop = path.join(root, 'data/desktop');
  fs.mkdirSync(backup, { recursive: true });
  for (const folder of ['workbarn', 'config', 'blob_storage']) {
    const source = path.join(desktop, folder);
    if (!fs.existsSync(source)) continue;
    fs.cpSync(source, path.join(backup, folder), {
      recursive: true,
      filter: (file) => {
        const relative = path.relative(source, file).replaceAll('\\', '/');
        return (
          !/(^|\/)(runtime|builtin-skills)(\/|$)/.test(relative) &&
          !/\.(db|sqlite)(-(wal|shm))?$|\.lock$/.test(relative) &&
          // Last: a lock file a running program holds may be gone by the time it would be looked at.
          !fs.lstatSync(file).isSymbolicLink()
        );
      },
    });
    const visit = async (directory: string): Promise<void> => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isSymbolicLink() || entry.name === 'runtime' || entry.name === 'builtin-skills') continue;
        if (entry.isDirectory()) await visit(full);
        else if (/\.(db|sqlite)$/.test(entry.name)) {
          const target = path.join(backup, folder, path.relative(source, full));
          fs.mkdirSync(path.dirname(target), { recursive: true });
          await backupDatabase(full, target);
        }
      }
    };
    await visit(source);
  }
  const knowledge = path.join(root, 'data/knowledge');
  if (fs.existsSync(knowledge)) {
    const target = path.join(backup, 'knowledge');
    fs.cpSync(knowledge, target, {
      recursive: true,
      filter: (file) => !/\.(sqlite|db)(-(wal|shm))?$|\.lock$/.test(file) && !fs.lstatSync(file).isSymbolicLink(),
    });
    if (fs.existsSync(path.join(knowledge, 'memory.sqlite')))
      await backupDatabase(path.join(knowledge, 'memory.sqlite'), path.join(target, 'memory.sqlite'));
  }
  fs.writeFileSync(path.join(backup, 'backup.json'), JSON.stringify({ capturedAt: new Date().toISOString(), desktop }));
  return backup;
}

/** Git lists the whole fork diff; compare against this run's content snapshot instead. */
export function changedSinceSnapshot(workspace: string, files: string[], hashes: Map<string, string>): string[] {
  return files.filter((file) => {
    const full = inside(workspace, path.join(workspace, file));
    if (!fs.existsSync(full)) return hashes.has(file);
    if (fs.lstatSync(full).isSymbolicLink()) throw new Error('Candidate source links require separate review.');
    inside(workspace, fs.realpathSync(full));
    return fs.statSync(full).isFile() && hashes.get(file) !== digest(fs.readFileSync(full));
  });
}
