/** Reads RSS, Atom and RDF feeds. Feeds are untrusted text: only strings come out, never markup. */

export type RawItem = {
  url: string;
  title: string;
  excerpt: string;
  publishedAt: string | null;
  symbols?: string[];
};

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};
const codePoint = (value: number): string => (value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '');
export const decodeEntities = (text: string): string =>
  text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole;
    return codePoint(name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1)));
  });

/** Plain text of an HTML fragment (possibly escaped once more, as RSS descriptions are). */
export function plainText(html: string, limit = 1500): string {
  const once = (text: string): string =>
    decodeEntities(
      text
        .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
        .replace(/<\/(p|div|li|h[1-6]|tr)>|<br\s*\/?>/gi, '\n')
        .replace(/<[^>]*>/g, ' ')
    );
  let text = once(html);
  if (/<[a-z/][^>]*>/i.test(text)) text = once(text);
  return text
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
    .slice(0, limit);
}

const raw = (block: string, name: string): string => {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}\\s*>`, 'i').exec(block);
  if (!match) return '';
  return match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_whole, inner: string) => inner.replace(/&/g, '&amp;'));
};

export function isoDate(value: string): string | null {
  const time = Date.parse(value.trim());
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

const webAddress = (value: string, base: string): string | null => {
  try {
    const url = new URL(decodeEntities(value.trim()), base);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
};

function linkOf(block: string, base: string): string | null {
  const atom = [...block.matchAll(/<link\b([^>]*)\/?>/gi)]
    .map((match) => match[1])
    .filter((attributes) => /\bhref\s*=/i.test(attributes));
  const chosen = atom.find(
    (attributes) => !/\brel\s*=/i.test(attributes) || /rel\s*=\s*["']alternate/i.test(attributes)
  );
  const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(chosen ?? '')?.[1];
  if (href) return webAddress(href, base);
  const link = plainText(raw(block, 'link'), 2000);
  if (link) return webAddress(link, base);
  const guid = plainText(raw(block, 'guid'), 2000);
  return /^https?:/i.test(guid) ? webAddress(guid, base) : null;
}

export function parseFeed(xml: string, base: string): RawItem[] {
  const blocks = xml.match(/<(item|entry)(?=[\s>])[\s\S]*?<\/\1\s*>/gi) ?? [];
  // An error page answered with status 200 must count as a failure of the source, not as "nothing new".
  if (!blocks.length && !/<(rss|feed|rdf:RDF)[\s>]/i.test(xml)) throw new Error('The answer is not a feed.');
  const items: RawItem[] = [];
  for (const block of blocks) {
    const title = plainText(raw(block, 'title'), 400).replace(/\n/g, ' ');
    const url = linkOf(block, base);
    if (!title || !url) continue;
    const body =
      raw(block, 'description') || raw(block, 'summary') || raw(block, 'content:encoded') || raw(block, 'content');
    const date = raw(block, 'pubDate') || raw(block, 'published') || raw(block, 'updated') || raw(block, 'dc:date');
    items.push({ url, title, excerpt: plainText(body), publishedAt: isoDate(date) });
  }
  return items;
}
