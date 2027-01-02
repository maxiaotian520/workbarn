import type { IntelOutlook } from '@/common/types/intelligence';
import { fence, textOf, UNTRUSTED, type ModelCall } from './model';
import { shortOf, WRITING } from './prose';

/** Events judged in one call. */
export const OUTLOOK_BATCH = 8;
/** Most characters of one of the three parts. */
const PART = 320;

export type OutlookEvent = {
  category: string;
  title: string;
  summary: string;
  status: string;
  facts: string[];
  take: string;
  impact: string;
  symbols: string[];
};

const text = { type: 'string' };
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
        required: ['event', 'industry', 'market', 'future'],
        properties: { event: text, industry: text, market: text, future: text },
      },
    },
  },
};

const RULES = [
  'You write the deeper analysis behind short news items, in Simplified Chinese: plain words, short sentences, no filler. The reader has already read the item; do not repeat it.',
  UNTRUSTED,
  'Answer for every event (E1, E2, …), each part three to five sentences, 130 to 220 characters: give the reasoning step by step, not only the conclusion. Shorter only when there is really nothing more to say; never pad.',
  'industry: which industries and which links of the chain (suppliers, makers, customers, rivals) gain or lose, through what mechanism, and how soon.',
  'market: the effect on listed companies and sectors: who is exposed, in which direction, by what mechanism (sales, cost, valuation, sentiment), short-term or lasting, large or small. ' +
    'Name a company with its stock symbol only when you are sure of both and the link is direct. Many events move no stock: then say so in one sentence and why, instead of constructing a link.',
  'future: how these industries may look in the next one to five years if this continues, how likely that is, what it depends on, and what would prove it wrong.',
  'All of this is judgement: word it so, and let a weak basis (one source, a demonstration, a preprint, a company claim) show in how far you go. ' +
    'You may use general knowledge of industries, but state no price, share move, market size or other number that is not in the event, and do not say that something already happened unless the event says it. Never advise buying, selling or holding.',
  WRITING,
].join('\n\n');

/** One answer for each event, in the same order; null where the model gave none. */
export async function writeOutlooks(call: ModelCall, events: OutlookEvent[]): Promise<(IntelOutlook | null)[]> {
  const blocks = events.map((event, index) =>
    [
      `E${index + 1} | ${event.category} | ${event.status}${event.symbols.length ? ' | ' + event.symbols.join(', ') : ''}`,
      event.title,
      event.summary,
      ...event.facts.map((fact) => 'fact: ' + fact),
      ...(event.take ? ['view so far: ' + event.take] : []),
      ...(event.impact ? ['impact so far: ' + event.impact] : []),
    ].join('\n')
  );
  const answer = await call('outlook', RULES, fence('events', blocks.join('\n\n')), SCHEMA);
  const rows = (answer.value as { items?: unknown }).items;
  if (!Array.isArray(rows)) throw new Error('The outlook answer has no list.');
  const found: (IntelOutlook | null)[] = events.map((): IntelOutlook | null => null);
  for (const row of rows as Record<string, unknown>[]) {
    const position = Number(/^E(\d+)$/.exec(textOf(row?.event, 6))?.[1]) - 1;
    if (!(position in found) || found[position]) continue;
    const outlook = {
      industry: shortOf(row.industry, PART),
      market: shortOf(row.market, PART),
      future: shortOf(row.future, PART),
    };
    if (outlook.industry || outlook.market || outlook.future) found[position] = outlook;
  }
  if (found.every((outlook) => !outlook)) throw new Error('The outlook answer names none of the events.');
  return found;
}
