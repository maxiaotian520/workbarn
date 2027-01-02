import { describe, expect, it } from 'vitest';
import {
  filingDocuments,
  filingItem,
  parseCompanies,
  parseCurrentFilings,
  parseCyberSearch,
  parseSubmissions,
  wantedFiling,
} from '@process/services/workbarn/intelligence/sources/edgar';
import { fetchPage, isPublicAddress, readableText } from '@process/services/workbarn/intelligence/sources/fetch';
import { isOfficialSite, siteOf, titleKey, urlKey } from '@process/services/workbarn/intelligence/sources/keys';
import { parseKev, parseNewsLinks, parsePapers } from '@process/services/workbarn/intelligence/sources/other';
import { parseFeed } from '@process/services/workbarn/intelligence/sources/parse';
import { isUrgent, parsePush } from '@process/services/workbarn/intelligence/sources/push';
import { placeItem } from '@process/services/workbarn/intelligence/sources/collect';

describe('feeds', () => {
  it('reads RSS with CDATA, escaped markup and tracking links', () => {
    const [item] = parseFeed(
      `<rss><channel><item><title><![CDATA[A & B <b>win</b>]]></title><link>https://www.example.com/a/?utm_source=rss&amp;id=2</link>
       <description>&lt;p&gt;Five &amp;amp; six&lt;/p&gt;&lt;script&gt;x()&lt;/script&gt;</description><pubDate>Wed, 30 Dec 2026 12:00:00 GMT</pubDate></item></channel></rss>`,
      'https://www.example.com/feed'
    );
    expect(item).toEqual({
      url: 'https://www.example.com/a/?utm_source=rss&id=2',
      title: 'A & B win',
      excerpt: 'Five & six',
      publishedAt: '2026-12-30T12:00:00.000Z',
    });
    expect(urlKey(item.url)).toBe('example.com/a?id=2');
  });
  it('reads Atom, takes the alternate link and refuses other schemes', () => {
    const feed = (href: string): string =>
      `<feed><entry><title>T</title><link rel="self" href="https://e.com/self"/><link rel="alternate" href="${href}"/><updated>2026-12-30T01:00:00Z</updated></entry></feed>`;
    expect(parseFeed(feed('/post'), 'https://e.com/x')[0].url).toBe('https://e.com/post');
    expect(parseFeed(feed('javascript:alert(1)'), 'https://e.com/x')).toEqual([]);
  });
  it('treats an error page as a failure, and an empty feed as nothing new', () => {
    expect(() => parseFeed('<html><body>Access denied</body></html>', 'https://e.com')).toThrow(/not a feed/);
    expect(parseFeed('<rss><channel></channel></rss>', 'https://e.com')).toEqual([]);
  });
});

describe('identity', () => {
  it('sees through copies, and tells sites and officials apart', () => {
    expect(titleKey('Fed raises rates — Reuters')).toBe(titleKey('FED raises rates'));
    expect(siteOf('https://news.bbc.co.uk/x')).toBe('bbc.co.uk');
    expect(isOfficialSite('https://www.federalreserve.gov/x')).toBe(true);
    expect(isOfficialSite('https://www.gov.uk/x')).toBe(true);
    expect(isOfficialSite('https://sec.gov.example.com/x')).toBe(false);
    expect(isOfficialSite('https://notun.org/x')).toBe(false);
  });
});

