import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/common', () => ({ ipcBridge: { conversation: { update: { invoke: vi.fn() } } } }));
vi.mock('@/renderer/pages/team/hooks/useTeamList', () => ({ useTeamList: () => ({ teams: [] }) }));

import { isLinkedTo, teamOfConversation, teamsByConversation } from '@/renderer/pages/team/groupChat/conversationTeam';
import { DIRECT_NOTE, directMemberInput, saveTeamHandoff } from '@/renderer/pages/team/groupChat/teamHandoff';
import { rememberTeamSource } from '@/renderer/pages/team/groupChat/teamSource';
import type { TTeam } from '@/common/types/team/teamTypes';

const team = (id: string, created_at: number, name = 'Design review'): TTeam =>
  ({ id, name, workspace: 'D:/App', created_at, assistants: [{ conversation_id: 'lead-' + id }] }) as never;
const conversation = (id: string, created_at: number, extra: Record<string, unknown> = {}) => ({
  id,
  name: 'Design review',
  created_at,
  extra: { workspace: 'D:/App', ...extra },
});

afterEach(() => localStorage.clear());

describe('which team gives a conversation its teammates', () => {
  it('prefers the link stored on the conversation', () => {
    const teams = [team('t1', 50), team('t2', 60)];
    rememberTeamSource('t2', { conversationId: 'c1', name: 'Design review' });
    expect(teamOfConversation(conversation('c1', 10, { workbarn_team_id: 't1' }), teams)?.id).toBe('t1');
    expect(isLinkedTo(conversation('c1', 10, { workbarn_team_id: 't1' }), 't1')).toBe(true);
  });
  it('falls back to the recorded source, and ignores a link to a deleted team', () => {
    rememberTeamSource('t2', { conversationId: 'c1', name: 'Design review' });
    expect(teamOfConversation(conversation('c1', 10, { workbarn_team_id: 'gone' }), [team('t2', 60)])?.id).toBe('t2');
  });
  it('does not guess by name on its own: an ordinary conversation has no team', () => {
    expect(teamOfConversation(conversation('c1', 10), [team('t1', 50)])).toBeUndefined();
  });
  it('over the whole list, a legacy team belongs to the newest same-name conversation before it', () => {
    const map = teamsByConversation([conversation('old', 5), conversation('c1', 10)], [team('t1', 50)]);
    expect(map.get('c1')?.id).toBe('t1');
    expect(map.has('old')).toBe(false);
  });
});

describe('direct messages in a group conversation', () => {
  it('asks the member to answer itself and adds the earlier conversation once', () => {
    saveTeamHandoff('t1', 'Earlier: the login bug');
    const first = directMemberInput('t1', 's1', 'What do you think?');
    expect(first).toContain('What do you think?');
    expect(first).toContain(DIRECT_NOTE);
    expect(first).toContain('Earlier: the login bug');
    const second = directMemberInput('t1', 's1', 'And now?');
    expect(second).toContain(DIRECT_NOTE);
    expect(second).not.toContain('Earlier: the login bug');
  });
  it('leaves slash commands alone', () => {
    saveTeamHandoff('t1', 'Earlier');
    expect(directMemberInput('t1', 's1', '/compact')).toBe('/compact');
  });
});
