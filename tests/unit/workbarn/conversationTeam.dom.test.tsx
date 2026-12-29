import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SWRConfig } from 'swr';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createTeam: vi.fn(),
  ensureSession: vi.fn(),
  update: vi.fn(),
  messages: vi.fn(),
  sendTeam: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => (options?.name ? `${key}:${options.name}` : key),
  }),
}));
vi.mock('react-router-dom', async (original) => ({ ...(await original<object>()), useNavigate: () => mocks.navigate }));
vi.mock('@renderer/hooks/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/common', () => ({
  ipcBridge: {
    database: { getConversationMessages: { invoke: mocks.messages } },
    team: { ensureSession: { invoke: mocks.ensureSession }, sendMessage: { invoke: mocks.sendTeam } },
    conversation: { update: { invoke: mocks.update } },
  },
}));
vi.mock('@/renderer/components/workspace/projectMembers/projectTeam', async (original) => ({
  ...(await original<object>()),
  createProjectTeam: mocks.createTeam,
}));
// The member picker is upstream team UI; here it shows what it was given and can add Codex.
vi.mock('@/renderer/components/workspace/projectMembers/ProjectMemberPicker', () => ({
  default: ({
    members,
    leaderSelectionId,
    onChange,
  }: {
    members: Array<{ selectionId: string; assistant: { name: string } }>;
    leaderSelectionId?: string;
    onChange: (members: unknown[], leader?: string) => void;
  }) => (
    <div>
      <span data-testid='picked'>{members.map((member) => member.assistant.name).join(',')}</span>
      <span data-testid='leader'>{leaderSelectionId}</span>
      <span
        data-testid='add-codex'
        onClick={() =>
          onChange(
            [...members, { selectionId: 'codex-1', assistant: { id: 'codex', name: 'Codex', backend: 'codex' } }],
            leaderSelectionId
          )
        }
      />
    </div>
  ),
}));
import { directInput } from '@/common/chat/agentHandOff';
import { Message } from '@arco-design/web-react';
import ConversationTeamButton from '@/renderer/components/workspace/projectMembers/ConversationTeamButton';
import { readTeamSource } from '@/renderer/pages/team/groupChat/teamSource';
import { startConversationTeam } from '@/renderer/pages/team/groupChat/conversationTeam';
import { withHandoff } from '@/renderer/pages/team/groupChat/teamHandoff';

const conversation = {
  id: 'c1',
  name: 'Login bug',
  type: 'acp',
  extra: { workspace: 'D:/Projects/App' },
  assistant: { id: 'claude', name: 'Claude Code', backend: 'claude', source: 'builtin', avatar: '' },
} as never;
const text = (id: string, position: 'left' | 'right', content: string, created_at: number) => ({
  id,
  type: 'text',
  position,
  created_at,
  content: { content },
});
const renderButton = () =>
  render(
    <MemoryRouter initialEntries={['/conversation/c1']}>
      <SWRConfig value={{ provider: () => new Map() }}>
        <ConversationTeamButton conversation={conversation} />
      </SWRConfig>
    </MemoryRouter>
  );
