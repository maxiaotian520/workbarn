import { describe, expect, it } from 'vitest';
import type { TChatConversation } from '@/common/config/storage';
import type { LibraryItem } from '@/common/platformTypes';
import { countByKind, filterItems, groupByOrigin } from '@/renderer/pages/settings/LibrarySettings/libraryModel';
import { platformConversations } from '@/renderer/pages/settings/Workbarn/SelfImprovementPage/Workbench/workbenchModel';

const item = (patch: Partial<LibraryItem>): LibraryItem => ({
  id: patch.name ?? 'x',
  kind: 'skill',
  name: 'x',
  owner: 'claude',
  origin: 'learned',
  path: 'C:\\x\\SKILL.md',
  size: 1,
  modifiedAt: '2026-11-05T00:00:00Z',
  editable: true,
  ...patch,
});

describe('library page model', () => {
  const items = [
    item({ name: 'deploy', origin: 'project', project: 'Shop', description: 'ship the shop' }),
    item({ name: 'watch', origin: 'imported', group: 'watch' }),
    item({ name: 'mine', origin: 'learned', owner: 'codex' }),
    item({ name: 'CLAUDE.md', kind: 'rule', origin: 'configured' }),
  ];

  it('filters by kind, origin, tool and search words', () => {
    const base = { kind: 'skill' as const, origin: 'all' as const, owner: 'all' as const, query: '' };
    expect(filterItems(items, base).map((row) => row.name)).toEqual(['deploy', 'watch', 'mine']);
    expect(filterItems(items, { ...base, owner: 'codex' }).map((row) => row.name)).toEqual(['mine']);
    expect(filterItems(items, { ...base, origin: 'imported' }).map((row) => row.name)).toEqual(['watch']);
    expect(filterItems(items, { ...base, query: 'SHOP ship' }).map((row) => row.name)).toEqual(['deploy']);
  });

  it('counts per kind and groups by origin in display order', () => {
    expect(countByKind(items)).toEqual({ rule: 1, memory: 0, skill: 3 });
    expect(groupByOrigin(items).map((row) => row.origin)).toEqual(['project', 'learned', 'imported', 'configured']);
  });
});

const conversation = (id: string, extra: Record<string, unknown>, project_id?: string): TChatConversation =>
  ({ id, name: id, type: 'acp', extra, project_id, created_at: 1, modified_at: 1 }) as unknown as TChatConversation;

describe('platform conversations to import', () => {
  it('takes conversations in the platform root and their project, but not ones already in the workbench', () => {
    const root = 'D:\\Projects\\WorkbarnPlatform';
    const rows = [
      conversation('root', { workspace: 'd:/projects/workbarnplatform/' }, 'p-platform'),
      conversation('teammate', { workspace: 'D:\\Projects\\Engineering', teamId: 't' }, 'p-platform'),
      conversation('done', { workspace: root, workbarn_improvement: 'workbarn' }, 'p-platform'),
      conversation('temp-chat', { workspace: root + '\\data\\desktop\\claude-temp-1' }, 'p-temp'),
      conversation('other', { workspace: 'D:\\Projects\\Shop' }, 'p-shop'),
      conversation('check', { workspace: root, is_health_check: true }),
    ];
    expect(platformConversations(rows, root).map((row) => row.id)).toEqual(['root', 'teammate']);
    expect(platformConversations(rows, '')).toEqual([]);
  });

  it('leaves out the teammates of an improvement conversation: they are shown in it as its group chat', () => {
    const root = 'D:\\Workbarn\\WorkbarnPlatform';
    const rows = [
      conversation('fix', { workspace: root, workbarn_improvement: 'workbarn', workbarn_team_id: 'team-1' }),
      conversation('leader', { workspace: root, team_id: 'team-1' }),
      conversation('member', { workspace: root, teamId: 'team-1' }),
      // A team made outside the workbench can still be moved in.
      conversation('outside', { workspace: root, team_id: 'team-2' }),
    ];
    expect(platformConversations(rows, root).map((row) => row.id)).toEqual(['outside']);
  });
});
