import { afterEach, describe, expect, it } from 'vitest';
import {
  formerMembersOf,
  readTeamSource,
  rememberTeamSource,
  teamSourceConversationId,
} from '@/renderer/pages/team/groupChat/teamSource';

const sameFolder = (a: string, b: string): boolean => a.replace(/\\/g, '/') === b.replace(/\\/g, '/');
const team = {
  id: 'team-1',
  name: 'Design review',
  workspace: 'D:\\Workbarn\\Platform',
  created_at: 5000,
  assistants: [{ conversation_id: 'leader-conv' }, { conversation_id: 'codex-conv' }],
};
const conversation = (id: string, name: string, created_at: number, workspace = 'D:/Workbarn/Platform') => ({
  id,
  name,
  created_at,
  extra: { workspace },
});

afterEach(() => localStorage.clear());

describe('which conversation a team continues', () => {
  it('uses the conversation recorded by "add members"', () => {
    rememberTeamSource('team-1', { conversationId: 'recorded', name: 'Design review' });
    expect(teamSourceConversationId(team, [conversation('other', 'Design review', 100)], sameFolder)).toBe('recorded');
  });

  it('finds the conversation an older team was named after, and never one of its own members', () => {
    const conversations = [
      // The team's own leader conversation has the same name but is a member, not the source.
      conversation('leader-conv', 'Design review', 5001),
      conversation('older', 'Design review', 100),
      conversation('original', 'Design review', 2000),
      conversation('elsewhere', 'Design review', 3000, 'D:/Other'),
      conversation('later', 'Design review', 9000),
      conversation('unrelated', 'Something else', 2500),
    ];
    // The most recent same-named conversation in the same folder from before the team.
    expect(teamSourceConversationId(team, conversations, sameFolder)).toBe('original');
  });

  it('keeps the recorded parts when the link is written again without them', () => {
    rememberTeamSource('team-1', { conversationId: 'c1', name: 'Design review', parts: ['c1', 'c2'] });
    rememberTeamSource('team-1', { conversationId: 'c1', name: 'Design review' });
    expect(readTeamSource('team-1')?.parts).toEqual(['c1', 'c2']);
    // A different conversation does not inherit them.
    rememberTeamSource('team-1', { conversationId: 'c9', name: 'Other' });
    expect(readTeamSource('team-1')).toEqual({ conversationId: 'c9', name: 'Other' });
  });

  it('finds nothing for a team that was not made from a conversation', () => {
    expect(teamSourceConversationId(team, [conversation('x', 'Other', 1)], sameFolder)).toBeUndefined();
    expect(readTeamSource('team-1')).toBeUndefined();
  });
});

describe('members removed from a team', () => {
  const row = (id: string, created_at: number, extra: Record<string, unknown>) => ({ id, name: id, created_at, extra });

  it('are the kept conversations marked with the team, oldest first, without current members', () => {
    const rows = [
      row('c-late', 30, { workbarn_former_team_id: 'team-1', workbarn_former_slot_id: 's-late' }),
      row('c-early', 10, { workbarn_former_team_id: 'team-1', workbarn_former_slot_id: 's-early' }),
      row('c-back', 20, { workbarn_former_team_id: 'team-1', workbarn_former_slot_id: 's-back' }),
      row('c-elsewhere', 5, { workbarn_former_team_id: 'team-2' }),
      row('c-plain', 1, {}),
    ];
    expect(formerMembersOf(rows, 'team-1', new Set(['c-back']))).toEqual([
      { slotId: 's-early', conversationId: 'c-early', createdAt: 10 },
      { slotId: 's-late', conversationId: 'c-late', createdAt: 30 },
    ]);
  });

  it('get a slot of their own when none was recorded', () => {
    expect(formerMembersOf([row('c-1', 1, { workbarn_former_team_id: 'team-1' })], 'team-1', new Set())).toEqual([
      { slotId: 'former:c-1', conversationId: 'c-1', createdAt: 1 },
    ]);
  });
});
