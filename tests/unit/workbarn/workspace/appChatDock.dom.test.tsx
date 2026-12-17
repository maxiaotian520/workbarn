import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { SWRConfig } from 'swr';
import { WORKBARN_CONTEXT_START, stripWorkbarnContext, type AppChatContext } from '@/common/platformTypes';

const hooks = vi.hoisted(() => ({
  create: vi.fn(),
  listAssistants: vi.fn(),
  conversations: vi.fn(),
  getConversation: vi.fn(),
  request: vi.fn(),
  servers: vi.fn(),
  emit: vi.fn(),
  team: vi.fn(),
  getTeam: vi.fn(),
  startTeam: vi.fn(),
  message: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

vi.mock('@arco-design/web-react', async (original) => ({
  ...(await original<typeof import('@arco-design/web-react')>()),
  Message: hooks.message,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    assistants: { list: { invoke: hooks.listAssistants } },
    conversation: { create: { invoke: hooks.create } },
    database: { getUserConversations: { invoke: hooks.conversations } },
    team: { get: { invoke: hooks.getTeam } },
  },
}));
// The Auto progress card reads the main process's task list; the chat window's own tests cover it.
vi.mock('@renderer/pages/conversation/PlanBar/AutoTaskCard', () => ({ default: () => null }));
vi.mock('@renderer/hooks/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
// The group chat has its own tests; here: which conversation has teammates, and what the dock hands over.
vi.mock('@renderer/pages/team/groupChat/conversationTeam', () => ({
  useConversationTeam: hooks.team,
  startConversationTeam: hooks.startTeam,
}));
// The new-chat page's member picker: picks Claude and Codex, Codex leading.
vi.mock('@/renderer/components/workspace/projectMembers/GuidTeamMembers', () => ({
  default: ({ onTeamChange }: { onTeamChange: (team: unknown) => void }) => (
    <span
      data-testid='fake-pick-members'
      onClick={() =>
        onTeamChange({
          members: [
            { selectionId: 's1', assistant: { id: 'a-claude', name: 'Claude Code', backend: 'claude' } },
            { selectionId: 's2', assistant: { id: 'a-codex', name: 'Codex', backend: 'codex' } },
          ],
          leaderSelectionId: 's1',
        })
      }
    />
  ),
}));
vi.mock('@/renderer/components/workspace/projectMembers/ConversationTeamButton', () => ({
  default: ({ conversation, context }: { conversation: { id: string }; context?: string }) => (
    <span data-testid='fake-add-members' data-conversation={conversation.id}>
      {context}
    </span>
  ),
}));
vi.mock('@renderer/pages/team/TeamPage', () => ({
  default: ({
    team,
    embedded,
  }: {
    team: { id: string };
    embedded?: { testId?: string; actions?: React.ReactNode };
  }) => (
    <div data-testid='fake-team' data-team={team.id} data-frame={embedded?.testId}>
      {embedded?.actions}
    </div>
  ),
}));
vi.mock('@/renderer/hooks/mcp/catalog', () => ({
  ensureBackendMcpCatalog: async () => ({ userServers: hooks.servers() }),
  toSessionMcpServer: (server: { id: string; name: string; transport: unknown }) => ({
    id: server.id,
    name: server.name,
    transport: server.transport,
  }),
}));
vi.mock('@/renderer/utils/emitter', () => ({ emitter: { emit: hooks.emit } }));
vi.mock('@renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: hooks.getConversation,
}));
vi.mock('@renderer/pages/conversation/platforms/acp/AcpChat', () => ({
  default: ({ conversation_id }: { conversation_id: string }) => <div data-testid='fake-chat'>{conversation_id}</div>,
}));
vi.mock('@renderer/pages/conversation/hooks/useActiveLease', () => ({ useActiveLease: vi.fn() }));
vi.mock('@/renderer/components/agent/AcpModelSelector', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/SpeechInputButton', () => ({ default: () => null }));
vi.mock('@renderer/pages/guid/components/GuidModelSelector', () => ({ default: () => null }));
vi.mock('@/renderer/hooks/agent/useManagedAgents', () => ({
  useManagedAgentRuntimeCatalog: () => [{ id: 'agent-claude', yolo_id: 'bypassPermissions' }],
}));
vi.mock('@/renderer/utils/model/agentRuntimeCatalog', () => ({
  buildAgentRuntimeModeState: () => ({ options: [] }),
  buildAgentRuntimeModelInfo: () => ({ current_model_id: 'opus', current_model_label: 'Opus', available_models: [] }),
  buildAgentRuntimeThoughtLevelOption: () => null,
}));

import AppChatDock from '@renderer/pages/settings/Workbarn/SelfImprovementPage/Apps/AppChatDock';
import AppsPage from '@renderer/pages/settings/Workbarn/SelfImprovementPage/Apps';
import AppSurface from '@renderer/pages/settings/Workbarn/SelfImprovementPage/Apps/AppSurface';
import { AppTabContext } from '@/renderer/components/layout/Navigation/AppTabsContext';
import { isSidebarConversation } from '@renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';

const APP = {
  id: 'app_lab',
  name: 'Lab',
  url: 'http://127.0.0.1:8787/lab',
  workspace: 'D:\\Projects\\sample_app',
  projectId: 'project_lab',
  installedAt: '',
  microphone: false,
};
const claude = {
  id: 'a-claude',
  name: 'Claude Code',
  source: 'generated',
  enabled: true,
  agent_id: 'agent-claude',
  agent: { acp_backend: 'claude' },
};
const ANALYST = {
  id: 'mcp-analyst',
  name: 'stock-notes',
  enabled: true,
  transport: { type: 'stdio', command: 'python.exe', args: ['-m', 'analyst', 'mcp'] },
};
const conversation = (id: string, app: string | undefined, at: number) => ({
  id,
  name: 'chat ' + id,
  created_at: at,
  modified_at: at,
  assistant: { name: 'Claude Code', backend: 'claude' },
  extra: { workspace: APP.workspace, ...(app ? { workbarn_app: app } : {}) },
});

let context: AppChatContext;
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  context = { mcp: ['stock-notes'], permission: 'auto', context: 'Never place orders.', missing: [] };
  hooks.listAssistants.mockResolvedValue([claude]);
  hooks.team.mockReturnValue(undefined);
  hooks.create.mockResolvedValue({ id: 'new-conv' });
  hooks.servers.mockReturnValue([ANALYST]);
  hooks.getConversation.mockImplementation(async (id: string) => conversation(id, APP.id, 10));
  hooks.conversations.mockResolvedValue({
    items: [
      conversation('old', APP.id, 1),
      conversation('newer', APP.id, 5),
      conversation('other-app', 'app_other', 9),
      conversation('normal', undefined, 8),
    ],
  });
  hooks.request.mockImplementation(async (action: string) => {
    if (action === 'appChatContext') return context;
    if (action === 'appsList') return [APP];
    if (action === 'appHealth') return { online: true };
    return null;
  });
  Object.defineProperty(window, 'workbarnAPI', { value: { request: hooks.request }, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const swr = (node: React.ReactNode) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{node}</SWRConfig>
);

function Dock({ initial = null }: { initial?: string | null }): React.ReactElement {
  const [open, setOpen] = React.useState<string | null>(initial);
  return swr(<AppChatDock app={APP} width={440} conversationId={open} onOpen={setOpen} onClose={vi.fn()} />);
}

const startWith = async (text: string): Promise<void> => {
  const input = await screen.findByTestId('inbox-ai-request');
  fireEvent.change(input.querySelector('textarea') ?? input, { target: { value: text } });
  await waitFor(() => expect(screen.getByTestId('inbox-ai-begin')).not.toBeDisabled());
  fireEvent.click(screen.getByTestId('inbox-ai-begin'));
};

describe('app chat dock: new conversation', () => {
  it("creates it in the app's folder, marked with the app, with the chosen agent and model", async () => {
    render(<Dock />);
    await startWith('Why did swing lose today?');
    await waitFor(() => expect(hooks.create).toHaveBeenCalled());
    expect(hooks.create.mock.calls[0][0]).toMatchObject({
      assistant: { id: 'a-claude', conversation_overrides: { model: 'opus' } },
      extra: { workspace: APP.workspace, workbarn_app: APP.id, workbarn_engine: 'claude' },
    });
  });

  it("attaches the app's MCP connections by name", async () => {
    render(<Dock />);
    await startWith('Check the ledger');
    await waitFor(() => expect(hooks.create).toHaveBeenCalled());
    const { assistant, extra } = hooks.create.mock.calls[0][0];
    expect([assistant.conversation_overrides.mcp_ids, extra.selected_session_mcp_servers[0].id]).toEqual([
      ['mcp-analyst'],
      'mcp-analyst',
    ]);
  });

  it("uses the agent's full-auto mode only when the app asks for it", async () => {
    render(<Dock />);
    await startWith('Check the ledger');
    await waitFor(() => expect(hooks.create).toHaveBeenCalled());
    expect(hooks.create.mock.calls[0][0].assistant.conversation_overrides.permission).toBe('bypassPermissions');
  });

  it('leaves the permission to the agent when the app says ask', async () => {
    context = { ...context, permission: 'ask' };
    render(<Dock />);
    await startWith('Check the ledger');
    await waitFor(() => expect(hooks.create).toHaveBeenCalled());
    expect(hooks.create.mock.calls[0][0].assistant.conversation_overrides).not.toHaveProperty('permission');
  });

  it('shows only the typed words and sends the app context hidden', async () => {
    render(<Dock />);
    await startWith('Why did swing lose today?');
    await waitFor(() => expect(sessionStorage.getItem('acp_initial_message_new-conv')).not.toBeNull());
    const { input } = JSON.parse(sessionStorage.getItem('acp_initial_message_new-conv')!) as { input: string };
    expect([input.includes(WORKBARN_CONTEXT_START + '\nNever place orders.'), stripWorkbarnContext(input)]).toEqual([
      true,
      'Why did swing lose today?',
    ]);
  });

  it('opens the new conversation in the same chat as outside', async () => {
    render(<Dock />);
    await startWith('Hi');
    expect(await screen.findByTestId('fake-chat')).toHaveTextContent('new-conv');
  });

  it('warns about connections that are not set up and still starts', async () => {
    hooks.servers.mockReturnValue([]);
    render(<Dock />);
    await startWith('Hi');
    await waitFor(() => expect(hooks.create).toHaveBeenCalled());
    expect(hooks.message.warning).toHaveBeenCalledWith('update.apps.chat.missingConnections');
  });

  it('reports a failed start and keeps the composer', async () => {
    hooks.create.mockRejectedValue(new Error('backend down'));
    render(<Dock />);
    await startWith('Hi');
    await waitFor(() => expect(hooks.message.error).toHaveBeenCalledWith('update.embeddedChat.startFailed'));
    expect(screen.getByTestId('inbox-ai-request')).toBeInTheDocument();
  });
});

describe('app chat dock: history', () => {
  it("lists only this app's conversations, newest first", async () => {
    render(<Dock />);
    fireEvent.click(await screen.findByTestId('app-dock-history'));
    await waitFor(() => expect(screen.getAllByTestId('app-dock-history-item')).toHaveLength(2));
    const names = screen
      .getAllByTestId('app-dock-history-item')
      .map((row) => /chat (\S+?)Claude/.exec(row.textContent ?? '')?.[1]);
    expect(names).toEqual(['newer', 'old']);
  });

  it('continues a conversation opened from the history', async () => {
    render(<Dock />);
    fireEvent.click(await screen.findByTestId('app-dock-history'));
    const items = await screen.findAllByTestId('app-dock-history-item');
    fireEvent.click(items[1]);
    expect(await screen.findByTestId('fake-chat')).toHaveTextContent('old');
  });

  it("keeps dock conversations out of the main sidebar: they belong to the app's dock", () => {
    expect(isSidebarConversation(conversation('x', APP.id, 1))).toBe(false);
    expect(isSidebarConversation({ extra: { ...conversation('y', APP.id, 1).extra, workbarn_thread: 'x' } })).toBe(
      false
    );
    expect(isSidebarConversation(conversation('z', undefined, 1))).toBe(true);
  });
});

describe('app page with the dock', () => {
  const page = () =>
    render(
      swr(
        <MemoryRouter initialEntries={[{ pathname: '/apps', state: { appId: APP.id } }]}>
          <AppsPage />
        </MemoryRouter>
      )
    );
  beforeEach(() => {
    // The app view gets what the dock leaves: 1000px wide alone, 560px beside the 440px dock.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          x: 0,
          y: 120,
          width: document.querySelector('[data-testid="app-chat-dock"]') ? 560 : 1000,
          height: 700,
        }) as DOMRect
    );
  });
  const lastBounds = () =>
    hooks.request.mock.calls
      .filter(([action]) => action === 'appBounds')
      .map(([, payload]) => payload.width)
      .at(-1);

  it('shrinks the app view when the dock opens', async () => {
    page();
    fireEvent.click(await screen.findByTestId('app-dock-toggle'));
    await screen.findByTestId('app-chat-dock');
    await waitFor(() => expect(lastBounds()).toBe(560));
  });

  it('gives the space back when the dock closes', async () => {
    page();
    fireEvent.click(await screen.findByTestId('app-dock-toggle'));
    await waitFor(() => expect(lastBounds()).toBe(560));
    fireEvent.click(screen.getByTestId('app-dock-close'));
    await waitFor(() => expect(lastBounds()).toBe(1000));
  });

  it('opens the dock on a conversation sent here from elsewhere (a notification)', async () => {
    render(
      swr(
        <MemoryRouter initialEntries={[{ pathname: '/apps', state: { appId: APP.id, appConversation: 'old' } }]}>
          <AppsPage />
        </MemoryRouter>
      )
    );
    expect(await screen.findByTestId('fake-chat')).toHaveTextContent('old');
    expect(JSON.parse(localStorage.getItem('workbarn.appDock.app_lab') ?? '{}')).toEqual({
      open: true,
      conversation: 'old',
    });
  });

  it('also when the app page is already open in its tab', async () => {
    function Sender(): React.ReactElement {
      const navigate = useNavigate();
      return (
        <span
          data-testid='send-here'
          onClick={() => navigate('/apps', { state: { appId: APP.id, appConversation: 'newer' } })}
        />
      );
    }
    render(
      swr(
        <MemoryRouter initialEntries={['/apps']}>
          <AppsPage />
          <Sender />
        </MemoryRouter>
      )
    );
    await screen.findByTestId('app-open-' + APP.id);
    expect(screen.queryByTestId('app-chat-dock')).toBeNull();
    fireEvent.click(screen.getByTestId('send-here'));
    expect(await screen.findByTestId('fake-chat')).toHaveTextContent('newer');
  });

  it('remembers per app that the dock was open', async () => {
    page();
    fireEvent.click(await screen.findByTestId('app-dock-toggle'));
    await screen.findByTestId('app-chat-dock');
    expect(JSON.parse(localStorage.getItem('workbarn.appDock.app_lab') ?? '{}')).toMatchObject({ open: true });
  });
});

