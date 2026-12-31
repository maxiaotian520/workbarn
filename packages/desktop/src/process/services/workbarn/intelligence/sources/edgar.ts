import { decodeEntities, isoDate, plainText, type RawItem } from './parse';

/**
 * SEC filings. A company is known by its CIK number, never by one symbol: GOOG and GOOGL are both CIK 1652044, so a
 * filing carries every symbol of its company.
 */
export type Companies = { symbolsOf: Map<number, string[]>; cikOf: Map<string, number> };

/** The SEC's own list (`company_tickers.json`). */
export function parseCompanies(json: string): Companies {
  const symbolsOf = new Map<number, string[]>();
  const cikOf = new Map<string, number>();
  for (const row of Object.values(JSON.parse(json) as Record<string, { cik_str?: unknown; ticker?: unknown }>)) {
    const cik = Number(row.cik_str);
    if (!Number.isInteger(cik) || cik <= 0 || typeof row.ticker !== 'string') continue;
    const symbol = row.ticker.toUpperCase();
    symbolsOf.set(cik, [...(symbolsOf.get(cik) ?? []), symbol]);
    cikOf.set(symbol, cik);
  }
  if (!symbolsOf.size) throw new Error('The SEC company list is empty.');
  return { symbolsOf, cikOf };
}

const ITEMS: Record<string, string> = {
  '1.01': 'Entry into a Material Definitive Agreement',
  '1.02': 'Termination of a Material Definitive Agreement',
  '1.03': 'Bankruptcy or Receivership',
  '1.05': 'Material Cybersecurity Incidents',
  '2.01': 'Completion of Acquisition or Disposition of Assets',
  '2.02': 'Results of Operations and Financial Condition',
  '2.05': 'Costs Associated with Exit or Disposal Activities',
  '2.06': 'Material Impairments',
  '3.01': 'Notice of Delisting',
  '4.01': "Changes in Registrant's Certifying Accountant",
  '4.02': 'Non-Reliance on Previously Issued Financial Statements',
  '5.01': 'Changes in Control of Registrant',
  '5.02': 'Departure or Election of Directors or Officers',
  '7.01': 'Regulation FD Disclosure',
  '8.01': 'Other Events',
};

export type Filing = {
  accession: string;
  cik: number;
  company: string;
  form: string;
  items: string[];
  url: string;
  filedAt: string | null;
};

/** The index page of a filing; the same for every way a filing is found, so it is stored once. */
export const filingUrl = (cik: number, accession: string): string =>
  `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replaceAll('-', '')}/${accession}-index.htm`;

/** One page of "current filings" (Atom). */
export function parseCurrentFilings(xml: string): Filing[] {
  if (!/<feed[\s>]/i.test(xml)) throw new Error('The answer is not the list of current filings.');
  const filings: Filing[] = [];
  for (const entry of xml.match(/<entry>[\s\S]*?<\/entry>/g) ?? []) {
    const title = decodeEntities(/<title>([\s\S]*?)<\/title>/.exec(entry)?.[1] ?? '');
    const match = /^(8-K(?:\/A)?)\s+-\s+(.*?)\s+\((\d{10})\)/.exec(title);
    const accession = /accession-number=([\d-]{20})/.exec(entry)?.[1];
    if (!match || !accession) continue;
    const summary = decodeEntities(/<summary[^>]*>([\s\S]*?)<\/summary>/.exec(entry)?.[1] ?? '');
    const cik = Number(match[3]);
    filings.push({
      accession,
      cik,
      company: match[2],
      form: match[1],
      items: [...summary.matchAll(/Item\s+(\d\.\d\d)/g)].map((item) => item[1]),
      url: filingUrl(cik, accession),
      filedAt: isoDate(/<updated>([^<]+)</.exec(entry)?.[1] ?? ''),
    });
  }
  return filings;
}

