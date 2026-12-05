import { afterEach, describe, expect, it } from 'vitest';
import {
  readTeamSource,
  rememberTeamSource,
  teamSourceConversationId,
} from '@/renderer/pages/team/groupChat/teamSource';

const sameFolder = (a: string, b: string): boolean => a.replace(/\\/g, '/') === b.replace(/\\/g, '/');
const team = {
  id: 'team-1',
  name: 'Design review',
  workspace: 'D:\\Projects\\Platform',
  created_at: 5000,
  assistants: [{ conversation_id: 'leader-conv' }, { conversation_id: 'codex-conv' }],
};
const conversation = (id: string, name: string, created_at: number, workspace = 'D:/Projects/Platform') => ({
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