describe('app list refresh', () => {
  const NEW_APP = { ...APP, id: 'app_cad', name: 'CAD', url: 'http://127.0.0.1:8765/' };
  const list = (active: boolean) =>
    swr(
      <AppTabContext.Provider value={{ active, close: vi.fn() }}>
        <MemoryRouter initialEntries={['/apps']}>
          <AppsPage />
        </MemoryRouter>
      </AppTabContext.Provider>
    );
  const registerElsewhere = () =>
    hooks.request.mockImplementation(async (action: string) => {
      if (action === 'appsList') return [APP, NEW_APP];
      if (action === 'appHealth') return { online: true };
      return null;
    });

  it('re-reads the registry when its tab is shown again', async () => {
    const view = render(list(true));
    await screen.findByText('Lab');
    view.rerender(list(false));
    registerElsewhere();
    view.rerender(list(true));
    expect(await screen.findByText('CAD')).toBeInTheDocument();
  });

  it('re-reads the registry when the window regains focus', async () => {
    render(list(true));
    await screen.findByText('Lab');
    registerElsewhere();
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(await screen.findByText('CAD')).toBeInTheDocument();
  });

  it('does not read the registry while its tab is in the background', async () => {
    render(list(false));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(hooks.request).not.toHaveBeenCalledWith('appsList');
  });
});

