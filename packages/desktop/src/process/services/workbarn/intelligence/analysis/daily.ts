import type {
  IntelReport,
  IntelReportItem,
  IntelReportSource,
  IntelSource,
  IntelVersion,
} from '@/common/types/intelligence';
import { CATEGORY_NAMES } from '../mail/render';
import { fence, listOf, textOf, UNTRUSTED, type ModelCall } from './model';
import { proseOf } from './prose';

export type DailyEvent = {
  id: string;
  category: string;
  version: IntelVersion;
  /** An earlier version was reported before this day. */
  known: boolean;
  sources: IntelSource[];
};
type Body = Pick<
  IntelReport,
  'headline' | 'items' | 'links' | 'changes' | 'relevance' | 'tomorrow' | 'sources' | 'writtenBy'
>;

const text = { type: 'string' };
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'items', 'links', 'changes', 'relevance', 'tomorrow'],
  properties: {
    headline: text,
    items: {
      type: 'array',
      maxItems: 5,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['event', 'title', 'what', 'why'],
        properties: { event: text, title: text, what: text, why: text },
      },
    },
    links: text,
    changes: text,
    relevance: text,
    tomorrow: { type: 'array', maxItems: 5, items: text },
  },
};
const rules = (profile: string): string =>
  [
    'You write the evening report on the day for one reader, in Simplified Chinese: plain words, short sentences, conclusions first, no filler and no greeting.',
    UNTRUSTED,
    'Use only the events given (E1, E2, …). Add no fact, number or date that is not there. Say so when something is reported by one source only.',
    'headline: the day in one or two sentences; on a quiet day say that nothing major happened. items: at most five, most important first, fewer on a quiet day; event is the label. what: what happened. why: why it matters.',
    'links: how events of the day hang together, only where they really do. changes: which earlier judgement has to be revised, from events marked as updates or corrections. ' +
      'relevance: what it means for the reader below. tomorrow: concrete things to look for. Leave a part empty rather than filling it. Running text only: no lists, and no labels such as E3 outside the event field. Never advise buying or selling.',
    'THE READER: ' + (profile || 'no details given; relevance stays empty.'),
  ].join('\n\n');

/** The labels exist for the model only; the reader never saw them. */
const unlabelled = (value: unknown, limit: number): string =>
  proseOf(value, limit)
    .replace(/([（(])E\d+(?:[、,，]\s?E\d+)*[、,，]?\s?/g, '$1')
    .replace(/[（(][）)]/g, '');

/** At most four sources an event, primary ones first; taken from the stored sources, never from the model. */
function sourcesOf(events: DailyEvent[]): IntelReportSource[] {
  return events.flatMap(({ sources }) =>
    sources
      .toSorted((a, b) => Number(b.official) - Number(a.official))
      .slice(0, 4)
      .map(({ publisher, title, url, publishedAt }) => ({ publisher, title, url, publishedAt }))
  );
}
const byWeight = (events: DailyEvent[]): DailyEvent[] =>
  events.toSorted(
    (a, b) => b.version.importance - a.version.importance || b.version.visibleAt.localeCompare(a.version.visibleAt)
  );

/** The report without a model: the day's events in order of importance, in the words already checked. */
export function plainReport(events: DailyEvent[]): Body {
  const top = byWeight(events).slice(0, 5);
  return {
    headline: events.length ? `今天记录了 ${events.length} 件值得留意的事。` : '今天没有收到值得留意的大事。',
    items: top.map((event) => ({
      eventId: event.id,
      title: event.version.title,
      what: event.version.summary,
      why: event.version.impact,
    })),
    links: '',
    changes: '',
    relevance: '',
    tomorrow: top.flatMap((event) => event.version.watch.slice(0, 1)),
    sources: sourcesOf(top),
    writtenBy: 'program',
  };
}

export async function writeReport(
  call: ModelCall,
  events: DailyEvent[],
  profile: string
): Promise<{ body: Body; input: number; output: number }> {
  const given = byWeight(events).slice(0, 40);
  const blocks = given.map(({ category, version, known }, index) =>
    [
      `E${index + 1} | ${CATEGORY_NAMES[category] ?? category} | importance ${version.importance} | ${
        version.status === 'verified' ? 'verified' : 'one source only'
      }${known ? ' | update of an earlier event' : ''}${version.kind === 'correction' ? ' | correction' : ''}`,
      version.title,
      version.summary,
      ...version.facts.map((fact) => 'fact: ' + fact.text),
      ...(version.whatChanged ? ['changed: ' + version.whatChanged] : []),
      ...(version.analysis ? ['analysis: ' + version.analysis.slice(0, 400)] : []),
      ...(version.watch.length ? ['watch: ' + version.watch.join('; ')] : []),
    ].join('\n')
  );
  const answer = await call(
    'report',
    rules(profile),
    fence('events', blocks.join('\n\n') || '(no events today)'),
    SCHEMA
  );
  const row = answer.value as Record<string, unknown>;
  const chosen: DailyEvent[] = [];
  const items: IntelReportItem[] = [];
  for (const item of (Array.isArray(row.items) ? row.items : []) as Record<string, unknown>[]) {
    const event = given[Number(/^E(\d+)$/.exec(textOf(item.event, 6))?.[1]) - 1];
    if (!event || chosen.includes(event) || items.length >= 5) continue;
    chosen.push(event);
    items.push({
      eventId: event.id,
      title: unlabelled(item.title, 120) || event.version.title,
      what: unlabelled(item.what, 600) || event.version.summary,
      why: unlabelled(item.why, 400),
    });
  }
  const headline = unlabelled(row.headline, 400);
  if (!headline || (given.length > 0 && !items.length)) throw new Error('The report names none of the events.');
  return {
    body: {
      headline,
      items,
      links: unlabelled(row.links, 1500),
      changes: unlabelled(row.changes, 1000),
      relevance: profile ? unlabelled(row.relevance, 1000) : '',
      tomorrow: listOf(row.tomorrow, 5, 200, unlabelled),
      sources: sourcesOf(chosen),
      writtenBy: 'model',
    },
    input: answer.input,
    output: answer.output,
  };
}
