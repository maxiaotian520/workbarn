import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IntelligenceService, scheduleScript } from '@process/services/workbarn/intelligence';
import { modelArgs } from '@process/services/workbarn/intelligence/analysis/model';
import { DEFAULT_CONFIG, loadConfig } from '@process/services/workbarn/intelligence/config';
import { research } from '@process/services/workbarn/intelligence/research';
import { IntelReader } from '@process/services/workbarn/intelligence/store/reader';
import { databaseFile } from '@process/services/workbarn/intelligence/store/IntelStore';
import { Harness, item, judged, pageWith, row, tempDir } from './harness';

type Answer = { items: Record<string, unknown>[]; gaps?: unknown[]; collectingSince: string | null };
let h: Harness;
beforeEach(() => {
  h = new Harness();
});
afterEach(() => h.dispose());
const ask = (...args: string[]): Answer => research(h.dir, args, h.now) as Answer;

async function twoVersions(): Promise<{ first: string; second: string; id: string }> {
  const quote = 'The first fact is stated here.';
  h.answers.search = () => ({ pages: [] });
  h.answers.triage = () => ({ items: [row(1)] });
  h.pages.set('https://openai.com/a', pageWith(quote));
  h.incoming = [{ ...item('https://openai.com/a', 'First headline'), symbols: ['GOOG', 'GOOGL'] }];
  h.answers.analysis = () => judged(quote, { title: '第一版' });
  await h.engine.tick();
  const first = h.now.toISOString();
  h.later(60);
  const next = 'The second fact is stated here.';
  h.pages.set('https://openai.com/b', pageWith(next));
  h.incoming = [item('https://openai.com/b', 'Second headline')];
  h.answers.triage = () => ({ items: [row(1, { event: 'K1' })] });
  h.answers.analysis = () => judged(next, { title: '第二版' });
  await h.engine.tick();
  const [{ id }] = h.reader((reader) => reader.feed({})).events;
  return { first, second: h.now.toISOString(), id };
}

describe('the research interface', () => {
  it('answers with what could be known at the moment asked about', async () => {
    const { first, second, id } = await twoVersions();
    const before = new Date(Date.parse(first) - 1).toISOString();
    expect(ask('events', '--as-of', before).items).toEqual([]);
    expect(ask('events', '--as-of', first).items).toMatchObject([
      { title: '第一版', visibleAt: first, version: 1, sourceCount: 1 },
    ]);
    expect(ask('events').items).toMatchObject([{ title: '第二版', visibleAt: second, version: 2, sourceCount: 2 }]);
    const [then] = ask('event', '--id', id, '--as-of', first).items as { versions: unknown[]; sources: unknown[] }[];
    expect([then.versions.length, then.sources.length]).toEqual([1, 1]);
    expect(ask('articles', '--as-of', first).items).toHaveLength(1);
  });

  it('finds a company under each of its symbols', async () => {
    await twoVersions();
    for (const symbol of ['GOOG', 'googl'])
      expect(ask('events', '--symbol', symbol, '--as-of', h.now.toISOString()).items).toHaveLength(0);
    const at = h.store.get<{ visible_at: string }>('SELECT visible_at FROM event_versions WHERE version=1')!.visible_at;
    for (const symbol of ['GOOG', 'googl'])
      expect(ask('events', '--symbol', symbol, '--as-of', at).items).toHaveLength(1);
    expect(ask('articles', '--symbol', 'GOOG').items).toHaveLength(1);
  });

  it('keeps the wording an article had, says what was there before collection, and reports the gaps', async () => {
    const now = h.now.toISOString();
    h.store.addArticle('openai', item('https://e.com/1', 'Old wording'), { now, via: 'poll', state: 'history' });
    h.later(10);
    expect(
      h.store.addArticle('openai', item('https://e.com/1', 'New wording'), {
        now: h.now.toISOString(),
        via: 'poll',
        state: 'new',
      })
    ).toBe('revised');
    expect(ask('articles', '--as-of', now).items).toMatchObject([{ title: 'Old wording', beforeCollection: true }]);
    expect(ask('articles').items).toMatchObject([{ title: 'New wording', firstSeenAt: now }]);
    await h.engine.tick();
    h.later(300);
    await h.engine.tick();
    expect(ask('events').gaps).toMatchObject([{ minutes: 300 }]);
  });

  it('cannot write, and refuses what it does not know', () => {
    const reader = IntelReader.open(h.dir)!;
    expect(() => (reader as unknown as { db: { exec: (sql: string) => void } }).db.exec('DELETE FROM meta')).toThrow(
      /readonly/
    );
    reader.close();
    expect(() => ask('events', '--as-of', 'yesterday-ish')).toThrow(/not a time/);
    expect(() => ask('drop')).toThrow(/Unknown/);
    expect((research(tempDir(), ['events']) as Answer).items).toEqual([]);
  });
});