describe('one tab per app', () => {
  function Where(): React.ReactElement {
    return <span data-testid='where'>{useLocation().pathname}</span>;
  }
  const at = (path: string) =>
    render(
      swr(
        <MemoryRouter initialEntries={[path]}>
          <AppsPage />
          <Where />
        </MemoryRouter>
      )
    );

  it("opens an app in its own tab, so the list's tab stays the list", async () => {
    at('/apps');
    fireEvent.click(await screen.findByTestId('app-open-' + APP.id));
    expect(screen.getByTestId('where')).toHaveTextContent('/apps/app_lab');
    expect(await screen.findByTestId('app-native-surface')).toBeInTheDocument();
  });

  it('shows the app its tab names, and 「所有应用」 goes to the list', async () => {
    at('/apps/app_lab');
    expect(await screen.findByTestId('app-native-surface')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('apps-back'));
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/apps$/);
    expect(await screen.findByTestId('app-open-' + APP.id)).toBeInTheDocument();
  });

  it('says so when the app of a tab was removed from the library', async () => {
    at('/apps/app_gone');
    expect(await screen.findByTestId('app-missing')).toBeInTheDocument();
    expect(screen.queryByTestId('app-native-surface')).toBeNull();
  });
});

describe('app chat dock: teammates and group chat, as in the chat window', () => {
  const TEAM = { id: 'team-1', name: 'chat newer', assistants: [{ slot_id: 's1', conversation_id: 'm1' }] };

  it('offers 「添加成员」 and gives the members the app context the first agent got', async () => {
    render(<Dock initial='newer' />);
    const button = await screen.findByTestId('fake-add-members');
    expect(button.dataset.conversation).toBe('newer');
    await waitFor(() => expect(button.textContent).toBe('Never place orders.'));
  });

  it('shows the group chat in place once the conversation has teammates, with 历史 and 新对话', async () => {
    hooks.getTeam.mockResolvedValue(TEAM);
    hooks.team.mockImplementation((row?: { id: string }) => (row?.id === 'newer' ? TEAM : undefined));
    render(<Dock initial='newer' />);
    const team = await screen.findByTestId('fake-team');
    expect(team.dataset.frame).toBe('app-dock-chat-team');
    expect(screen.queryByTestId('fake-chat')).toBeNull();
    expect(screen.getByTestId('app-dock-history')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('app-dock-chat-new'));
    expect(await screen.findByTestId('inbox-ai-request')).toBeInTheDocument();
  });
});