describe('SEC filings', () => {
  const companies = parseCompanies(
    JSON.stringify({
      0: { cik_str: 1652044, ticker: 'GOOGL' },
      1: { cik_str: 1652044, ticker: 'GOOG' },
      2: { cik_str: 1045810, ticker: 'NVDA' },
    })
  );
  const entry = (name: string, cik: string, items: string): string =>
    `<entry><title>8-K - ${name} (${cik}) (Filer)</title><summary type="html">${items}</summary><updated>2026-12-29T17:29:53-05:00</updated><id>urn:tag:sec.gov,2008:accession-number=0001652044-26-000091</id></entry>`;
  it('knows a company by its number, so both share classes are on the filing', () => {
    expect(companies.cikOf.get('GOOG')).toBe(companies.cikOf.get('GOOGL'));
    const [filing] = parseCurrentFilings(
      `<feed>${entry('Alphabet Inc.', '0001652044', '&lt;br&gt;Item 1.05: Material Cybersecurity Incidents')}</feed>`
    );
    expect(filing.items).toEqual(['1.05']);
    const item = filingItem(filing, companies.symbolsOf);
    expect(item.symbols).toEqual(['GOOGL', 'GOOG']);
    expect(item.title).toBe('8-K: Alphabet Inc. (GOOGL, GOOG) — Item 1.05');
    expect(item.url).toBe(
      'https://www.sec.gov/Archives/edgar/data/1652044/000165204426000091/0001652044-26-000091-index.htm'
    );
  });
  it('takes every filing of followed companies, and a cyber incident of any company', () => {
    const [small, cyber] = parseCurrentFilings(
      `<feed>${entry('Small Co', '0000000009', 'Item 5.07: Votes')}${entry('Other Co', '0000000008', 'Item 1.05: x')}</feed>`
    );
    expect(wantedFiling(small, new Set([1652044]))).toBe(false);
    expect(wantedFiling(small, new Set([9]))).toBe(true);
    expect(wantedFiling(cyber, new Set())).toBe(true);
  });
  it('finds the same filing again in the lists used after a pause, under the same address', () => {
    const [listed] = parseSubmissions(
      JSON.stringify({
        cik: '1652044',
        name: 'Alphabet Inc.',
        filings: {
          recent: {
            accessionNumber: ['0001652044-26-000091', '0001652044-26-000050'],
            form: ['8-K', '8-K'],
            items: ['1.05', '2.02'],
            acceptanceDateTime: ['2026-12-29T22:29:53.000Z', '2026-10-01T00:00:00.000Z'],
          },
        },
      }),
      '2026-12-28T00:00:00.000Z'
    );
    const [searched] = parseCyberSearch(
      JSON.stringify({
        hits: {
          hits: [
            {
              _source: {
                ciks: ['0001652044'],
                adsh: '0001652044-26-000091',
                items: ['1.05'],
                display_names: ['Alphabet Inc.  (GOOG)  (CIK 1)'],
                file_date: '2026-12-29',
              },
            },
            { _source: { ciks: ['0000000008'], adsh: '0001493152-26-058867', items: ['7.01'], display_names: ['X'] } },
          ],
        },
      })
    );
    expect(listed.url).toBe(searched.url);
    expect(searched.company).toBe('Alphabet Inc.');
  });
  it('lists the documents of a filing from its index page', () => {
    const html = `<table><tr><td>1</td><td>8-K</td><td><a href="/ix?doc=/Archives/edgar/data/1/2/goog.htm">goog.htm</a></td><td>8-K</td></tr>
      <tr><td>2</td><td>x</td><td><a href="/Archives/edgar/data/1/2/logo.jpg">logo</a></td><td>GRAPHIC</td></tr></table>`;
    expect(filingDocuments(html)).toEqual(['https://www.sec.gov/Archives/edgar/data/1/2/goog.htm']);
  });
});

describe('other sources', () => {
  it('reads exploited vulnerabilities and announcement pages', () => {
    const [kev] = parseKev(
      JSON.stringify({
        vulnerabilities: [
          { cveID: 'CVE-2026-1234', vendorProject: 'V', product: 'P', vulnerabilityName: 'N', dateAdded: '2026-12-30' },
          { cveID: 'bad' },
        ],
      })
    );
    expect(kev.url).toBe('https://nvd.nist.gov/vuln/detail/CVE-2026-1234');
    const links = parseNewsLinks(
      '<a href="/news/policy">Policy</a><a href="/news/new-model"><h3>Introducing a new model</h3><time>Dec 21, 2026</time></a>',
      'https://www.anthropic.com/news'
    );
    expect(links).toHaveLength(1);
    expect(links[0].title).toBe('Introducing a new model');
    expect(() => parseNewsLinks('<p>redesigned</p>', 'https://www.anthropic.com/news')).toThrow(/layout/);
  });
  it('reads papers and links them by their DOI', () => {
    const papers = parsePapers(
      JSON.stringify({
        resultList: {
          result: [
            {
              id: '1',
              source: 'MED',
              doi: '10.1/x',
              title: 'Zirconia crowns.',
              abstractText: '<h4>Aim</h4>To test.',
              firstPublicationDate: '2026-12-29',
              journalInfo: { journal: { title: 'Journal of Dentistry' } },
            },
            { id: '2', source: 'MED', title: 'No DOI' },
            { id: '3' },
          ],
        },
      })
    );
    expect(papers.map((paper) => paper.url)).toEqual(['https://doi.org/10.1/x', 'https://europepmc.org/article/MED/2']);
    expect(papers[0].excerpt).toContain('Journal of Dentistry');
    expect(papers[0].excerpt).not.toContain('<');
    expect(() => parsePapers('{}')).toThrow(/list of papers/);
  });
  it('labels a biomedical preprint before its abstract, without implying peer review', () => {
    const [paper] = parsePapers(
      JSON.stringify({
        resultList: {
          result: [
            {
              id: '7',
              source: 'PPR',
              title: 'A delivery method',
              abstractText: 'An early experiment.',
            },
          ],
        },
      })
    );
    expect(paper.excerpt).toBe('Preprint (not peer-reviewed). An early experiment.');
    expect(paper.url).toBe('https://europepmc.org/article/PPR/7');
  });
  it('takes only new posts of the followed accounts from the push stream', () => {
    const names = new Map([['did:plc:r', 'Reuters']]);
    const post = (patch: object, record: object = {}): string =>
      JSON.stringify({
        did: 'did:plc:r',
        time_us: 1798653600000000,
        kind: 'commit',
        commit: {
          operation: 'create',
          collection: 'app.bsky.feed.post',
          rkey: 'k',
          record: { text: 'Breaking: x happens', ...record },
        },
        ...patch,
      });
    expect(parsePush(post({}), names)?.item.publishedAt).toBe('2026-12-30T18:00:00.000Z');
    expect(parsePush(post({ did: 'did:plc:other' }), names)).toBeNull();
    expect(parsePush(post({}, { reply: {} }), names)).toBeNull();
    expect(parsePush('nonsense', names)).toBeNull();
    const linked = parsePush(
      post({}, { embed: { external: { uri: 'https://www.reuters.com/a', title: 'Headline here' } } }),
      names
    );
    expect(linked?.item).toMatchObject({ url: 'https://www.reuters.com/a', title: 'Headline here' });
    expect(isUrgent(linked!.item)).toBe(true);
  });
});