const confirm = (): void => {
  fireEvent.click(screen.getByTestId('conversation-add-members'));
  fireEvent.click(screen.getByTestId('add-codex'));
  fireEvent.click(screen.getByRole('button', { name: 'update.workbarn.conversationStartTeam' }));
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

describe('add members to an existing conversation', () => {
  it('starts with the conversation assistant as leader and needs at least one more member', () => {
    renderButton();
    fireEvent.click(screen.getByTestId('conversation-add-members'));
    expect(screen.getByTestId('picked').textContent).toBe('Claude Code');
    expect(screen.getByTestId('leader').textContent).toBe('current-claude');
    expect(screen.getByRole('button', { name: 'update.workbarn.conversationStartTeam' }).hasAttribute('disabled')).toBe(
      true
    );
  });
  it('after an agent switch, starts with the agent answering now as leader and hands over every part', async () => {
    const switched = {
      id: 'c2',
      name: 'Login bug',
      type: 'acp',
      extra: {},
      assistant: { id: 'codex', name: 'Codex', backend: 'codex', source: 'builtin', avatar: '' },
    } as never;
    mocks.messages.mockImplementation(async ({ conversation_id }: { conversation_id: string }) => ({
      items:
        conversation_id === 'c1'
          ? [text('m1', 'right', 'Why does login fail?', 1)]
          : [text('m3', 'left', 'Codex found the token bug', 3)],
    }));
    mocks.createTeam.mockResolvedValue({ id: 'team-4' });
    mocks.ensureSession.mockResolvedValue(undefined);
    mocks.update.mockResolvedValue(true);
    render(
      <MemoryRouter initialEntries={['/conversation/c1']}>
        <SWRConfig value={{ provider: () => new Map() }}>
          <ConversationTeamButton conversation={conversation} current={switched} partIds={['c1', 'c2']} />
        </SWRConfig>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByTestId('conversation-add-members'));
    expect(screen.getByTestId('picked').textContent).toBe('Codex');
    expect(screen.getByTestId('leader').textContent).toBe('current-codex');
    fireEvent.click(screen.getByTestId('add-codex'));
    fireEvent.click(screen.getByRole('button', { name: 'update.workbarn.conversationStartTeam' }));
    await waitFor(() => expect(mocks.ensureSession).toHaveBeenCalledWith({ team_id: 'team-4' }));
    // The team is still linked to the root, so the same sidebar row becomes the group conversation.
    expect(mocks.update.mock.calls[0][0]).toMatchObject({ id: 'c1' });
    expect(mocks.messages).toHaveBeenCalledWith({ conversation_id: 'c2', limit: 200 });
    // A draft typed after the agent switch sits in the newest part; the group chat takes it over from there too.
    expect(readTeamSource('team-4')?.parts).toEqual(['c1', 'c2']);
    const first = withHandoff('team-4', 'slot-x', 'Hi');
    expect(first.indexOf('Why does login fail?')).toBeLessThan(first.indexOf('Codex found the token bug'));
  });
  it('lets the members join this conversation in place, without a kickoff turn', async () => {
    mocks.messages.mockResolvedValue({
      items: [text('m2', 'left', 'Found it in auth.ts', 2), text('m1', 'right', 'Why does login fail?', 1)],
    });
    mocks.createTeam.mockResolvedValue({ id: 'team-3' });
    mocks.ensureSession.mockResolvedValue(undefined);
    mocks.update.mockResolvedValue(true);
    renderButton();
    confirm();
    // The conversation itself stores its team, so this same page and sidebar row become the group conversation.
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        id: 'c1',
        updates: { extra: { workbarn_team_id: 'team-3' } },
        merge_extra: true,
      })
    );
    expect(mocks.createTeam.mock.calls[0][0]).toMatchObject({
      userId: 'u1',
      name: 'Login bug',
      workspace: 'D:/Projects/App',
      members: [
        { assistantId: 'claude', name: 'Claude Code', backend: 'claude', leader: true },
        { assistantId: 'codex', name: 'Codex', backend: 'codex', leader: false },
      ],
    });
    expect(mocks.ensureSession).toHaveBeenCalledWith({ team_id: 'team-3' });
    // The group chat takes over the unsent draft typed in this conversation.
    expect(readTeamSource('team-3')).toEqual({ conversationId: 'c1', name: 'Login bug', parts: ['c1'] });
    // No second tab, no navigation: the dialog closes and the conversation reloads as a group.
    expect(mocks.navigate).not.toHaveBeenCalled();
    // The conversation so far, oldest first, goes to each member the first time it is addressed.
    const first = withHandoff('team-3', 'slot-codex', 'Hi');
    expect(first).toContain('You were added to an existing conversation');
    expect(first.indexOf('User: Why does login fail?')).toBeLessThan(first.indexOf('Assistant: Found it in auth.ts'));
    expect(withHandoff('team-3', 'slot-codex', 'Again')).toBe('Again');
  });
  it('gives every member the page’s working rules before the conversation so far, and tells the page', async () => {
    mocks.messages.mockResolvedValue({ items: [text('m1', 'right', 'Fix the inbox', 1)] });
    mocks.createTeam.mockResolvedValue({ id: 'team-5' });
    mocks.ensureSession.mockResolvedValue(undefined);
    mocks.update.mockResolvedValue(true);
    const onJoined = vi.fn();
    render(
      <MemoryRouter initialEntries={['/improvements']}>
        <SWRConfig value={{ provider: () => new Map() }}>
          <ConversationTeamButton
            conversation={conversation}
            labeled
            context='Working rules: build and install every change.'
            onJoined={onJoined}
          />
        </SWRConfig>
      </MemoryRouter>
    );
    // In a row of named tools the button carries its name.
    expect(screen.getByTestId('conversation-add-members').textContent).toBe('update.workbarn.conversationAddMembers');
    confirm();
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith('team-5'));
    const first = withHandoff('team-5', 'slot-codex', 'Hi');
    expect(first.indexOf('Working rules: build and install every change.')).toBeGreaterThan(0);
    expect(first.indexOf('Working rules')).toBeLessThan(first.indexOf('You were added to an existing conversation'));
    expect(first).toContain('User: Fix the inbox');
  });
  it('keeps the dialog and reports when the team cannot be formed', async () => {
    const notice = vi.spyOn(Message, 'error').mockImplementation(() => () => {});
    mocks.messages.mockResolvedValue({ items: [] });
    mocks.createTeam.mockRejectedValue(new Error('backend down'));
    renderButton();
    confirm();
    await waitFor(() => expect(notice).toHaveBeenCalledWith('update.workbarn.projectTeamFailed'));
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
});

