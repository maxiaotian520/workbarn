import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '@process/services/workbarn/intelligence/config';
import { research } from '@process/services/workbarn/intelligence/research';
import { Harness, item, row } from './harness';

let h: Harness;
beforeEach(() => {
  h = new Harness();
  h.config.limits = { ...DEFAULT_CONFIG.limits };
  h.answers.outlook = (input) => ({
    items: [...input.matchAll(/^(E\d+) \|/gm)].map(([, event]) => ({
      event,
      industry: '产业' + event,
      market: '股市' + event,
      future: '未来' + event,
    })),
  });
});
afterEach(() => h.dispose());

const asked = (): string[] => h.calls.filter((call) => call.role === 'outlook').map((call) => call.input);
/** Ordinary events arrive in one round. */
async function arrive(count: number, tag = 'n'): Promise<void> {
  h.incoming = Array.from({ length: count }, (_, n) =>
    item(`https://openai.com/${tag}${n}`, `Headline ${tag} number ${n}`)
  );
  h.answers.triage = () => ({ items: Array.from({ length: count }, (_, n) => row(n + 1, { importance: 3 })) });
  await h.engine.tick();
}
const first = () =>
  h.reader((reader) => {
    const [{ id }] = reader.feed({}).events;
    return { id, outlook: reader.event(id)!.versions.at(-1)!.outlook };
  });

describe('the deeper analysis', () => {
  it('is written for ordinary events too, once, after they are on the page', async () => {
    await arrive(1);
    expect(h.calls.map((call) => call.role)).toEqual(['triage', 'outlook']);
    expect(asked()[0]).toContain('view so far: 看法1');
    expect(first().outlook).toEqual({ industry: '产业E1', market: '股市E1', future: '未来E1' });
    h.later(60);
    await h.engine.tick();
    expect(asked()).toHaveLength(1);
  });

  it('collects ordinary events for a while and takes several in one call', async () => {
    await arrive(1, 'a');
    h.later(20);
    await arrive(2, 'b');
    expect(asked()).toHaveLength(1);
    h.later(30);
    await h.engine.tick();
    expect(asked()).toHaveLength(2);
    expect(asked()[1]).toContain('E2 |');
  });

  it('works a pile off in batches', async () => {
    await arrive(10);
    expect(asked()[0].match(/^E\d+ \|/gm)).toHaveLength(8);
    h.later(46);
    await h.engine.tick();
    expect(asked()[1].match(/^E\d+ \|/gm)).toHaveLength(2);
  });

  it('does not stop the news when it fails, and is tried again later', async () => {
    const works = h.answers.outlook;
    h.answers.outlook = () => ({ items: [] });
    await arrive(8);
    for (let n = 0; n < 4; n++) {
      h.later(6);
      await h.engine.tick();
    }
    expect(asked()).toHaveLength(5);
    expect(h.store.meta('model_rest_until')).toBeNull();
    h.answers.outlook = works;
    h.later(6);
    await h.engine.tick();
    expect(first().outlook).not.toBeNull();
  });

  it('asks only once about an event the model left out', async () => {
    h.answers.outlook = () => ({ items: [{ event: 'E1', industry: '产业', market: '', future: '' }, { event: 'E9' }] });
    await arrive(2);
    h.later(60);
    await h.engine.tick();
    expect(asked()).toHaveLength(1);
  });

  it('is not shown to a program that asks about a moment before it was written', async () => {
    h.config.limits.outlook = 0;
    await arrive(1);
    const before = h.now.toISOString();
    h.config.limits.outlook = 60;
    h.later(5);
    await h.engine.tick();
    const { id, outlook } = first();
    expect(outlook).not.toBeNull();
    const then = research(h.dir, ['event', '--id', id, '--as-of', before]) as {
      items: { versions: { outlook: unknown }[] }[];
    };
    expect(then.items[0].versions[0].outlook).toBeNull();
  });

  it('a page newer than the collector reads a file without the table', async () => {
    h.config.limits.outlook = 0;
    await arrive(1);
    h.store.db.exec('DROP TABLE outlooks');
    expect(first().outlook).toBeNull();
  });
});