/** A company's own list of filings (`data.sec.gov/submissions`): complete, for what a pause made us miss. */
export function parseSubmissions(json: string, since: string): Filing[] {
  const data = JSON.parse(json) as {
    cik?: unknown;
    name?: unknown;
    filings?: { recent?: Record<string, unknown[]> };
  };
  const recent = data.filings?.recent ?? {};
  const column = (name: string): unknown[] => (Array.isArray(recent[name]) ? recent[name] : []);
  const cik = Number(data.cik);
  return column('accessionNumber').flatMap((accession, row) => {
    const form = String(column('form')[row] ?? '');
    const filedAt = isoDate(String(column('acceptanceDateTime')[row] ?? ''));
    if (typeof accession !== 'string' || !form.startsWith('8-K') || !filedAt || filedAt < since) return [];
    return [
      {
        accession,
        cik,
        company: String(data.name ?? ''),
        form,
        items: String(column('items')[row] ?? '')
          .split(',')
          .filter(Boolean),
        url: filingUrl(cik, accession),
        filedAt,
      },
    ];
  });
}

/** The SEC's full-text search for "Material Cybersecurity Incidents": every company's 1.05, also after a pause. */
export const cyberSearchUrl = (from: string, to: string): string =>
  'https://efts.sec.gov/LATEST/search-index?' +
  new URLSearchParams({ q: '"Material Cybersecurity Incidents"', forms: '8-K', startdt: from, enddt: to }).toString();
export function parseCyberSearch(json: string): Filing[] {
  const hits = (JSON.parse(json) as { hits?: { hits?: { _source?: Record<string, unknown> }[] } }).hits?.hits ?? [];
  return hits.flatMap(({ _source: source }) => {
    const items = Array.isArray(source?.items) ? source.items.map(String) : [];
    const cik = Number((source?.ciks as unknown[] | undefined)?.[0]);
    const accession = String(source?.adsh ?? '');
    if (!items.includes('1.05') || !cik || !/^[\d-]{20}$/.test(accession)) return [];
    const name = String((source?.display_names as unknown[] | undefined)?.[0] ?? '');
    return [
      {
        accession,
        cik,
        company: name.replace(/\s*\(.*$/, ''),
        form: String(source?.form ?? '8-K'),
        items,
        url: filingUrl(cik, accession),
        filedAt: isoDate(String(source?.file_date ?? '')),
      },
    ];
  });
}

/** Filings worth reading: everything of the followed companies, and a material cyber incident of any company. */
export const wantedFiling = (filing: Filing, followed: Set<number>): boolean =>
  followed.has(filing.cik) || filing.items.includes('1.05');

export function filingItem(filing: Filing, symbolsOf: Map<number, string[]>): RawItem {
  const symbols = symbolsOf.get(filing.cik) ?? [];
  const items = filing.items.map((item) => `Item ${item}${ITEMS[item] ? ' ' + ITEMS[item] : ''}`);
  return {
    url: filing.url,
    title: `${filing.form}: ${filing.company}${symbols.length ? ` (${symbols.join(', ')})` : ''}${
      filing.items.length ? ' — Item ' + filing.items.join(', ') : ''
    }`,
    excerpt: items.join('; '),
    publishedAt: filing.filedAt,
    symbols,
  };
}

/** The filing's own documents (the 8-K and its press releases) listed on its index page. */
export function filingDocuments(html: string, limit = 3): string[] {
  const found: string[] = [];
  for (const row of html.match(/<tr[\s\S]*?<\/tr>/gi) ?? []) {
    const href = /href="(?:\/ix\?doc=)?(\/Archives\/edgar\/data\/[^"]+\.html?)"/i.exec(row)?.[1];
    const cells = plainText(row.replace(/<\/td>/gi, ' | '), 600);
    if (href && /\|\s*(8-K(\/A)?|EX-99[\d.]*)\s*\|/i.test(cells)) found.push('https://www.sec.gov' + href);
  }
  return [...new Set(found)].slice(0, limit);
}
