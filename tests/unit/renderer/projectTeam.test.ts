import { afterEach, describe, expect, it, vi } from 'vitest';
import { directInput } from '@/common/chat/agentHandOff';
import type { TTeam } from '@/common/types/team/teamTypes';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  resolve: vi.fn(),
  ensureSession: vi.fn(),
  sendMessage: vi.fn(),
  calls: [] as string[],
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    team: {
      create: { invoke: mocks.create },
      ensureSession: { invoke: mocks.ensureSession },
      sendMessage: { invoke: mocks.sendMessage },
    },
  },
}));
vi.mock('@renderer/pages/team/components/teamCreateModelResolver', () => ({
  resolveDefaultTeamAgentModel: mocks.resolve,
}));
import {
  createProjectTeam,
  defaultProjectAssistantId,
  startTeamConversation,
  teamsForWorkspace,
  toProjectMembers,
} from '@/renderer/components/workspace/projectMembers/projectTeam';

const draft = (selectionId: string, id: string, backend?: string) => ({
  selectionId,
  assistant: { id, name: id.toUpperCase(), backend },
});

afterEach(() => vi.clearAllMocks());

describe('project team helpers', () => {
  it('turns picked assistants into members with one leader', () => {
    const drafts = [draft('a', 'claude', 'claude'), draft('b', 'codex', 'codex')];
    expect(toProjectMembers(drafts, 'b')).toEqual([
      { assistantId: 'claude', name: 'CLAUDE', backend: 'claude', leader: false },
      { assistantId: 'codex', name: 'CODEX', backend: 'codex', leader: true },
    ]);
    expect(toProjectMembers(drafts, 'missing').map((member) => member.leader)).toEqual([true, false]);
    expect(toProjectMembers([])).toEqual([]);
  });
  it('starts new project conversations with the leader, else the first member', () => {
    expect(defaultProjectAssistantId(undefined)).toBeUndefined();
    expect(defaultProjectAssistantId([{ assistantId: 'claude', name: 'C' }])).toBe('claude');
    expect(
      defaultProjectAssistantId([
        { assistantId: 'claude', name: 'C' },
        { assistantId: 'codex', name: 'X', leader: true },
      ])
    ).toBe('codex');
  });
  it('finds a project team by its folder regardless of slashes and case', () => {
    const teams = [
      { id: 't1', workspace: 'D:\\Projects\\Trading\\' },
      { id: 't2', workspace: 'D:/Other' },
      { id: 't3', workspace: '' },
    ] as TTeam[];
    expect(teamsForWorkspace(teams, 'd:/projects/trading').map((team) => team.id)).toEqual(['t1']);
  });
  it('creates the team in the project folder with the leader and teammates', async () => {
    mocks.resolve.mockImplementation(async ({ assistant_backend }: { assistant_backend?: string }) =>
      assistant_backend === 'codex' ? 'gpt-5.6-sol' : 'opus'
    );
    mocks.create.mockResolvedValue({ id: 'team-1' });
    const team = await createProjectTeam({
      userId: 'u1',
      name: 'Trading',
      workspace: 'D:/Projects/Trading',
      members: [
        { assistantId: 'claude', name: 'Claude Code', backend: 'claude', leader: true },
        { assistantId: 'codex', name: 'Codex', backend: 'codex', leader: false },
      ],
    });
    expect(team).toEqual({ id: 'team-1' });
    expect(mocks.create).toHaveBeenCalledWith({
      user_id: 'u1',
      name: 'Trading',
      workspace: 'D:/Projects/Trading',
      workspace_mode: 'shared',
      agents: [
        { role: 'leader', assistant_name: 'Claude Code', assistant_id: 'claude', model: 'opus' },
        { role: 'teammate', assistant_name: 'Codex', assistant_id: 'codex', model: 'gpt-5.6-sol' },
      ],
    });
  });
  it('surfaces a bridge failure instead of returning a broken team', async () => {
    mocks.resolve.mockResolvedValue('opus');
    mocks.create.mockResolvedValue({ __bridgeError: true, message: 'backend unavailable' });
    await expect(
      createProjectTeam({ userId: 'u1', name: 'x', workspace: 'D:/x', members: [{ assistantId: 'a', name: 'A' }] })
    ).rejects.toThrow('backend unavailable');
  });
  it('starts a conversation team: create, open the session, then hand the leader the first message', async () => {
    mocks.calls.length = 0;
    mocks.resolve.mockResolvedValue('opus');
    mocks.create.mockImplementation(async () => (mocks.calls.push('create'), { id: 'team-7' }));
    mocks.ensureSession.mockImplementation(async () => mocks.calls.push('session'));
    mocks.sendMessage.mockImplementation(async () => mocks.calls.push('send'));
    const team = await startTeamConversation({
      userId: 'u1',
      name: 'Fix login',
      workspace: 'D:/Projects/App',
      members: [
        { assistantId: 'claude', name: 'Claude', leader: true },
        { assistantId: 'codex', name: 'Codex', leader: false },
      ],
      message: 'Fix the login bug',
    });
    expect(team).toEqual({ id: 'team-7' });
    expect(mocks.calls).toEqual(['create', 'session', 'send']);
    expect(mocks.ensureSession).toHaveBeenCalledWith({ team_id: 'team-7' });
    expect(mocks.sendMessage).toHaveBeenCalledWith({
      team_id: 'team-7',
      input: directInput('Fix the login bug'),
      files: [],
    });
  });
  it('sends nothing when the team cannot be created', async () => {
    mocks.resolve.mockResolvedValue('opus');
    mocks.create.mockResolvedValue({ __bridgeError: true, message: 'no backend' });
    await expect(
      startTeamConversation({
        userId: 'u',
        name: 'x',
        workspace: '',
        members: [{ assistantId: 'a', name: 'A' }],
        message: 'm',
      })
    ).rejects.toThrow('no backend');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });
});