describe('a conversation that starts as a group chat', () => {
  const team = {
    id: 'team-9',
    assistants: [
      { slot_id: 'slot-codex', role: 'teammate' },
      { slot_id: 'slot-claude', role: 'leader' },
    ],
  };
  const members = [
    { assistantId: 'claude', name: 'Claude', backend: 'claude', leader: true },
    { assistantId: 'codex', name: 'Codex', backend: 'codex', leader: false },
  ];

  it('creates the team in the folder, links it to the conversation and gives the Leader the first message', async () => {
    mocks.createTeam.mockResolvedValue(team);
    mocks.ensureSession.mockResolvedValue(undefined);
    mocks.update.mockResolvedValue(true);
    mocks.sendTeam.mockResolvedValue(undefined);
    const files = [{ kind: 'upload', path: 'C:/a.png' }] as never;
    await startConversationTeam({
      conversation,
      userId: 'u1',
      workspace: 'D:/Workbarn/Job-Seeking',
      members,
      message: 'Polish my resume',
      files,
      context: 'App rules: ask before saving.',
    });
    expect(mocks.createTeam).toHaveBeenCalledWith({
      userId: 'u1',
      name: 'Login bug',
      workspace: 'D:/Workbarn/Job-Seeking',
      members,
    });
    expect(mocks.ensureSession).toHaveBeenCalledWith({ team_id: 'team-9' });
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'c1', updates: { extra: { workbarn_team_id: 'team-9' } } })
    );
    expect(readTeamSource('team-9')?.conversationId).toBe('c1');
    // The Leader gets the app's rules with the first message, once; the others get them when first addressed.
    const sent = mocks.sendTeam.mock.calls[0][0] as { team_id: string; input: string; files: unknown };
    expect(sent.team_id).toBe('team-9');
    expect(sent.files).toBe(files);
    expect(sent.input.startsWith('Polish my resume')).toBe(true);
    expect(sent.input).toContain('App rules: ask before saving.');
    expect(withHandoff('team-9', 'slot-claude', 'Next')).toBe('Next');
    expect(withHandoff('team-9', 'slot-codex', 'Hi')).toContain('App rules: ask before saving.');
  });

  it('asks the Leader to answer itself, also when the page has no rules', async () => {
    mocks.createTeam.mockResolvedValue(team);
    mocks.update.mockResolvedValue(true);
    await startConversationTeam({ conversation, userId: 'u1', workspace: 'D:/w', members, message: 'Hello' });
    expect(mocks.sendTeam).toHaveBeenCalledWith({ team_id: 'team-9', input: directInput('Hello'), files: [] });
  });
});
