import type { MemoryCategory, ProjectMemoryEntry } from '@/common/platformTypes';
import type { MemoryStore } from '../MemoryStore';
import { atomicWrite, readJson, safePath } from '../io';

/**
 * Same-subject memories coexist: a new claim about a subject is kept next to the earlier ones instead of being
 * hidden, and nothing earlier is changed. Only an explicit user correction (MemoryStore.consolidate) or the user
 * in the memory page replaces a memory.
 */
export type CoexistVerdict = 'active' | 'disputed' | 'duplicate';
export type CoexistCandidate = {
  text: string;
  category?: MemoryCategory;
  verification?: 'user' | 'reported';
  /** When the evidence for the claim was said (ISO time). */
  at: string;
};

/** Categories that carry the user's intent: an assistant report never joins a user-stated one on its own. */
const USER_INTENT: MemoryCategory[] = ['decision', 'preference', 'procedure'];

export const memoryTime = (entry: Pick<ProjectMemoryEntry, 'validFrom' | 'createdAt'>): string =>
  entry.validFrom || entry.createdAt;

const normalized = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
export const sameText = (left: string, right: string): boolean => normalized(left) === normalized(right);

/**
 * What happens to a new claim whose subject already has active memories (`active`: same scope, same semantic key):
 * - `duplicate`: it says what an active memory already says; nothing is stored.
 * - `disputed`: kept for the user to decide and not given to agents: a user-maintained memory exists, the claim is
 *   older than what is active, or an assistant report would join a decision/preference/procedure the user stated.
 * - `active`: kept next to the earlier memories.
 */
export function coexistVerdict(candidate: CoexistCandidate, active: ProjectMemoryEntry[]): CoexistVerdict {
  if (!active.length) return 'active';
  if (active.some((row) => sameText(row.text, candidate.text))) return 'duplicate';
  if (active.some((row) => row.pinned || row.edited)) return 'disputed';
  const newest = Math.max(...active.map((row) => Date.parse(memoryTime(row)) || 0));
  if ((Date.parse(candidate.at) || 0) < newest) return 'disputed';
  if (
    candidate.category &&
    USER_INTENT.includes(candidate.category) &&
    candidate.verification !== 'user' &&
    active.some((row) => row.verification === 'user')
  )
    return 'disputed';
  return 'active';
}

export const COEXIST_MIGRATION = 'coexist-v1';
type MigrationLog = { at: string; released: { scope: string; id: string; revision: number }[]; restoredAt?: string };
const logFile = (store: MemoryStore): string => safePath(store.base, 'migrations', COEXIST_MIGRATION + '.json');

/**
 * One-time release of memories the earlier rule hid as "disputed" only because their subject already had a memory.
 * Each one the coexist rule accepts becomes active; the memories that were active stay exactly as they are. The
 * released ids are written to `migrations/coexist-v1.json` so `restoreHidden` can put them back.
 */
export function releaseHidden(store: MemoryStore): { released: number; kept: number } {
  // 'mail' is MemoryStore's MAIL_SCOPE; it is not imported as a value because MemoryStore imports this module.
  const scopes = [...new Set([...store.projects().map((project) => project.id), 'mail'])];
  const log: MigrationLog = { at: new Date().toISOString(), released: [] };
  let kept = 0;
  store.database.exec('BEGIN IMMEDIATE');
  try {
    for (const scope of scopes) {
      const groups = new Map<string, ProjectMemoryEntry[]>();
      for (const row of store.database
        .prepare(
          "SELECT payload FROM entries WHERE scope=? AND deleted=0 AND json_extract(payload,'$.semanticKey') IS NOT NULL"
        )
        .all(scope)) {
        const entry = JSON.parse(String(row.payload)) as ProjectMemoryEntry;
        if (!entry.semanticKey) continue;
        const group = groups.get(entry.semanticKey);
        if (group) group.push(entry);
        else groups.set(entry.semanticKey, [entry]);
      }
      for (const group of groups.values()) {
        const active = group.filter((row) => !row.status || row.status === 'active');
        const hidden = group
          .filter((row) => row.status === 'disputed' && row.extracted && !row.edited && !row.pinned)
          .toSorted((a, b) => memoryTime(a).localeCompare(memoryTime(b)));
        const released: ProjectMemoryEntry[] = [];
        for (const row of hidden) {
          const verdict = released.some((other) => sameText(other.text, row.text))
            ? 'duplicate'
            : coexistVerdict(
                { text: row.text, category: row.category, verification: row.verification, at: memoryTime(row) },
                active
              );
          if (verdict !== 'active') {
            kept++;
            continue;
          }
          // `updatedAt` is left alone so listings keep their order; the revision alone refreshes the index.
          store.saveEntry(scope, { ...row, status: 'active', revision: row.revision + 1 });
          released.push(row);
          log.released.push({ scope, id: row.id, revision: row.revision });
        }
      }
    }
    store.database.exec('COMMIT');
  } catch (error) {
    store.database.exec('ROLLBACK');
    throw error;
  }
  if (log.released.length) atomicWrite(logFile(store), log);
  return { released: log.released.length, kept };
}

/** Puts back what `releaseHidden` released, except memories that were changed since (the user's edits win). */
export function restoreHidden(store: MemoryStore): { restored: number; skipped: number } {
  const log = readJson<MigrationLog | null>(logFile(store), null);
  if (!log || log.restoredAt) return { restored: 0, skipped: 0 };
  let restored = 0,
    skipped = 0;
  store.database.exec('BEGIN IMMEDIATE');
  try {
    for (const item of log.released) {
      const entry = store.readEntry(item.scope, item.id);
      if (
        !entry ||
        entry.deleted ||
        entry.edited ||
        entry.status !== 'active' ||
        entry.revision !== item.revision + 1
      ) {
        skipped++;
        continue;
      }
      store.saveEntry(item.scope, { ...entry, status: 'disputed', revision: entry.revision + 1 });
      restored++;
    }
    store.database.exec('COMMIT');
  } catch (error) {
    store.database.exec('ROLLBACK');
    throw error;
  }
  atomicWrite(logFile(store), { ...log, restoredAt: new Date().toISOString() });
  return { restored, skipped };
}
