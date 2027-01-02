import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Harness, item, judged, pageWith, row } from './harness';
import { CATALOG } from '@process/services/workbarn/intelligence/sources/catalog';
import { Collector } from '@process/services/workbarn/intelligence/sources/collect';

const FACT = 'The company released the model today.';
let h: Harness;
beforeEach(() => {
  h = new Harness();
  h.allow();
  h.store.setMeta('collecting_since', '2026-12-30T05:00:00.000Z');
});
afterEach(() => h.dispose());

/** One major event from an official source, checked and analysed. */
async function major(url = 'https://openai.com/a', quote = FACT): Promise<void> {
  h.pages.set(url, pageWith(quote));
  h.incoming = [item(url, 'Model released ' + url)];
  h.answers.triage = () => ({ items: [row(1)] });
  h.answers.search = () => ({ pages: [] });
  h.answers.analysis = () => judged(quote);
  await h.engine.tick();
}
const versions = (): { version: number; kind: string; status: string }[] =>
  h.store.all('SELECT version, kind, status FROM event_versions ORDER BY event_id, version');

describe('a round', () => {
  it('collects a quiet robotics paper without requiring promotional keywords, then lists it without a flash', async () => {
    const source = CATALOG.find((entry) => entry.id === 'arxiv')!;
    h.store.sourceOk(source.id, '2026-12-30T17:40:00.000Z', { fresh: false });
    const collector = new Collector(
      h.store,
      h.dir,
      () => h.config,
      async () => ({
        status: 'ok',
        etag: '',
        lastModified: '',
        body:
          '<rss><channel><item><title>Tactile transfer for dexterous manipulation</title>' +
          '<link>https://arxiv.org/abs/2612.12345</link><description>A measured transfer result using fewer demonstrations.</description>' +
          '<pubDate>2026-12-30T17:50:00Z</pubDate></item></channel></rss>',
      }),
      [source]
    );
    expect((await collector.round(() => h.now)).fresh).toBe(1);
    h.answers.triage = () => ({
      items: [row(1, { importance: 3, category: 'ai', summary: '预印本报告了触觉迁移实验，尚待独立复现。' })],
    });
    await h.engine.sortWaiting();
    expect(h.reader((reader) => reader.feed({})).events).toMatchObject([
      { category: 'ai', importance: 3, status: 'single' },
    ]);
    // An item that is not analysed in depth still says what to think of it.
    const [{ id }] = h.reader((reader) => reader.feed({})).events;
    expect(h.reader((reader) => reader.event(id))!.versions[0]).toMatchObject({ analysis: '看法1', impact: '影响1' });
    expect(h.sent).toEqual([]);
  });

  it('gives a small research source a turn behind a flood of other articles, keeping FIFO within each source', () => {
    const add = (source: string, title: string): void => {
      h.store.addArticle(source, item('https://example.com/' + title, title), {
        now: h.now.toISOString(),
        via: 'poll',
        state: 'new',
        delayedMinutes: 0,
      });
    };
    for (let n = 0; n < 120; n++) add('arxiv', 'Paper ' + n);
    add('nature-genetics', 'An unobtrusive gene-delivery measurement');
    add('ieee-robotics', 'A new humanoid demonstration');
    const waiting = h.store.waiting(50);
    expect(waiting.map((article) => article.source_id)).toContain('nature-genetics');
    expect(waiting.filter((article) => article.source_id === 'arxiv').map((article) => article.title)).toEqual(
      Array.from({ length: 48 }, (_, n) => 'Paper ' + n)
    );
    expect(h.store.waiting(0)).toEqual([]);
  });

  it('keeps the experiment details past a long abstract introduction for the sorting model', async () => {
    const detail = 'A controlled experiment reduced delivery errors by 20 percent.';
    h.incoming = [
      { ...item('https://example.com/research', 'Gene delivery'), excerpt: 'Background. '.repeat(45) + detail },
    ];
    h.answers.triage = () => ({ items: [] });
    await h.engine.tick();
    expect(h.calls[0].input).toContain(detail);
    expect(versions()).toEqual([]);
  });

  it('asks no model when nothing is new', async () => {
    await h.engine.tick();
    h.later(20);
    await h.engine.tick();
    expect(h.calls).toEqual([]);
    expect(h.store.all('SELECT id FROM runs')).toHaveLength(2);
  });

  it('checks, analyses and mails a major event at once, also at night', async () => {
    h.now = new Date('2026-12-30T11:00:00Z'); // 03:00 in Los Angeles
    await major();
    expect(h.calls.map((call) => call.role)).toEqual(['triage', 'search', 'analysis']);
    expect(versions()).toEqual([{ version: 1, kind: 'new', status: 'verified' }]);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].subject).toMatch(/^\[Intelligence\] 快讯｜标题 #IN[0-9a-f]{10}$/);
    for (const part of ['看法', '分析', '影响', '与你有关', '原文']) expect(h.sent[0].html).toContain(part);
    const [event] = h.reader((reader) => reader.feed({})).events;
    expect(event).toMatchObject({ title: '标题', sourceCount: 1, status: 'verified', symbols: ['NVDA'] });
    expect(event.mailedAt).not.toBeNull();
  });

  it('keeps the reader out of the web search', async () => {
    h.config.profile = 'SECRET-PROFILE';
    await major();
    const search = h.calls.find((call) => call.role === 'search')!;
    expect(search.input + search.instructions).not.toContain('SECRET-PROFILE');
    expect(h.calls.find((call) => call.role === 'analysis')!.instructions).toContain('SECRET-PROFILE');
  });

  it('sorts away what does not matter without storing an event', async () => {
    h.incoming = [item('https://e.com/1', 'Celebrity news of the day')];
    h.answers.triage = () => ({ items: [] });
    await h.engine.tick();
    expect(h.store.waitingCount()).toBe(0);
    expect(versions()).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it('lists events of middling importance without analysing or mailing them', async () => {
    h.incoming = [item('https://e.com/1', 'Something worth a line')];
    h.answers.triage = () => ({ items: [row(1, { importance: 3 })] });
    await h.engine.tick();
    expect(h.calls.map((call) => call.role)).toEqual(['triage']);
    expect(versions()).toHaveLength(1);
    expect(h.sent).toEqual([]);
  });
});

describe('old stories', () => {
  const told = async (latestOn: string, publishedAt: string): Promise<void> => {
    h.pages.set('https://openai.com/a', pageWith(FACT));
    h.incoming = [{ ...item('https://openai.com/a', 'Model released'), publishedAt }];
    h.answers.triage = () => ({ items: [row(1)] });
    h.answers.search = () => ({ pages: [] });
    h.answers.analysis = () => judged(FACT, { latest_on: latestOn });
    await h.engine.tick();
    expect(versions()).toHaveLength(1);
  };
  it('are shown but not mailed when an article retells what happened days before', async () => {
    await told('2026-12-27', '2026-12-30T17:00:00Z');
    expect(h.sent).toEqual([]);
  });
  it('are mailed when only the computer was away', async () => {
    await told('2026-12-27', '2026-12-27T17:00:00Z');
    expect(h.sent).toHaveLength(1);
  });
  it('are mailed when the day is not known', async () => {
    await told('', '2026-12-30T17:00:00Z');
    expect(h.sent).toHaveLength(1);
  });
});

describe('the same event again', () => {
  it('takes a syndicated copy as a further source, without a model and without a mail', async () => {
    await major();
    const before = h.calls.length;
    h.later(20);
    h.incoming = [item('https://copy.example.com/x', 'Model released https://openai.com/a')];
    await h.engine.tick();
    expect(h.calls).toHaveLength(before);
    expect(versions()).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    expect(h.reader((reader) => reader.feed({})).events[0].sourceCount).toBe(2);
  });

  it('a report that adds nothing makes no version; new facts make one version and one mail', async () => {
    await major();
    h.later(60);
    h.pages.set('https://openai.com/b', pageWith(FACT));
    h.incoming = [item('https://openai.com/b', 'More on the model')];
    h.answers.triage = () => ({ items: [row(1, { event: 'K1', adds_fact: false })] });
    await h.engine.tick();
    expect(versions()).toHaveLength(1);

    h.later(60);
    h.incoming = [item('https://openai.com/c', 'Model withdrawn after a fault')];
    h.pages.set('https://openai.com/c', pageWith('The company withdrew the model.'));
    h.answers.triage = () => ({ items: [row(1, { event: 'K1' })] });
    h.answers.analysis = () => judged('The company withdrew the model.', { title: '撤回' });
    await h.engine.tick();
    expect(versions().map((version) => version.kind)).toEqual(['new', 'update']);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].subject).toContain('新进展｜撤回');
    expect(h.sent[1].html).toContain('有新数字');
  });

  it('a correction that only one blog supports stays on the page until somebody confirms it', async () => {
    await major();
    const claim = 'The context window is larger than first reported.';
    const answer = (sources: string[]): Record<string, unknown> =>
      judged(FACT, {
        corrects: true,
        what_changed: '上下文更大',
        change_sources: sources,
        facts: [
          {
            text: '事实',
            support: [
              { source: 'S1', quote: claim },
              { source: 'S2', quote: claim + ' Two people confirmed it.' },
              { source: 'S2', quote: FACT },
              { source: 'S3', quote: FACT },
            ],
          },
        ],
      });
    h.answers.triage = () => ({ items: [row(1, { event: 'K1' })] });
    h.later(60);
    h.incoming = [item('https://openai.com/blog-claim', 'What the model can really do')];
    h.pages.set('https://openai.com/blog-claim', pageWith(claim));
    h.answers.analysis = () => answer([]);
    await h.engine.tick();
    expect(versions().at(-1)).toEqual({ version: 2, kind: 'correction', status: 'corrected' });
    expect(h.sent).toHaveLength(1);

    h.later(60);
    h.incoming = [item('https://openai.com/confirmed', 'The company confirms the larger window')];
    h.pages.set('https://openai.com/confirmed', pageWith(claim));
    h.answers.analysis = () => answer(['S1']);
    await h.engine.tick();
    expect(h.calls.filter((call) => call.role === 'analysis').at(-1)?.input).toContain(
      'UNCONFIRMED so far: 上下文更大'
    );
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].html).toContain('已核实');
  });

  it('the analysis can say that nothing changed', async () => {
    await major();
    h.later(60);
    h.incoming = [item('https://openai.com/d', 'Yet another look at the model')];
    h.answers.triage = () => ({ items: [row(1, { event: 'K1' })] });
    h.pages.set('https://openai.com/d', pageWith(FACT));
    h.answers.analysis = () => judged(FACT, { new_facts: false });
    await h.engine.tick();
    expect(versions()).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
  });

  it('judges a fast-moving event at most every 40 minutes, then with everything that came in', async () => {
    await major();
    h.later(20);
    h.incoming = [item('https://openai.com/e', 'Third report about the model')];
    h.answers.triage = () => ({ items: [row(1, { event: 'K1' })] });
    const analyses = (): number => h.calls.filter((call) => call.role === 'analysis').length;
    await h.engine.tick();
    expect(analyses()).toBe(1);
    h.later(25);
    h.pages.set('https://openai.com/e', pageWith('A third fact is known now.'));
    h.answers.analysis = () => judged('A third fact is known now.');
    await h.engine.tick();
    expect(analyses()).toBe(2);
    expect(versions()).toHaveLength(2);
  });

  it('never changes a version, a source or a report once it is stored', async () => {
    await major();
    for (const sql of [
      "UPDATE event_versions SET title='x'",
      'DELETE FROM event_versions',
      "UPDATE event_sources SET url='x'",
      "UPDATE article_revisions SET title='x'",
    ])
      expect(() => h.store.db.exec(sql), sql).toThrow(/append-only/);
  });
});

