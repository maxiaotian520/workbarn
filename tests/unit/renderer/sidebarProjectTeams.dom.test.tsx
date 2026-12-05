import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Message } from '@arco-design/web-react';
import { MemoryRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  openConversation: vi.fn(),
  projects: [] as unknown[],
  teams: [] as unknown[],
  expanded: [] as string[],
  conversations: [] as unknown[],
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => (options?.count ? `${key}:${options.count}` : key),
  }),
}));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => mocks.navigate,
}));
vi.mock('@/renderer/components/workspace/useSidebarProjects', () => ({
  SIDEBAR_PROJECTS_SWR_KEY: 'workbarn.projects',
  useSidebarProjects: () => mocks.projects,
}));
vi.mock('@/renderer/pages/team/hooks/useTeamList', () => ({
  useTeamList: () => ({ teams: mocks.teams, removeTeam: vi.fn() }),
}));
vi.mock('@/renderer/components/workspace/ProjectCreateModal', () => ({
  default: ({ visible }: { visible: boolean }) => (visible ? <div data-testid='project-create-modal' /> : null),
}));
vi.mock('@/renderer/components/workspace/projectMembers/ProjectMembersModal', () => ({
  default: ({ project }: { project: { displayName: string } }) => (
    <div data-testid='project-members-modal'>{project.displayName}</div>
  ),
}));
vi.mock('@/renderer/components/base/WorkbarnModal', () => ({ default: () => null }));
// Conversation rows are the normal history rows; here they only need to show which conversation is listed.
vi.mock('@/renderer/pages/conversation/GroupedHistory/ConversationRow', () => ({
  default: ({
    conversation,
    teammateCount,
    selected,
    onConversationClick,
  }: {
    conversation: { name: string };
    teammateCount?: number;
    selected: boolean;
    onConversationClick: (conversation: unknown) => void;
  }) => (
    <div
      data-testid='sidebar-conversation'
      data-teammates={teammateCount ?? ''}
      data-selected={String(selected)}
      onClick={() => onConversationClick(conversation)}
    >
      {conversation.name}
    </div>
  ),
}));
vi.mock('@/renderer/hooks/context/LayoutContext', () => ({ useLayoutContext: () => ({ isMobile: false }) }));
vi.mock('@/renderer/pages/cron', () => ({
  useCronJobsMap: () => ({ getJobStatus: () => undefined, markAsRead: vi.fn(), setActiveConversation: vi.fn() }),
}));
vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useConversations', () => ({
  useConversations: () => ({
    conversations: mocks.conversations,
    isConversationGenerating: () => false,
    isConversationWaitingConfirmation: () => false,
    hasCompletionUnread: () => false,
    isManualUnread: () => false,
    markManualUnread: vi.fn(),
    clearManualUnread: vi.fn(),
    expandedWorkspaces: mocks.expanded,
    pinnedConversations: [],
    timelineSections: [],
    handleToggleWorkspace: vi.fn(),
    collapsedSections: new Set<string>(),
    toggleSection: vi.fn(),
  }),
}));
vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useBatchSelection', () => ({
  useBatchSelection: () => ({
    selectedConversationIds: new Set<string>(),
    setSelectedConversationIds: vi.fn(),
    selectedCount: 0,
    allSelected: false,
    toggleSelectedConversation: vi.fn(),
    handleToggleSelectAll: vi.fn(),
  }),
}));
vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useConversationActions', () => ({
  useConversationActions: () => ({
    renameModalVisible: false,
    renameModalName: '',
    archiveProjectTarget: null,
    dropdownVisibleId: null,
    handleConversationClick: mocks.openConversation,
  }),
}));
vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useDragAndDrop', () => ({
  useDragAndDrop: () => ({ sensors: [], handleDragEnd: vi.fn(), isDragEnabled: false }),
}));
vi.mock('@/renderer/pages/conversation/GroupedHistory/hooks/useConversationProjectMove', () => ({
  useConversationProjectMove: () => ({
    dropTargetWorkspace: null,
    getDragSourceProps: () => ({}),
    getDropTargetProps: () => ({}),
  }),
}));
import { ipcBridge } from '@/common';
import WorkspaceGroupedHistory from '@/renderer/pages/conversation/GroupedHistory';

const trading = {
  workspace: 'D:/Projects/Trading',
  displayName: 'Trading',
  conversations: [],
  members: [
    { assistantId: 'claude', name: 'Claude', leader: false },
    { assistantId: 'codex', name: 'Codex', leader: true },
  ],
};
const renderSidebar = (route = '/') =>
  render(
    <MemoryRouter initialEntries={[route]}>
      <WorkspaceGroupedHistory />
    </MemoryRouter>
  );