describe('opening outside pages', () => {
  it('knows which addresses are public', () => {
    for (const address of [
      '127.0.0.1',
      '10.1.2.3',
      '192.168.1.1',
      '100.77.140.59',
      '169.254.169.254',
      '::1',
      'fe80::1',
      'fd00::1',
      '::ffff:10.0.0.1',
    ])
      expect(isPublicAddress(address), address).toBe(false);
    for (const address of ['8.8.8.8', '2606:4700::1111']) expect(isPublicAddress(address), address).toBe(true);
  });
  it('never opens addresses inside the network, with a port, or with a sign-in', async () => {
    for (const url of [
      'https://127.0.0.1/',
      'https://localhost/',
      'https://[::1]/',
      'https://e.com:8787/',
      'https://u:p@e.com/',
      'file:///c:/x',
      'ftp://e.com/',
    ])
      await expect(fetchPage(url), url).rejects.toThrow();
  });
  it('keeps the article and drops menus and scripts', () => {
    const body = 'The committee decided to raise the rate. '.repeat(20);
    const text = readableText(
      `<body><nav>Menu</nav><script>bad()</script><article><p>${body}</p></article><footer>Foot</footer></body>`
    );
    expect(text).toContain('The committee decided');
    expect(text).not.toMatch(/Menu|bad|Foot/);
  });
});

describe('what counts as news', () => {
  const now = new Date('2026-12-30T18:00:00Z');
  const at = (publishedAt: string | null, lastOkAt: string | null) =>
    placeItem(
      { url: 'x', title: 't', excerpt: '', publishedAt },
      { now, startedAt: lastOkAt, lastOkAt, intervalMinutes: 20 }
    );
  it('puts everything of the first read into the archive', () => {
    expect(at('2026-12-30T17:59:00Z', null)).toEqual({ state: 'history', delayedMinutes: 0 });
  });
  it('takes new items on time without a mark, and old ones as history', () => {
    expect(at('2026-12-30T17:50:00Z', '2026-12-30T17:40:00Z')).toEqual({ state: 'new', delayedMinutes: 0 });
    expect(at('2026-12-20T00:00:00Z', '2026-12-30T17:40:00Z').state).toBe('history');
  });
  it('makes up for an absence and says how late it is', () => {
    expect(at('2026-12-30T10:00:00Z', '2026-12-30T08:00:00Z')).toEqual({ state: 'new', delayedMinutes: 480 });
    expect(at(null, '2026-12-30T08:00:00Z').delayedMinutes).toBe(600);
    // Five days away: what came out in between is still made up.
    expect(at('2026-12-26T18:00:00Z', '2026-12-25T18:00:00Z')).toEqual({ state: 'new', delayedMinutes: 4 * 24 * 60 });
  });
});
