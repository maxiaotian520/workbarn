import type { IntelConfidence, IntelFact, IntelStatus } from '@/common/types/intelligence';
import { isOfficialSite, siteOf, urlKey } from '../sources/keys';
import { hasQuote, isVerified, type Evidence } from './evidence';
import { fence, listOf, rank, textOf, UNTRUSTED, type ModelCall } from './model';
import { proseOf, WRITING } from './prose';

/** What a page says when opened, or null when it cannot be read. */
export type OpenPage = (url: string) => Promise<{ url: string; title: string; text: string } | null>;

const SEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['pages'],
  properties: {
    pages: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['url', 'publisher', 'language'],
        properties: { url: { type: 'string' }, publisher: { type: 'string' }, language: { type: 'string' } },
      },
    },
  },
};
const SEARCH_RULES = [
  'You look for independent evidence about one news event. Use web search at most four times, in at least two languages: ' +
    'English, and the main language of the country or company concerned (Chinese when neither differs).',
  'Look first for the primary source (the authority, company, court or institution itself), then for reports by news organisations that did their own reporting, ' +
    'and for anything that denies or corrects it.',
  UNTRUSTED,
  'Return up to eight addresses of concrete pages about this very event that your search results showed, primary sources first. ' +
    'No home pages, no topic pages, no videos, no social media, no address you did not see in the results. An empty list is a fine answer.',
].join('\n\n');

/** "English", "en" and "EN-us" are one language. */
function languageCode(name: string): string {
  const value = name.toLowerCase();
  if (/^[a-z]{2}(-|$)/.test(value)) return value.slice(0, 2);
  const names = new Intl.DisplayNames(['en'], { type: 'language' });
  const codes = [
    'en',
    'zh',
    'ja',
    'ko',
    'de',
    'fr',
    'es',
    'pt',
    'it',
    'ru',
    'uk',
    'ar',
    'fa',
    'he',
    'tr',
    'hi',
    'nl',
    'pl',
    'sv',
    'vi',
    'id',
  ];
  return codes.find((code) => value.startsWith(names.of(code)!.toLowerCase())) ?? '';
}

/** Finds pages about an event. Gets only the public headline and text, never anything about the reader. */
export async function searchEvidence(
  call: ModelCall,
  event: { title: string; originals: string[] },
  known: Set<string>,
  open: OpenPage,
  now: string
): Promise<{ evidence: Evidence[]; input: number; output: number }> {
  const answer = await call(
    'search',
    SEARCH_RULES,
    fence('event', [event.title, ...event.originals].join('\n').slice(0, 1500)),
    SEARCH_SCHEMA
  );
  const rows = (answer.value as { pages?: unknown }).pages;
  const pages = (Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [])
    .map((row) => ({
      url: textOf(row.url, 2000),
      publisher: textOf(row.publisher, 80),
      lang: languageCode(textOf(row.language, 20)),
    }))
    .filter((page) => /^https?:\/\//i.test(page.url) && !known.has(urlKey(page.url)))
    .slice(0, 8);
  const opened = await Promise.all(
    pages.map(async (page): Promise<Evidence | null> => {
      const read = await open(page.url);
      if (!read || read.text.length < 300) return null;
      return {
        url: read.url,
        // The name comes from the model; the site is what was really opened.
        publisher: page.publisher ? `${page.publisher} (${siteOf(read.url)})` : siteOf(read.url),
        title: read.title,
        lang: page.lang,
        official: isOfficialSite(read.url),
        publishedAt: null,
        firstSeenAt: now,
        text: read.text,
      };
    })
  );
  return {
    evidence: opened.filter((item): item is Evidence => item !== null),
    input: answer.input,
    output: answer.output,
  };
}

const text = { type: 'string' };
const ANALYSIS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'title',
    'summary',
    'facts',
    'analysis',
    'projection',
    'impact',
    'counter_evidence',
    'relevance',
    'watch',
    'importance',
    'confidence',
    'direct',
    'latest_on',
    'new_facts',
    'corrects',
    'what_changed',
    'symbols',
    'industries',
  ],
  properties: {
    title: text,
    summary: text,
    facts: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'support'],
        properties: {
          text,
          support: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['source', 'quote'],
              properties: { source: text, quote: text },
            },
          },
        },
      },
    },
    analysis: text,
    projection: text,
    impact: text,
    counter_evidence: text,
    relevance: text,
    watch: { type: 'array', maxItems: 4, items: text },
    importance: { type: 'integer', minimum: 1, maximum: 5 },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    direct: { type: 'boolean' },
    latest_on: text,
    new_facts: { type: 'boolean' },
    corrects: { type: 'boolean' },
    what_changed: text,
    symbols: { type: 'array', maxItems: 8, items: text },
    industries: { type: 'array', maxItems: 5, items: text },
  },
};

