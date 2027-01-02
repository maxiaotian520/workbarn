import { isOfficialSite, siteOf } from '../sources/keys';

/** A text the analysis may rest on: a page or article that was really opened. */
export type Evidence = {
  url: string;
  publisher: string;
  title: string;
  lang: string;
  official: boolean;
  publishedAt: string | null;
  firstSeenAt?: string;
  articleId?: number;
  text: string;
};

const flat = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

/** The quoted words really are in the text (spacing, punctuation and case aside). */
export function hasQuote(text: string, quote: string): boolean {
  const wanted = flat(quote);
  return wanted.length >= 12 && flat(text).includes(wanted);
}

const shingles = (text: string): Set<string> => {
  const letters = flat(text).slice(0, 4000);
  const set = new Set<string>();
  for (let at = 0; at + 12 <= letters.length; at += 3) set.add(letters.slice(at, at + 12));
  return set;
};

/** How much of the shorter text also stands in the longer one (0–1): copies of one agency report are one source. */
export function overlap(a: string, b: string): number {
  const [short, long] = [flat(a).slice(0, 4000), flat(b)].toSorted((x, y) => x.length - y.length);
  const parts = shingles(short);
  if (parts.size < 10) return 0;
  let same = 0;
  for (const part of parts) if (long.includes(part)) same++;
  return same / parts.size;
}

export const isPrimary = (evidence: Pick<Evidence, 'url' | 'official'>): boolean =>
  evidence.official || isOfficialSite(evidence.url);

/** Encyclopedias, forums, self-published blogs and social posts repeat what others found: worth a link, no confirmation of their own. */
const REPEATS =
  /(?:^|\.)(?:google\.com|wikipedia\.org|wikinews\.org|baike\.baidu\.com|reddit\.com|x\.com|twitter\.com|facebook\.com|youtube\.com|quora\.com|zhihu\.com|medium\.com|dev\.to|hashnode\.dev|substack\.com|blogspot\.com|wordpress\.com|news\.ycombinator\.com)$/;

/** Publishers that report on their own: one per site, and copies of the same text count once. */
export function independentCount(list: Evidence[]): number {
  const kept: Evidence[] = [];
  for (const item of list) {
    const site = siteOf(item.url);
    if (REPEATS.test(site)) continue;
    if (kept.some((other) => siteOf(other.url) === site || overlap(other.text, item.text) > 0.5)) continue;
    kept.push(item);
  }
  return kept.length;
}

/** Verified means a primary source says it, or two publishers that do not copy each other. */
export const isVerified = (list: Evidence[]): boolean => list.some(isPrimary) || independentCount(list) >= 2;
