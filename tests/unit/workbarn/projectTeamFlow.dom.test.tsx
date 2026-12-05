import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SWRConfig } from 'swr';

const mocks = vi.hoisted(() => ({ navigate: vi.fn(), createTeam: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => mocks.navigate,
}));
vi.mock('@renderer/hooks/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/renderer/components/workspace/projectMembers/projectTeam', async (original) => ({
  ...(await original<object>()),
  createProjectTeam: mocks.createTeam,
}));
// The picker itself is upstream team UI; here it only hands the dialog a chosen lineup.
vi.mock('@/renderer/components/workspace/projectMembers/ProjectMemberPicker', () => ({
  default: ({ onChange }: { onChange: (members: unknown[], leader?: string) => void }) => (
    <div>
      <span
        data-testid='pick-claude'
        onClick={() =>
          onChange([{ selectionId: 's1', assistant: { id: 'claude', name: 'Claude', backend: 'claude' } }], 's1')
        }
      />
      <span
        data-testid='pick-team'
        onClick={() =>
          onChange(
            [
              { selectionId: 's1', assistant: { id: 'claude', name: 'Claude', backend: 'claude' } },
              { selectionId: 's2', assistant: { id: 'codex', name: 'Codex', backend: 'codex' } },
            ],
            's2'
          )
        }
      />
    </div>
  ),
}));
import { Message } from '@arco-design/web-react';
import ProjectCreateModal from '@/renderer/components/workspace/ProjectCreateModal';

const project = { id: 'p1', name: 'Trading', workspace: 'D:/Projects/Trading' };
const renderModal = () =>
  render(
    <MemoryRouter>
      <SWRConfig value={{ provider: () => new Map() }}>
        <ProjectCreateModal visible onClose={vi.fn()} />
      </SWRConfig>
    </MemoryRouter>
  );
const createNamed = (): void => {
  fireEvent.change(screen.getByTestId('new-project-name'), { target: { value: 'Trading' } });
  fireEvent.click(screen.getByText('common.create'));
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete window.workbarnAPI;
});

describe('new project with members', () => {
  it('one member: opens a conversation in the project with that assistant preselected, no team', async () => {
    const request = vi.fn().mockResolvedValue(project);
    window.workbarnAPI = { request };
    renderModal();
    fireEvent.click(screen.getByTestId('pick-claude'));
    createNamed();
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/guid', {
        state: { workspace: project.workspace, selectedAssistantId: 'claude' },
      })
    );
    expect(request).toHaveBeenCalledWith('projectCreate', {
      mode: 'new',
      name: 'Trading',
      root: '',
      members: [{ assistantId: 'claude', name: 'Claude', backend: 'claude', leader: true }],
    });
    expect(mocks.createTeam).not.toHaveBeenCalled();
  });
  it('several members: saves them, forms the team in the project folder and opens it', async () => {
    window.workbarnAPI = { request: vi.fn().mockResolvedValue(project) };
    mocks.createTeam.mockResolvedValue({ id: 'team-9' });
    renderModal();
    fireEvent.click(screen.getByTestId('pick-team'));
    createNamed();
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/team/team-9'));
    expect(mocks.createTeam).toHaveBeenCalledWith({
      userId: 'u1',
      name: 'Trading',
      workspace: project.workspace,
      members: [
        { assistantId: 'claude', name: 'Claude', backend: 'claude', leader: false },
        { assistantId: 'codex', name: 'Codex', backend: 'codex', leader: true },
      ],
    });
  });
  it('keeps the project and falls back to a leader conversation when the team cannot be formed', async () => {
    const notice = vi.spyOn(Message, 'error').mockImplementation(() => () => {});
    window.workbarnAPI = { request: vi.fn().mockResolvedValue(project) };
    mocks.createTeam.mockRejectedValue(new Error('backend down'));
    renderModal();
    fireEvent.click(screen.getByTestId('pick-team'));
    createNamed();
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/guid', {
        state: { workspace: project.workspace, selectedAssistantId: 'codex' },
      })
    );
    expect(notice).toHaveBeenCalledWith('update.workbarn.projectTeamFailed');
  });
});