describe('verification', () => {
  const single = async (): Promise<void> => {
    h.store.run("INSERT INTO sources(id, started_at) VALUES('verge','2026-12-01')");
    h.pages.set('https://www.theverge.com/a', pageWith(FACT));
    h.store.addArticle('verge', item('https://www.theverge.com/a', 'A claim about a model'), {
      now: h.now.toISOString(),
      via: 'poll',
      state: 'new',
    });
    h.answers.triage = () => ({ items: [row(1)] });
    h.answers.analysis = () => judged(FACT);
  };

  it('one publisher alone is shown as such and not mailed; a second one later is', async () => {
    await single();
    h.answers.search = () => ({ pages: [] });
    await h.engine.tick();
    expect(versions()).toEqual([{ version: 1, kind: 'new', status: 'single' }]);
    expect(h.sent).toEqual([]);

    h.later(21);
    const second = 'Reporters confirmed the release with two people.';
    h.pages.set('https://www.nytimes.com/b', pageWith(second));
    h.answers.search = () => ({ pages: [{ url: 'https://www.nytimes.com/b', publisher: 'NYT', language: 'en' }] });
    h.answers.analysis = () =>
      judged(FACT, {
        new_facts: false,
        facts: [
          {
            text: '事实一',
            support: [
              { source: 'S1', quote: FACT },
              { source: 'S2', quote: second },
            ],
          },
        ],
      });
    await h.engine.tick();
    expect(versions().at(-1)).toEqual({ version: 2, kind: 'update', status: 'verified' });
    expect(h.sent).toHaveLength(1);
    // For the reader it is the first mail about it, so it is a flash and not an update.
    expect(h.sent[0].subject).toContain('快讯｜');
  });

  it('a copy of the same report on another site is no second source', async () => {
    await single();
    h.pages.set('https://copy.example.com/b', pageWith(FACT));
    h.answers.search = () => ({ pages: [{ url: 'https://copy.example.com/b', publisher: 'Copy', language: 'en' }] });
    h.answers.analysis = () =>
      judged(FACT, {
        facts: [
          {
            text: '事实',
            support: [
              { source: 'S1', quote: FACT },
              { source: 'S2', quote: FACT },
            ],
          },
        ],
      });
    await h.engine.tick();
    expect(versions()[0].status).toBe('single');
  });

  it('drops facts whose quotes are not in their sources', async () => {
    h.pages.set('https://openai.com/a', pageWith(FACT));
    h.incoming = [item('https://openai.com/a', 'Model released')];
    h.answers.triage = () => ({ items: [row(1)] });
    h.answers.search = () => ({ pages: [] });
    h.answers.analysis = () =>
      judged(FACT, {
        facts: [
          { text: '真的', support: [{ source: 'S1', quote: FACT }] },
          { text: '编的', support: [{ source: 'S1', quote: 'Words that nobody ever wrote there.' }] },
          { text: '没有来源', support: [{ source: 'S9', quote: FACT }] },
        ],
      });
    await h.engine.tick();
    const [event] = h.reader((reader) => reader.feed({})).events;
    const detail = h.reader((reader) => reader.event(event.id))!;
    expect(detail.versions[0].facts.map((fact) => fact.text)).toEqual(['真的']);
    expect(detail.versions[0].facts[0].sources).toEqual([detail.sources[0].id]);
  });

  it('shows a major event as waiting when its analysis fails, and finishes it later', async () => {
    h.incoming = [item('https://openai.com/a', 'Model released')];
    h.answers.triage = () => ({ items: [row(1)] });
    h.answers.search = () => ({ pages: [] });
    await h.engine.tick();
    expect(versions()).toEqual([{ version: 1, kind: 'new', status: 'pending' }]);
    expect(h.sent).toEqual([]);
    h.later(21);
    h.pages.set('https://openai.com/a', pageWith(FACT));
    h.answers.analysis = () => judged(FACT);
    await h.engine.tick();
    expect(versions().at(-1)!.status).toBe('verified');
    expect(h.sent).toHaveLength(1);
  });
});

