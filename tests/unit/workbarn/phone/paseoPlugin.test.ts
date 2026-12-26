import { describe, expect, it, vi } from 'vitest';
import {
  groupKey,
  isProject,
  lastSaid,
  placeOf,
  when,
  withoutMarks,
} from '../../../../connectors/paseo/plugin/client/places';
import { fromParams, titleOf, toParams, type Page } from '../../../../connectors/paseo/plugin/client/page';

const GROUPS = 'W:\\Tools\\Paseo\\groups';
const row = (directory: string, projectDisplayName: string | null = null) => ({
  directory,
  projectRootPath: directory,
  projectDisplayName,
});

describe('the module page in Paseo: where a conversation belongs', () => {
  it('knows the groups of Workbarn by their folder, however it is written', () => {
    expect(placeOf(row('W:\\Tools\\Paseo\\groups\\Teams a@b.com'), GROUPS)).toBe(groupKey('teams A@B.com'));
    expect(placeOf(row('w:/tools/paseo/groups/对话/'), GROUPS)).toBe(groupKey('对话'));
  });

  it('takes anything else for a project, also when the groups are not known yet', () => {
    expect(isProject(placeOf(row('W:\\Projects\\Veneer', 'Veneer'), GROUPS))).toBe(true);
    expect(isProject(placeOf(row('W:\\Tools\\Paseo\\groups\\对话', '对话'), ''))).toBe(true);
    // A folder inside a group's folder is not the group.
    expect(isProject(placeOf(row('W:\\Tools\\Paseo\\groups\\对话\\deeper', 'deeper'), GROUPS))).toBe(true);
  });

  it('shows a project that moved to another folder once', () => {
    expect(placeOf(row('W:\\Old\\App', 'App'), GROUPS)).toBe(placeOf(row('W:\\New', 'app '), GROUPS));
    expect(placeOf(row('W:\\A'), GROUPS)).not.toBe(placeOf(row('W:\\B'), GROUPS));
  });
});

describe('the module page in Paseo: when something was said', () => {
  const taken = { id: 'w1', lastPromptAt: '2026-12-25T22:51:00Z', createdAt: '2026-12-25T22:50:00Z' };

  it("goes by Workbarn's time, not by when Paseo took the row in", () => {
    expect(lastSaid(taken, { rows: { w1: { at: 5 } } })).toBe(5);
    expect(lastSaid(taken, { rows: {} })).toBe(Date.parse(taken.lastPromptAt));
    expect(lastSaid({ ...taken, lastPromptAt: null }, { rows: {} })).toBe(Date.parse(taken.createdAt));
  });

  it('writes the time today, 昨天, and the date before that', () => {
    const now = new Date(2026, 0, 2, 0, 5);
    expect(when(new Date(2026, 0, 2, 0, 1).getTime(), now)).toBe('00:01');
    expect(when(new Date(2026, 0, 1, 23, 59).getTime(), now)).toBe('昨天');
    expect(when(new Date(2025, 11, 31, 8).getTime(), now)).toBe('2025/12/31');
    expect(when(0, now)).toBe('');
  });

  it('leaves out the marks of the plain list', () => {
    expect(withoutMarks('🔵 ↩ Ann · Order')).toBe('Ann · Order');
    expect(withoutMarks('⭐ 总对话')).toBe('总对话');
  });
});

describe('the module page in Paseo: the way in and back', () => {
  it('keeps every page through its address', () => {
    const pages: Page[] = [
      { at: 'home' },
      { at: 'messages' },
      { at: 'place', key: 'group:x', title: 'Teams', hint: 'a@b.com', from: 'messages' },
      { at: 'place', key: 'group:对话', title: '对话' },
    ];
    for (const page of pages) expect(fromParams(toParams(page))).toEqual(page);
    expect(titleOf(pages[2]!)).toBe('Teams');
  });

  it('goes to the first screen for an address it does not know', () => {
    expect(fromParams({})).toEqual({ at: 'home' });
    expect(fromParams({ at: 'place' })).toEqual({ at: 'home' });
    expect(fromParams({ at: 'elsewhere' })).toEqual({ at: 'home' });
  });

  it('opens the side panel on the list a conversation was opened from, and leads back level by level', async () => {
    vi.resetModules();
    vi.doMock('react', () => ({ useSyncExternalStore: (_: unknown, read: () => unknown) => read() }));
    const { follow, leave, usePage } = await import('../../../../connectors/paseo/plugin/client/page');
    const place: Page = { at: 'place', key: 'group:x', title: 'Teams', from: 'messages' };
    follow(place);
    expect(usePage()).toEqual(place);
    leave();
    expect(usePage()).toEqual({ at: 'messages' });
    leave();
    leave();
    expect(usePage()).toEqual({ at: 'home' });
    vi.doUnmock('react');
  });
});
