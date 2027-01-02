import { isoDate, plainText, type RawItem } from './parse';

/** CISA's list of vulnerabilities that are being used in attacks; the newest first. */
export function parseKev(json: string): RawItem[] {
  const list = (JSON.parse(json) as { vulnerabilities?: Record<string, unknown>[] }).vulnerabilities;
  if (!Array.isArray(list)) throw new Error('The answer is not the list of exploited vulnerabilities.');
  const text = (row: Record<string, unknown>, key: string): string => plainText(String(row[key] ?? ''), 600);
  return list
    .flatMap((row) => {
      const cve = text(row, 'cveID');
      if (!/^CVE-\d{4}-\d+$/.test(cve)) return [];
      return [
        {
          url: `https://nvd.nist.gov/vuln/detail/${cve}`,
          title: `${cve}: ${text(row, 'vendorProject')} ${text(row, 'product')} — ${text(row, 'vulnerabilityName')}`,
          excerpt:
            `${text(row, 'shortDescription')} Required action: ${text(row, 'requiredAction')} Due ${text(row, 'dueDate')}. ` +
            `Known ransomware use: ${text(row, 'knownRansomwareCampaignUse')}.`,
          publishedAt: isoDate(text(row, 'dateAdded')),
        },
      ];
    })
    .toSorted((a, b) => (b.publishedAt ?? '').localeCompare(a.publishedAt ?? ''))
    .slice(0, 200);
}

/** New papers of the followed journals, from Europe PMC's search. */
export function parsePapers(json: string): RawItem[] {
  const list = (JSON.parse(json) as { resultList?: { result?: Record<string, unknown>[] } }).resultList?.result;
  if (!Array.isArray(list)) throw new Error('The answer is not a list of papers.');
  return list.flatMap((row) => {
    const text = (key: string, limit: number): string => plainText(String(row[key] ?? ''), limit);
    const title = text('title', 300);
    const id = text('id', 40);
    if (!title || !id) return [];
    const doi = text('doi', 200);
    const journal = (row.journalInfo as { journal?: { title?: unknown } } | undefined)?.journal?.title;
    return [
      {
        url: doi ? 'https://doi.org/' + doi : `https://europepmc.org/article/${text('source', 10)}/${id}`,
        title,
        excerpt: [
          row.source === 'PPR' ? 'Preprint (not peer-reviewed)' : '',
          plainText(String(journal ?? ''), 120),
          text('abstractText', 1500),
        ]
          .filter(Boolean)
          .join('. '),
        publishedAt: isoDate(text('firstPublicationDate', 30)),
      },
    ];
  });
}

/** Announcements linked from a news page that has no feed (Anthropic). */
export function parseNewsLinks(html: string, base: string): RawItem[] {
  const items = new Map<string, RawItem>();
  for (const match of html.matchAll(
    /<a\b[^>]*href="(\/(?:news|research)\/[a-z0-9-]+|\/claude-[a-z0-9-]+)"[^>]*>([\s\S]*?)<\/a>/gi
  )) {
    const url = new URL(match[1], base).href;
    const inner = plainText(match[2], 600)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const heading = plainText(/<h\d[^>]*>([\s\S]*?)<\/h\d>/i.exec(match[2])?.[1] ?? '', 300);
    const date = inner.map((line) => /\b[A-Z][a-z]{2,8} \d{1,2}, 20\d\d\b/.exec(line)?.[0]).find(Boolean);
    const title = heading || inner.toSorted((a, b) => b.length - a.length)[0] || '';
    // A bare section link ("Announcements") is no announcement.
    if (title.length < 12) continue;
    const known = items.get(url);
    if (known && known.publishedAt) continue;
    items.set(url, { url, title, excerpt: '', publishedAt: date ? isoDate(date) : null });
  }
  if (!items.size) throw new Error('No announcements found on the page; its layout may have changed.');
  return [...items.values()];
}