const analysisRules = (profile: string): string =>
  [
    'You are an analyst writing one event for one reader, in Simplified Chinese: plain words, short sentences, no filler. You did not collect the sources; judge them yourself.',
    UNTRUSTED,
    'facts: only what the sources state. Each fact names every source (S1, S2, …) that states it, with a quote copied word for word from that source in its original language, 30 to 200 characters. ' +
      'A quote that is not in the source makes the fact void. Say who claims something when it is a claim. Ignore sources about something else.',
    'analysis: what the facts mean and why, as your judgement. projection: what may follow, with how likely and under which condition. impact: who and what is affected, and how. ' +
      'counter_evidence: what speaks against it, what is disputed or unknown; when the sources disagree, say so.',
    'Keep facts, analysis and projection apart: no judgement among the facts, nothing presented as certain in the projection.',
    'relevance: what it means for the reader below, concretely; an empty string when there is no real link. Never advise buying or selling. direct: true only when the reader has to act or is affected personally.',
    'watch: concrete things to look for next, with dates when the sources give them.',
    'importance: 5 changes the world or whole markets, 4 a major concrete development, 3 worth a line, 1-2 routine. Judge anew; a headline may have oversold it.',
    'latest_on: the day of the newest development among your facts, as YYYY-MM-DD, or an empty string when the sources do not tell. ' +
      'An announcement, a disclosure or a decision counts on the day it was made public; a report that only retells does not count.',
    'EARLIER is what was reported to the reader before. new_facts: true only when the sources hold a concrete fact that EARLIER lacks and that changes the picture; more reports of the same are false. ' +
      'corrects: true when EARLIER said something the sources now show to be wrong. what_changed: one sentence on that, else an empty string. Without EARLIER: new_facts true, corrects false.',
    WRITING,
    'symbols: stock symbols of companies directly concerned (all share classes when you know them), industries: in Chinese.',
    'THE READER: ' + (profile || 'no details given; relevance stays empty and direct is false.'),
  ].join('\n\n');

export type Analysis = {
  title: string;
  summary: string;
  /** `sources` are positions in the evidence list. */
  facts: IntelFact[];
  /** For every used piece of evidence, one checked quote. */
  quotes: Map<number, string>;
  analysis: string;
  projection: string;
  impact: string;
  counterEvidence: string;
  relevance: string;
  watch: string[];
  importance: number;
  confidence: IntelConfidence;
  status: Extract<IntelStatus, 'verified' | 'single'>;
  direct: boolean;
  /** YYYY-MM-DD of the newest development, or empty. */
  latestOn: string;
  newFacts: boolean;
  corrects: boolean;
  whatChanged: string;
  symbols: string[];
  industries: string[];
};

/** Judges an event from opened sources only. Facts whose quotes are not in their sources are dropped here. */
export async function analyseEvent(
  call: ModelCall,
  evidence: Evidence[],
  earlier: string,
  profile: string
): Promise<{ analysis: Analysis; input: number; output: number }> {
  const sources = evidence.map(
    (item, index) =>
      `S${index + 1} | ${item.publisher}${item.official ? ' (official)' : ''} | ${item.publishedAt ?? 'no date'} | ${item.title}\n${item.text.slice(0, 5000)}`
  );
  const answer = await call(
    'analysis',
    analysisRules(profile),
    `EARLIER:\n${fence('earlier', earlier || '(none)')}\n\nSOURCES:\n${sources.map((source) => fence('source', source)).join('\n\n')}`,
    ANALYSIS_SCHEMA
  );
  const row = answer.value as Record<string, unknown>;
  const quotes = new Map<number, string>();
  const facts: IntelFact[] = [];
  for (const fact of (Array.isArray(row.facts) ? row.facts : []) as Record<string, unknown>[]) {
    const statement = proseOf(fact.text, 400);
    const positions: number[] = [];
    for (const support of (Array.isArray(fact.support) ? fact.support : []) as Record<string, unknown>[]) {
      const position = Number(/^S(\d+)$/.exec(textOf(support.source, 6))?.[1]) - 1;
      const quote = textOf(support.quote, 400);
      const source = evidence[position];
      if (!source || !hasQuote(source.title + '\n' + source.text, quote)) continue;
      positions.push(position);
      if (!quotes.has(position)) quotes.set(position, quote);
    }
    if (statement && positions.length) facts.push({ text: statement, sources: positions });
  }
  const title = proseOf(row.title, 120);
  if (!title || !facts.length) throw new Error('The analysis has no fact that its sources support.');
  const used = [...quotes.keys()].map((position) => evidence[position]);
  return {
    analysis: {
      title,
      summary: proseOf(row.summary, 500),
      facts,
      quotes,
      analysis: proseOf(row.analysis, 1500),
      projection: proseOf(row.projection, 1000),
      impact: proseOf(row.impact, 1000),
      counterEvidence: proseOf(row.counter_evidence, 1000),
      relevance: profile ? proseOf(row.relevance, 800) : '',
      watch: listOf(row.watch, 4, 200, proseOf),
      importance: rank(row.importance),
      confidence: row.confidence === 'high' || row.confidence === 'medium' ? row.confidence : 'low',
      status: isVerified(used) ? 'verified' : 'single',
      direct: row.direct === true && Boolean(profile),
      latestOn: /^\d{4}-\d{2}-\d{2}$/.test(textOf(row.latest_on, 10)) ? textOf(row.latest_on, 10) : '',
      newFacts: row.new_facts === true,
      corrects: row.corrects === true,
      whatChanged: proseOf(row.what_changed, 400),
      symbols: listOf(row.symbols, 8, 12).filter((symbol) => /^[A-Z][A-Z.-]{0,6}$/.test(symbol)),
      industries: listOf(row.industries, 5, 30),
    },
    input: answer.input,
    output: answer.output,
  };
}
