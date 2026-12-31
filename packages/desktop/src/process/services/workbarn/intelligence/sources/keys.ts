/** Identity of an article: its address without what only tracks the reader, and its headline without punctuation. */

const TRACKING =
  /^(utm_.*|at_.*|fbclid|gclid|mc_[ce]id|cmpid|cmp|ncid|smid|smtyp|partner|ref|ref_src|ref_url|taid|traffic_source|guccounter|xtor|ito|srnd|rss|feed)$/i;

export function urlKey(address: string): string {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return address.trim();
  }
  for (const name of Array.from(url.searchParams.keys())) if (TRACKING.test(name)) url.searchParams.delete(name);
  url.searchParams.sort();
  const host = url.hostname.toLowerCase().replace(/^(www|m|amp)\./, '');
  const query = url.searchParams.toString();
  return host + (url.pathname.replace(/\/+$/, '') || '/') + (query ? '?' + query : '');
}

export const titleKey = (title: string): string =>
  title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+[-–—|]\s+[^-–—|]{2,30}$/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 200);

/** Second-level names under which countries register sites (bbc.co.uk is one site, not `co.uk`). */
const SHARED_SUFFIX = /^(co|com|org|gov|ac|net|edu|go|or|ne|gob|gouv)\.[a-z]{2}$/;

/** The site an address belongs to: two pages of one site are one publisher. */
export function siteOf(address: string): string {
  let host: string;
  try {
    host = new URL(address).hostname.toLowerCase();
  } catch {
    return '';
  }
  const labels = host.split('.');
  const two = labels.slice(-2).join('.');
  return SHARED_SUFFIX.test(two) ? labels.slice(-3).join('.') : two;
}

/** Governments, regulators, international bodies and the stock exchanges' filings: primary for what they decide. */
export const isOfficialSite = (address: string): boolean => {
  const site = siteOf(address);
  return (
    /(^|\.)(gov|mil)$/.test(site) ||
    /\.(gov|gob|gouv|go|mil)\.[a-z]{2}$/.test(site) ||
    /^(gov|gouv|gob|bund|admin)\.[a-z]{2}$/.test(site) ||
    [
      'europa.eu',
      'un.org',
      'who.int',
      'nato.int',
      'iaea.org',
      'imf.org',
      'worldbank.org',
      'bis.org',
      'oecd.org',
    ].includes(site)
  );
};