describe('app chat dock: a conversation handed over to the app', () => {
  const handover = {
    key: 'resume-chat',
    request: 'Earlier chat: Q and A. Carry on here.',
    engine: 'claude',
    effort: 'high',
  };
  const withHandovers = (rows: unknown[]) =>
    hooks.request.mockImplementation(async (action: string) => {
      if (action === 'appChatContext') return context;
      if (action === 'appChatHandovers') return rows;
      return null;
    });

  it('starts it as a dock conversation with the named agent, opens it and reports it done', async () => {
    withHandovers([handover]);
    hooks.create.mockResolvedValue({ id: 'handed' });
    render(<Dock />);
    expect(await screen.findByTestId('fake-chat')).toHaveTextContent('handed');
    expect(hooks.create).toHaveBeenCalledTimes(1);
    expect(hooks.create.mock.calls[0][0]).toMatchObject({
      assistant: { id: 'a-claude', conversation_overrides: { thought_level: 'high', permission: 'bypassPermissions' } },
      extra: { workspace: APP.workspace, workbarn_app: APP.id },
    });
    // Its first message: the handed-over words visible, the app context hidden, like one typed here.
    const { input } = JSON.parse(sessionStorage.getItem('acp_initial_message_handed')!) as { input: string };
    expect(stripWorkbarnContext(input)).toBe(handover.request);
    expect(input).toContain('Never place orders.');
    await waitFor(() =>
      expect(hooks.request).toHaveBeenCalledWith('appChatHandoverDone', { id: APP.id, key: 'resume-chat' })
    );
  });

  it('keeps the handover when its conversation cannot be created', async () => {
    withHandovers([handover]);
    hooks.create.mockRejectedValue(new Error('backend down'));
    render(<Dock />);
    await waitFor(() => expect(hooks.message.error).toHaveBeenCalledWith('update.embeddedChat.startFailed'));
    expect(hooks.request).not.toHaveBeenCalledWith('appChatHandoverDone', expect.anything());
    expect(screen.getByTestId('inbox-ai-request')).toBeInTheDocument();
  });

  it('starts nothing when there is none', async () => {
    withHandovers([]);
    render(<Dock />);
    await waitFor(() => expect(hooks.request).toHaveBeenCalledWith('appChatHandovers', { id: APP.id }));
    expect(hooks.create).not.toHaveBeenCalled();
    expect(screen.getByTestId('inbox-ai-request')).toBeInTheDocument();
  });
});