beforeEach(() => {
  window.workbarnAPI = { request: vi.fn() };
  mocks.projects = [];
  mocks.teams = [];
  mocks.expanded = ['D:/Projects/Trading'];
  mocks.conversations = [];
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete window.workbarnAPI;
});

describe('projects with members in the sidebar', () => {
  it('always offers a "+" next to Projects that opens the new-project dialog', () => {
    renderSidebar();
    expect(screen.getByText('conversation.history.projectsSection')).toBeTruthy();
    expect(screen.queryByTestId('project-create-modal')).toBeNull();
    fireEvent.click(screen.getByTestId('sidebar-new-project'));
    expect(screen.getByTestId('project-create-modal')).toBeTruthy();
  });
  it('lists the project team inside its project and opens the team page', () => {
    mocks.projects = [trading];
    mocks.teams = [
      { id: 'team-1', name: 'Login bug', workspace: 'D:\\Projects\\Trading', assistants: [{}, {}] },
      { id: 'team-x', name: 'Other', workspace: 'D:/Elsewhere', assistants: [{}] },
    ];
    renderSidebar();
    const rows = screen.getAllByTestId('sidebar-project-team');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('update.workbarn.projectTeamRowNamed:2');
    // Every team row has its own actions menu (delete).
    expect(screen.getAllByTestId('sidebar-project-team-actions')).toHaveLength(1);
    fireEvent.click(rows[0]);
    expect(mocks.navigate).toHaveBeenCalledWith('/team/team-1');
  });
  it('keeps a conversation that gained teammates as its own ordinary row, with a teammate badge', () => {
    const original = {
      id: 'c-orig',
      name: 'Login bug',
      type: 'acp',
      createTime: 1,
      modifyTime: 1,
      extra: { workspace: 'D:/Projects/Trading' },
    };
    const other = { ...original, id: 'c-other', name: 'Other chat' };
    mocks.projects = [{ ...trading, conversations: [original, other] }];
    localStorage.setItem('workbarn.teamSource.team-1', JSON.stringify({ conversationId: 'c-orig', name: 'Login bug' }));
    // "Add members" was clicked twice: the newer team is the one the conversation continues as.
    localStorage.setItem(
      'workbarn.teamSource.team-old',
      JSON.stringify({ conversationId: 'c-orig', name: 'Login bug' })
    );
    mocks.teams = [
      { id: 'team-old', name: 'Login bug', workspace: 'D:/Projects/Trading', assistants: [{}, {}], created_at: 1 },
      { id: 'team-1', name: 'Login bug', workspace: 'D:/Projects/Trading', assistants: [{}, {}], created_at: 2 },
    ];
    const rows = (): HTMLElement[] => screen.queryAllByTestId('sidebar-conversation');
    renderSidebar('/conversation/c-orig');
    // No extra team layer for it: the conversation's own row stays, with a teammate badge.
    expect(rows().map((row) => [row.textContent, row.dataset.teammates])).toEqual([
      ['Login bug', '1'],
      ['Other chat', ''],
    ]);
    // Only the older duplicate is still listed as a team row, so it can be deleted.
    expect(screen.getAllByTestId('sidebar-project-team')).toHaveLength(1);
    // It opens like any conversation; the conversation page shows the group chat in place.
    fireEvent.click(rows()[0]);
    expect(mocks.openConversation).toHaveBeenCalledWith(original);
    expect(mocks.navigate).not.toHaveBeenCalledWith('/team/team-1');
    cleanup();
    // Team deleted: it is a plain conversation again.
    mocks.teams = [];
    renderSidebar();
    expect(rows().map((row) => [row.textContent, row.dataset.teammates])).toEqual([
      ['Login bug', ''],
      ['Other chat', ''],
    ]);
    expect(screen.queryByTestId('sidebar-project-team')).toBeNull();
    localStorage.clear();
  });
  it('recognises the conversation an older team was made from, so it has no team layer either', () => {
    const original = {
      id: 'c-orig',
      name: 'Design review',
      type: 'acp',
      created_at: 100,
      modified_at: 100,
      extra: { workspace: 'D:\\Projects\\Trading' },
    };
    mocks.projects = [{ ...trading, conversations: [original] }];
    mocks.conversations = [original];
    // Made before "add members" recorded its conversation: no stored link.
    mocks.teams = [
      {
        id: 'team-legacy',
        name: 'Design review',
        workspace: 'D:\\Projects\\Trading',
        created_at: 500,
        assistants: [{ conversation_id: 'leader-conv' }, { conversation_id: 'codex-conv' }],
      },
    ];
    const update = vi.spyOn(ipcBridge.conversation.update, 'invoke').mockResolvedValue(true as never);
    renderSidebar();
    expect(screen.queryByTestId('sidebar-project-team')).toBeNull();
    const row = screen.getByTestId('sidebar-conversation');
    expect([row.textContent, row.dataset.teammates]).toEqual(['Design review', '1']);
    // The link is kept, on the conversation itself, so it opens as the group chat with its history.
    expect(JSON.parse(localStorage.getItem('workbarn.teamSource.team-legacy') ?? 'null')).toEqual({
      conversationId: 'c-orig',
      name: 'Design review',
    });
    expect(update).toHaveBeenCalledWith({
      id: 'c-orig',
      updates: { extra: { workbarn_team_id: 'team-legacy' } },
      merge_extra: true,
    });
    update.mockRestore();
    localStorage.clear();
  });
  it('reveals a collapsed team-only project while its team page is open', () => {
    mocks.projects = [trading];
    mocks.teams = [{ id: 'team-1', workspace: 'D:/Projects/Trading', assistants: [{}, {}] }];
    mocks.expanded = [];
    renderSidebar('/guid');
    expect(screen.queryByTestId('sidebar-project-team')).toBeNull();
    cleanup();
    renderSidebar('/team/team-1');
    expect(screen.getByTestId('sidebar-project-team')).toBeTruthy();
  });
  it('starts a new project conversation with the project leader preselected', () => {
    mocks.projects = [trading];
    renderSidebar();
    fireEvent.click(screen.getByText('update.workbarn.newProjectConversation'));
    expect(mocks.navigate).toHaveBeenCalledWith('/guid', {
      state: { workspace: 'D:/Projects/Trading', selectedAssistantId: 'codex' },
    });
  });
  it('lists every project once under Projects, with no separate Code section', () => {
    const engine = { workspace: 'D:/Projects/Engine', displayName: 'Engine', conversations: [], code: true };
    mocks.projects = [trading, engine];
    mocks.expanded = [];
    renderSidebar();
    const text = document.body.textContent ?? '';
    const projectsAt = text.indexOf('conversation.history.projectsSection');
    expect(text).not.toContain('update.workbarn.code.entry');
    expect(screen.queryByTestId('sidebar-new-code-project')).toBeNull();
    expect(screen.queryByTestId('sidebar-open-code')).toBeNull();
    expect(text.split('Engine')).toHaveLength(2);
    expect(text.split('Trading')).toHaveLength(2);
    expect(text.indexOf('Engine')).toBeGreaterThan(projectsAt);
    expect(text.indexOf('Trading')).toBeGreaterThan(projectsAt);
    // Only the project whose Code rules are on carries the Code mark.
    expect(screen.getAllByTestId('sidebar-project-code-tag')).toHaveLength(1);
  });
  it('starts a conversation on the ordinary start page for a project with Code rules on', () => {
    mocks.projects = [{ ...trading, code: true }];
    renderSidebar();
    fireEvent.click(screen.getByText('update.workbarn.newProjectConversation'));
    expect(mocks.navigate).toHaveBeenCalledWith('/guid', {
      state: { workspace: 'D:/Projects/Trading', selectedAssistantId: 'codex' },
    });
  });
  it('switches the Code rules of a project on and off from its menu', async () => {
    const request = vi.fn().mockResolvedValue({});
    window.workbarnAPI = { request };
    // The real toast cannot mount in the test DOM; only that it is shown matters here.
    const success = vi.spyOn(Message, 'success').mockImplementation(() => () => undefined);
    mocks.projects = [trading];
    renderSidebar();
    fireEvent.click(screen.getByLabelText('Project actions'));
    const turnOn = await screen.findByTestId('sidebar-project-code-rules');
    expect(turnOn.textContent).toContain('update.workbarn.code.rulesOn');
    fireEvent.click(turnOn);
    expect(request).toHaveBeenCalledWith('projectCode', { root: 'D:/Projects/Trading', value: true });
    await waitFor(() => expect(success).toHaveBeenCalledWith('update.workbarn.code.rulesOnDone'));
    cleanup();
    mocks.projects = [{ ...trading, code: true }];
    renderSidebar();
    fireEvent.click(screen.getByLabelText('Project actions'));
    const turnOff = await screen.findByTestId('sidebar-project-code-rules');
    expect(turnOff.textContent).toContain('update.workbarn.code.rulesOff');
    fireEvent.click(turnOff);
    expect(request).toHaveBeenCalledWith('projectCode', { root: 'D:/Projects/Trading', value: false });
    await waitFor(() => expect(success).toHaveBeenCalledWith('update.workbarn.code.rulesOffDone'));
    success.mockRestore();
  });
  it('keeps the original WebUI behaviour without the desktop bridge', () => {
    delete window.workbarnAPI;
    renderSidebar();
    expect(screen.queryByTestId('sidebar-new-project')).toBeNull();
    expect(screen.getByText('conversation.history.noHistory')).toBeTruthy();
  });
});
