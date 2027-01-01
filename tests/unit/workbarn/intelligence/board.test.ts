import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IntelBoard, IntelFeed } from '@/common/types/intelligence';
import { loadConfig } from '@process/services/workbarn/intelligence/config';
import { research } from '@process/services/workbarn/intelligence/research';
import { Harness, tempDir } from './harness';

const DAY = 24 * 60 * 60_000;
const KEEP = { keepDays: 30, keepImportantDays: 180 };
type Put = {
  days: number;
  category?: string;
  importance?: number;
  direct?: boolean;
  mailed?: boolean;
  version?: number;
};

let h: Harness;
beforeEach(() => {
  h = new Harness();
});
afterEach(() => h.dispose());

const ago = (days: number): string => new Date(h.now.getTime() - days * DAY).toISOString();
function put(id: string, { days, category = 'ai', importance = 3, direct, mailed, version = 1 }: Put): void {
  const run = (sql: string, ...values: (string | number)[]): void =>
    void (h.store as unknown as { run: (sql: string, ...values: (string | number)[]) => unknown }).run(sql, ...values);
  if (version === 1) run('INSERT INTO events(id,category,first_visible_at) VALUES(?,?,?)', id, category, ago(days));
  run(
    `INSERT INTO event_versions VALUES(?,?,'new',?,NULL,?,'',?,'single',?,'[]','[]',0,0,'{}')`,
    id,
    version,
    ago(days),
    'Title ' + id,
    importance,
    direct ? 1 : 0
  );
  if (!mailed) return;
  run(
    "INSERT INTO mails(key,kind,ref,subject,html,text,state,created_at,sent_at) VALUES(?,'flash','r','s','','','sent',?,?)",
    'flash:' + id,
    ago(days),
    ago(days)
  );
  run('INSERT INTO mail_events VALUES(?,?,?)', id, version, 'flash:' + id);
}
/** Ten events of today, which take the places that are always in the open. */
const fill = (count = 10): void => {
  for (let index = 0; index < count; index++) put(`new${index}`, { days: 0.001 * (index + 1), category: 'tech' });
};
const board = (): IntelBoard => h.reader((reader) => reader.board(KEEP, h.now));
const folder = (category: string, offset = 0, limit = 50): IntelFeed =>
  h.reader((reader) => reader.folder(KEEP, h.now, category, offset, limit));
const ids = (list: { events: { id: string }[] }): string[] => list.events.map((event) => event.id);

describe('the board', () => {
  it('leaves a short list alone, however old it is', () => {
    for (let index = 0; index < 10; index++) put(`e${index}`, { days: 200 + index });
    expect(ids(board())).toHaveLength(10);
    expect(board().folders).toEqual([]);
  });

  it('files what is older than two days by category, in a fixed order, with what is important in it', () => {
    fill();
    put('world', { days: 3, category: 'world', importance: 5 });
    put('ai-new', { days: 3 });
    put('ai-old', { days: 9, importance: 4 });
    expect(ids(board())).toHaveLength(10);
    expect(board().folders).toEqual([
      { category: 'ai', total: 2, important: 1, newestAt: ago(3) },
      { category: 'world', total: 1, important: 1, newestAt: ago(3) },
    ]);
    expect(ids(folder('ai'))).toEqual(['ai-new', 'ai-old']);
    expect(folder('ai', 1, 1)).toMatchObject({ total: 2, events: [{ id: 'ai-old' }] });
    expect(folder('dental')).toEqual({ total: 0, events: [] });
  });

  it('files the overflow of a busy day, but nothing important of it', () => {
    fill(35);
    put('big', { days: 1, category: 'world', importance: 4 });
    put('small', { days: 1, category: 'world' });
    expect(ids(board())).toHaveLength(31);
    expect(ids(board())).toContain('big');
    expect(board().folders.map(({ category, total }) => [category, total])).toEqual([
      ['tech', 5],
      ['world', 1],
    ]);
  });

  it('brings an event with news back into the open', () => {
    fill();
    put('story', { days: 8 });
    expect(ids(folder('ai'))).toEqual(['story']);
    put('story', { days: 0, version: 2 });
    expect(ids(board())[0]).toBe('story');
    expect(ids(folder('ai'))).toEqual([]);
  });

  it('clears ordinary events after a month and what matters after half a year, without deleting anything', () => {
    fill();
    put('kept', { days: 29.9 });
    put('gone', { days: 30.1 });
    put('important', { days: 170, importance: 4 });
    put('mine', { days: 170, direct: true });
    put('mailed', { days: 170, mailed: true });
    put('long-gone', { days: 181, importance: 5 });
    expect(ids(folder('ai')).toSorted()).toEqual(['important', 'kept', 'mailed', 'mine']);
    expect(board().folders).toMatchObject([{ category: 'ai', total: 4 }]);
    expect(h.reader((reader) => reader.feed({ text: 'gone' })).total).toBe(2);
    const all = research(h.dir, ['events', '--limit', '100'], h.now) as { items: unknown[] };
    expect(all.items).toHaveLength(16);
  });

  it('shows every event exactly once: in the open, in a folder, or cleared', () => {
    for (let index = 0; index < 120; index++)
      put(`e${index}`, { days: index / 2, category: ['ai', 'world', 'cyber'][index % 3], importance: 1 + (index % 5) });
    const seen = [...ids(board()), ...board().folders.flatMap(({ category }) => ids(folder(category, 0, 500)))];
    expect(new Set(seen).size).toBe(seen.length);
    const cleared = Array.from({ length: 120 }, (_, index) => index).filter((n) => n / 2 > 30 && 1 + (n % 5) < 4);
    expect(seen).toHaveLength(120 - cleared.length);
  });
});

describe('how long events stay', () => {
  const load = (own: object) => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(own));
    const { keepDays, keepImportantDays } = loadConfig(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    return [keepDays, keepImportantDays];
  };
  it('can be set, never clears what matters first, and ignores nonsense', () => {
    expect(load({})).toEqual([30, 180]);
    expect(load({ keepDays: 14, keepImportantDays: 90 })).toEqual([14, 90]);
    expect(load({ keepDays: 365 })).toEqual([365, 365]);
    expect(load({ keepDays: 0, keepImportantDays: 'ever' })).toEqual([30, 180]);
  });
});