describe('app view under a window dialog', () => {
  const shown = () => hooks.request.mock.calls.filter(([action]) => action === 'appShow').length;
  const parked = () =>
    hooks.request.mock.calls.filter(([action, payload]) => action === 'appHide' && payload.keepAlive === true).length;

  it('is parked while a dialog of Workbarn shows and comes back when it closes', async () => {
    render(swr(<AppSurface app={APP} />));
    await waitFor(() => expect(shown()).toBe(1));
    expect(parked()).toBe(0);

    // A dialog (e.g. 「添加成员」) opens over the window: the native view would cover it.
    const dialog = document.createElement('div');
    dialog.className = 'arco-modal-wrapper';
    document.body.append(dialog);
    await waitFor(() => expect(parked()).toBe(1));

    dialog.style.display = 'none';
    await waitFor(() => expect(shown()).toBe(2));
    dialog.remove();
  });
});

describe('app chat dock: Auto and group chat from the start', () => {
  it('starts a group chat: the conversation in the app folder, the team with the app rules, no solo first message', async () => {
    hooks.startTeam.mockResolvedValue({ id: 'team-1' });
    render(<Dock />);
    fireEvent.click(await screen.findByTestId('fake-pick-members'));
    await startWith('Review my resume together');
    await waitFor(() => expect(hooks.startTeam).toHaveBeenCalled());
    expect(hooks.create.mock.calls[0][0]).toMatchObject({
      assistant: { id: 'a-claude' },
      extra: { workspace: APP.workspace, workbarn_app: APP.id },
    });
    expect(hooks.startTeam.mock.calls[0][0]).toMatchObject({
      conversation: { id: 'new-conv' },
      userId: 'u1',
      workspace: APP.workspace,
      message: 'Review my resume together',
      context: 'Never place orders.',
    });
    expect(hooks.startTeam.mock.calls[0][0].members.map((row: { leader: boolean }) => row.leader)).toEqual([
      true,
      false,
    ]);
    expect(sessionStorage.getItem('acp_initial_message_new-conv')).toBeNull();
  });

  it('starts an Auto conversation with the agent Auto picked and moves the decision to it', async () => {
    hooks.request.mockImplementation(async (action: string) => {
      if (action === 'appChatContext') return context;
      if (action === 'autoRoute')
        return { backend: 'claude', model: 'sonnet', effort: 'low', reason: 'short', ruleHit: null };
      return null;
    });
    render(<Dock />);
    fireEvent.click((await screen.findByTestId('inbox-ai-agent')).querySelector('.arco-select-view') as Element);
    fireEvent.click(await screen.findByText('conversation.auto.option'));
    await startWith('Polish my resume');
    await waitFor(() => expect(hooks.create).toHaveBeenCalled());
    expect(hooks.create.mock.calls[0][0]).toMatchObject({
      assistant: { id: 'a-claude', conversation_overrides: { model: 'sonnet', thought_level: 'low' } },
      extra: { workbarn_auto: true, workbarn_auto_reason: 'short' },
    });
    const route = hooks.request.mock.calls.find(([action]) => action === 'autoRoute')?.[1] as { rootId: string };
    await waitFor(() =>
      expect(hooks.request).toHaveBeenCalledWith('autoAdopt', { from: route.rootId, to: 'new-conv' })
    );
  });
});
