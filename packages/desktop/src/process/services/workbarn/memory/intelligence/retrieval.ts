import type { ProjectMemoryEntry } from '@/common/platformTypes';

/** Unicode word tokens plus CJK bigrams keep exact names and Chinese searchable. */
export function searchTerms(text: string): string[] {
  const original = text.normalize('NFKC');
  const normalized = original.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const words = [
    ...(original.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []),
    ...(normalized.match(/[\p{L}\p{N}_]+/gu) || []),
  ];
  const result = new Set<string>();
  for (const word of words) {
    if (/[\u3400-\u9fff]/.test(word)) {
      for (const character of word) result.add(character);
      for (let i = 0; i < word.length - 1; i++) result.add(word.slice(i, i + 2));
    } else if (word.length > 1) result.add(word);
  }
  return [...result];
}

export function cosine(left: number[], right: number[]): number {
  if (!left.length || left.length !== right.length) return 0;
  let dot = 0,
    a = 0,
    b = 0;
  for (let i = 0; i < left.length; i++) {
    if (!Number.isFinite(left[i]) || !Number.isFinite(right[i])) return 0;
    dot += left[i] * right[i];
    a += left[i] ** 2;
    b += right[i] ** 2;
  }
  return a && b ? dot / Math.sqrt(a * b) : 0;
}

/** Reciprocal-rank-fusion constant: a list's hit at `rank` adds 1 / (RRF_K + rank). */
export const RRF_K = 60;
/** Shared search weights: the conversation's own scope is favoured, every other scope discounted. */
export const HOME_WEIGHT = 1.25;
export const SHARED_WEIGHT = 0.85;

/**
 * Of a shared search's results, the ones from other scopes that match the query strongly enough to be worth a
 * one-line pointer. With keyword and meaning search both available a hit must rank well in both lists; with only
 * one list (no query vector) it must be one of that list's first three.
 */
export function strongElsewhere(results: ProjectMemoryEntry[], home: string): ProjectMemoryEntry[] {
  const raw = (entry: ProjectMemoryEntry): number =>
    (entry.relevance || 0) / ((entry.scope || home) === home ? HOME_WEIGHT : SHARED_WEIGHT);
  const single = results.every((entry) => raw(entry) <= 1 / RRF_K + 1e-9);
  const floor = single ? 1 / (RRF_K + 2) - 1e-9 : 1 / RRF_K + 1 / (RRF_K + 40);
  return results.filter((entry) => (entry.scope || home) !== home && raw(entry) >= floor);
}

/** A memory is historical context; disputed and superseded claims are never current facts. */
export function current(entry: ProjectMemoryEntry): boolean {
  return !entry.deleted && (!entry.status || entry.status === 'active');
}

export function fuse(
  entries: ProjectMemoryEntry[],
  lexical: string[],
  semantic: string[],
  limit = 30,
  includeHistorical = false
): ProjectMemoryEntry[] {
  const scores = new Map<string, number>();
  for (const list of [lexical, semantic])
    list.forEach((id, rank) => scores.set(id, (scores.get(id) || 0) + 1 / (60 + rank)));
  return entries
    .filter((row) => (includeHistorical ? !row.deleted : current(row)))
    .filter((row) => scores.has(row.id) || row.pinned)
    .map((row) => ({
      row,
      score:
        (scores.get(row.id) || 0) + (row.pinned ? 0.05 : 0) + (row.edited ? 0.005 : 0) + (row.extracted ? 0.006 : 0),
    }))
    .sort((a, b) => b.score - a.score || b.row.updatedAt.localeCompare(a.row.updatedAt))
    .slice(0, limit)
    .map(({ row, score }) => ({ ...row, relevance: score }));
}
