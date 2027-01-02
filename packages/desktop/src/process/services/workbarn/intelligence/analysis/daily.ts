import {
  BRIEF,
  briefOf,
  type IntelReport,
  type IntelReportItem,
  type IntelReportSource,
  type IntelSource,
  type IntelVersion,
} from '@/common/types/intelligence';
import { CATEGORY_NAMES } from '../mail/render';
import { fence, listOf, textOf, UNTRUSTED, type ModelCall } from './model';
import { proseOf, shortOf } from './prose';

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
    tomorrow: { type: 'array', maxItems: 3, items: text },
  },
};
const rules = (profile: string): string =>
  [
    'You write the evening report on the day for one reader, in Simplified Chinese: plain words, short sentences, conclusions first, no filler and no greeting.',
    UNTRUSTED,
    'Use only the events given (E1, E2, …). Add no fact, number or date that is not there. Say so when something is reported by one source only.',
    'It is a list of news briefs, not an article: the reader opens the original for details. Say each thing once, no background. ' +
      'headline: the day in one sentence of at most 50 characters; on a quiet day say that nothing major happened. items: at most five, most important first, fewer on a quiet day; event is the label. ' +
      'title: at most 30 characters. what: what happened, one or two short sentences, at most 70 characters. why: your view and the impact in one sentence, at most 50 characters.',
    'Consider a concrete early AI, robotics, biotechnology, genetics or physics signal at importance 3 alongside major headlines. ' +
      'If one adds useful information, include the strongest one within the five items; do not invent one on a quiet day. ' +
      'Keep its evidence stage and uncertainty explicit; an interesting preprint or demonstration is not an established breakthrough.',
    'links: how events of the day hang together, only where they really do. changes: which earlier judgement has to be revised, from events marked as updates or corrections. ' +
      'relevance: what it means for the reader below. tomorrow: concrete things to look for. These four are usually empty; where one is really needed it is one sentence of at most 50 characters (tomorrow: at most three, 30 characters each), and never repeats an item. No labels such as E3 outside the event field. Never advise buying or selling.',
    'THE READER: ' + (profile || 'no details given; relevance stays empty.'),
  ].join('\n\n');

/** The labels exist for the model only; the reader never saw them. */
const unlabelled = (value: unknown, limit: number): string =>
  shortOf(
    proseOf(value, 2000)
      .replace(/([（(])E\d+(?:[、,，]\s?E\d+)*[、,，]?\s?/g, '$1')
      .replace(/[（(][）)]/g, ''),
    limit
  );

/** At most two sources an event, primary ones first; taken from the stored sources, never from the model. */
function sourcesOf(events: DailyEvent[]): IntelReportSource[] {
  return events.flatMap(({ sources }) =>
    sources
      .toSorted((a, b) => Number(b.official) - Number(a.official))
      .slice(0, 2)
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
      what: briefOf(event.version.summary, BRIEF.summary),
      why: briefOf(event.version.analysis || event.version.impact, BRIEF.take),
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
  const ordered = byWeight(events);
  // Leave room for a few early research signals even on days with many general headlines.
  const early = ordered
    .filter((event) => ['ai', 'science'].includes(event.category) && event.version.importance === 3)
    .slice(0, 4);
  const given = [...new Set([...ordered.slice(0, 40 - early.length), ...early])];
  for (const event of ordered) {
    if (given.length >= 40) break;
    if (!given.includes(event)) given.push(event);
  }
  const blocks = given.map(({ category, version, known }, index) =>
    [
      `E${index + 1} | ${CATEGORY_NAMES[category] ?? category} | importance ${version.importance} | ${
        version.status === 'verified' || version.status === 'corrected' ? 'verified' : 'one source only'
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
      what: unlabelled(item.what, BRIEF.summary) || briefOf(event.version.summary, BRIEF.summary),
      why: unlabelled(item.why, BRIEF.take),
    });
  }
  const headline = unlabelled(row.headline, 90);
  if (!headline || (given.length > 0 && !items.length)) throw new Error('The report names none of the events.');
  return {
    body: {
      headline,
      items,
      links: unlabelled(row.links, BRIEF.take),
      changes: unlabelled(row.changes, BRIEF.take),
      relevance: profile ? unlabelled(row.relevance, BRIEF.relevance) : '',
      tomorrow: listOf(row.tomorrow, 3, 60, unlabelled),
      sources: sourcesOf(chosen),
      writtenBy: 'model',
    },
    input: answer.input,
    output: answer.output,
  };
}