describe('failures and limits', () => {
  it('keeps articles waiting when the model fails, rests after three failures, and goes on afterwards', async () => {
    h.incoming = [item('https://openai.com/a', 'Something')];
    for (let round = 0; round < 4; round++) {
      await h.engine.tick();
      h.later(20);
    }
    expect(h.store.waitingCount()).toBe(1);
    expect(h.calls).toHaveLength(3);
    expect(h.store.meta('model_error')).toContain('No answer');
    h.later(60);
    h.answers.triage = () => ({ items: [] });
    await h.engine.tick();
    expect(h.store.waitingCount()).toBe(0);
    expect(h.store.meta('model_error')).toBe('');
  });

  it('stops at the daily number of calls and shows it', async () => {
    h.config.limits = { ...h.config.limits, triage: 1 };
    h.answers.triage = () => ({ items: [] });
    h.incoming = [item('https://e.com/1', 'One piece of news')];
    await h.engine.tick();
    h.later(20);
    h.incoming = [item('https://e.com/2', 'Another piece of news')];
    await h.engine.tick();
    expect(h.calls).toHaveLength(1);
    expect(h.store.waitingCount()).toBe(1);
    const status = h.reader((reader) => reader.status(h.config, h.platformData, h.now));
    expect(status.model.find((model) => model.role === 'triage')).toEqual({ role: 'triage', used: 1, limit: 1 });
  });

  it('without a connection looks again soon and does not count the time as covered', async () => {
    await h.engine.tick();
    h.collected = { fetched: 0, offline: true };
    h.later(20);
    await h.engine.tick();
    const status = h.reader((reader) => reader.status(h.config, h.platformData, h.now));
    expect(status.offline).toBe(true);
    expect(Date.parse(status.nextRunAt!) - h.now.getTime()).toBe(3 * 60_000);
    h.collected = {};
    h.later(100);
    await h.engine.tick();
    expect(h.reader((reader) => reader.gaps())).toMatchObject([{ minutes: 120 }]);
  });

  it('after an absence sends one mail for everything and marks how late it is', async () => {
    await h.engine.tick();
    h.later(300);
    h.delayed = 240;
    h.pages.set('https://openai.com/a', pageWith(FACT));
    h.pages.set('https://openai.com/b', pageWith(FACT));
    h.incoming = [
      item('https://openai.com/a', 'First event of the night'),
      item('https://openai.com/b', 'Second event of the night'),
    ];
    h.answers.triage = () => ({ items: [row(1), row(2)] });
    h.answers.search = () => ({ pages: [] });
    h.answers.analysis = () => judged(FACT);
    await h.engine.tick();
    expect(versions()).toHaveLength(2);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].subject).toContain('等 2 件');
    expect(h.sent[0].html).toContain('迟到约 4 小时');
  });

  it('does nothing while paused, and a request starts a round at once', async () => {
    h.store.setMeta('paused', '1');
    await h.engine.tick();
    expect(h.store.all('SELECT id FROM runs')).toHaveLength(0);
    h.store.setMeta('paused', '0');
    await h.engine.tick();
    h.later(1);
    await h.engine.tick();
    expect(h.store.all('SELECT id FROM runs')).toHaveLength(1);
    h.store.run("INSERT INTO requests(kind,at) VALUES('refresh','now')");
    await h.engine.tick();
    expect(h.store.all('SELECT id FROM runs')).toHaveLength(2);
  });

  it('sorts an urgent push within minutes, not with the next round', async () => {
    h.answers.triage = () => ({ items: [] });
    await h.engine.tick();
    h.store.sourceOk('wire-push', h.now.toISOString(), { fresh: false });
    h.later(5);
    h.engine.receive({
      publisher: 'Reuters',
      cursor: 1,
      item: {
        ...item('https://www.reuters.com/x', 'Breaking: missile strike reported'),
        publishedAt: h.now.toISOString(),
      },
    });
    await h.engine.tick();
    expect(h.calls).toHaveLength(0);
    h.later(2);
    await h.engine.tick();
    expect(h.calls).toHaveLength(1);
    expect(h.store.source('wire-push').cursor).toBe('1');
  });
});
