import { INTEL_CATEGORIES, type IntelCategory } from '@/common/types/intelligence';
import { sourceById } from '../sources/catalog';
import type { ArticleRow } from '../store/IntelStore';
import { fence, rank, textOf, UNTRUSTED, type ModelCall } from './model';
import { proseOf, WRITING } from './prose';

export const BATCH = 50;

export type Sorted = {
  article: ArticleRow;
  category: IntelCategory;
  importance: number;
  title: string;
  summary: string;
  /** A known event's id, or `new-<n>`: articles of one batch with the same label report one event. */
  event: string;
  addsFact: boolean;
  direct: boolean;
};
export type KnownEvent = { id: string; title: string; summary: string };

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['n', 'category', 'importance', 'title', 'summary', 'event', 'adds_fact', 'direct'],
        properties: {
          n: { type: 'integer' },
          category: { type: 'string', enum: [...INTEL_CATEGORIES] },
          importance: { type: 'integer', minimum: 1, maximum: 5 },
          title: { type: 'string' },
          summary: { type: 'string' },
          event: { type: 'string' },
          adds_fact: { type: 'boolean' },
          direct: { type: 'boolean' },
        },
      },
    },
  },
};

export const triageInstructions = (profile: string): string =>
  [
    'You sort incoming news for one reader. Return only the articles of importance 3 or more; leave the others out.',
    UNTRUSTED,
    'importance: 5 = changes the world or whole markets (war begins, a central bank surprises, a leading AI lab ships a new generation). ' +
      '4 = a major, concrete development that an informed reader should know today: a frontier model release, a rate decision, ' +
      'a large merger, a mass-exploited vulnerability, a material cyber incident at a large company, a decisive military or diplomatic move, ' +
      'a landmark medical result or approval. 3 = worth a line on a page. 1-2 = routine, opinion, listicle, rumour without a source, ' +
      'sport, celebrity, lifestyle, local crime, product deals, minor updates.',
    'Be strict: on a normal day fewer than ten articles in a thousand are a 4 and most days have no 5. Judge the event, not how loud the headline is. ' +
      'An article that retells or comments on something from earlier days is worth only what is new in it.',
    `category: ${INTEL_CATEGORIES.join(', ')}. ai = models, labs, AI policy; tech = software, open source, hardware; science = research, medicine, health, space; ` +
      'dental = dentistry and oral health; economy = macro, central banks, markets; world = geopolitics, war, defence, disasters; ' +
      'business = companies, deals, filings; cyber = security incidents and vulnerabilities.',
    'event: when the article reports an event of the KNOWN list, its label (for example K3). Otherwise new-1, new-2, …; articles of this batch about the same event get the same label. ' +
      'Different events about the same subject or company are different events.',
    'adds_fact: true when it states a concrete fact the known event does not have yet (a number, a decision, a confirmation, a denial, a consequence). A rewrite, reaction or commentary is false. For a new event: true.',
    'direct: true only when the reader below would have to act on it or is affected personally, not merely interested.',
    'title and summary: Simplified Chinese, plain and exact. summary is one or two sentences and says only what the article text says. Keep names, symbols and numbers exactly.',
    WRITING,
    'THE READER: ' + (profile || 'no details given; direct is always false.'),
  ].join('\n\n');

/** Sorts one batch. Rows the model leaves out are minor; labels it makes up are treated as new events. */
export async function triage(
  call: ModelCall,
  articles: ArticleRow[],
  known: KnownEvent[],
  profile: string
): Promise<{ sorted: Sorted[]; input: number; output: number }> {
  const list = articles.map((article, index) => {
    const source = sourceById(article.source_id);
    return `[${index + 1}] ${source?.name ?? article.source_id}${source?.official ? ' (official)' : ''} | ${
      article.published_at?.slice(0, 16) ?? 'no date'
    } | ${article.title}\n${article.excerpt.slice(0, 350).replace(/\s+/g, ' ')}`;
  });
  const events = known.map((event, index) => `K${index + 1} ${event.title} — ${event.summary.slice(0, 160)}`);
  const answer = await call(
    'triage',
    triageInstructions(profile),
    `KNOWN events of the last days:\n${fence('known', events.join('\n') || '(none)')}\n\nARTICLES:\n${fence(
      'articles',
      list.join('\n\n')
    )}`,
    SCHEMA
  );
  const rows = (answer.value as { items?: unknown }).items;
  if (!Array.isArray(rows)) throw new Error('The sorting answer has no list.');
  const seen = new Set<number>();
  const sorted: Sorted[] = [];
  for (const row of rows as Record<string, unknown>[]) {
    const position = Number(row?.n) - 1;
    const article = articles[position];
    if (!article || seen.has(position)) continue;
    seen.add(position);
    const importance = rank(row.importance);
    const title = proseOf(row.title, 160);
    if (importance < 3 || !title) continue;
    const category = INTEL_CATEGORIES.find((name) => name === row.category) ?? sourceById(article.source_id)?.category;
    const label = textOf(row.event, 40);
    const old = /^K(\d+)$/.exec(label);
    const event = old ? known[Number(old[1]) - 1] : undefined;
    sorted.push({
      article,
      category: category ?? 'world',
      importance,
      title,
      summary: proseOf(row.summary, 500),
      event: event?.id ?? (/^new-\d+$/.test(label) ? label : `new-x${position}`),
      addsFact: row.adds_fact !== false,
      direct: row.direct === true && Boolean(profile),
    });
  }
  return { sorted, input: answer.input, output: answer.output };
}