describe('the page', () => {
  it('filters, searches and pages the same data', async () => {
    await twoVersions();
    const root = tempDir();
    fs.mkdirSync(path.join(root, 'data'));
    fs.cpSync(h.dir, path.join(root, 'data', 'intelligence'), { recursive: true });
    const service = new IntelligenceService(root, h.platformData, undefined, () => h.now);
    const feed = async (query: object): Promise<number> =>
      ((await service.request({ op: 'feed', ...query })) as { total: number }).total;
    expect(await feed({ category: 'ai' })).toBe(1);
    expect(await feed({ category: 'dental' })).toBe(0);
    expect(await feed({ minImportance: 5 })).toBe(0);
    expect(await feed({ text: '第二版 NVDA' })).toBe(1);
    expect(await feed({ text: "100% ' OR 1=1" })).toBe(0);
    expect(await feed({ direct: true })).toBe(0);
    expect(await service.request({ op: 'pause', paused: true })).toEqual({ ok: true });
    expect(await service.request({ op: 'refresh' })).toEqual({ ok: true });
    expect(await service.request({ op: 'status' })).toMatchObject({ collector: 'paused', events: 1 });
    await expect(service.request({ op: 'sql' })).rejects.toThrow(/Unknown/);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('answers before anything was collected', async () => {
    const root = tempDir();
    const service = new IntelligenceService(root, h.platformData, undefined, () => h.now);
    expect(await service.request({ op: 'feed' })).toEqual({ events: [], total: 0 });
    expect(await service.request({ op: 'board' })).toMatchObject({ events: [], folders: [], keepDays: 30 });
    expect(await service.request({ op: 'folder', category: 'ai' })).toEqual({ events: [], total: 0 });
    expect(await service.request({ op: 'status' })).toMatchObject({
      collector: 'never',
      nextReportAt: '2026-12-31T04:00:00.000Z',
    });
    expect(await service.request({ op: 'refresh' })).toEqual({ ok: false });
    expect(fs.existsSync(databaseFile(path.join(root, 'data', 'intelligence')))).toBe(false);
  });

  it('starts the collector only where it is installed', async () => {
    const root = tempDir();
    const ran: string[] = [];
    const service = new IntelligenceService(root, h.platformData, async (command) => {
      ran.push(command);
      return '';
    });
    await service.start();
    expect(ran).toEqual([]);
    const script = scheduleScript("W:\\It's here");
    expect(script).toContain("It''s here");
    expect(script).not.toMatch(/RunLevel Highest/);
  });
});

describe('settings and model calls', () => {
  it('keeps the default for every setting that makes no sense', () => {
    const dir = tempDir();
    expect(loadConfig(dir)).toEqual(DEFAULT_CONFIG);
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      JSON.stringify({
        intervalMinutes: 0,
        timeZone: 'Mars/Base',
        reportTime: '25:00',
        limits: { triage: -1, search: 3 },
        symbols: ['nvda'],
        mailAccount: ' Me@Example.com ',
      })
    );
    expect(loadConfig(dir)).toMatchObject({
      intervalMinutes: 20,
      timeZone: 'America/Los_Angeles',
      reportTime: '20:00',
      limits: { triage: DEFAULT_CONFIG.limits.triage, search: 3 },
      symbols: ['NVDA'],
      mailAccount: 'me@example.com',
    });
  });
  it('gives a tool to the search alone, and only the web search', () => {
    const tools = (role: 'triage' | 'search' | 'analysis' | 'report'): string => {
      const args = modelArgs(role, 'x', {});
      expect(args).toContain('--strict-mcp-config');
      return args[args.indexOf('--tools') + 1];
    };
    expect([tools('triage'), tools('analysis'), tools('report')]).toEqual(['', '', '']);
    expect(tools('search')).toBe('WebSearch');
  });
});
