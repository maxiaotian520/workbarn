import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { WORKBARN_CONTEXT_START, type ImprovementCategory, type MaintenanceStatus } from '@/common/platformTypes';

const hooks = vi.hoisted(() => ({
  create: vi.fn(),
  listAssistants: vi.fn(),
  conversations: vi.fn(),
  getConversation: vi.fn(),
  request: vi.fn(),
  message: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  archive: vi.fn(),
  remove: vi.fn(),
  confirm: vi.fn(),
  team: vi.fn(),
  getTeam: vi.fn(),
  removeTeam: vi.fn(),
  startTeam: vi.fn(),
  autoStart: vi.fn(),
  modes: { options: [] } as { currentMode?: string; options: Array<{ value: string; label: string }> },
}));

vi.mock('@arco-design/web-react', async (original) => ({
  ...(await original<typeof import('@arco-design/web-react')>()),
  Message: hooks.message,
  Modal: {
    ...(await original<typeof import('@arco-design/web-react')>()).Modal,
    confirm: hooks.confirm,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    assistants: { list: { invoke: hooks.listAssistants } },
    conversation: { create: { invoke: hooks.create }, remove: { invoke: hooks.remove } },
    database: { getUserConversations: { invoke: hooks.conversations } },
    sidebar: { archive: { invoke: hooks.archive } },
    team: { get: { invoke: hooks.getTeam }, remove: { invoke: hooks.removeTeam } },
  },
}));
// The group chat has its own tests; here: which conversation has teammates, and what the workbench hands over.
// The Auto progress card reads the main process's task list; the chat window's own tests cover it.
vi.mock('@renderer/pages/conversation/PlanBar/AutoTaskCard', () => ({ default: () => null }));
vi.mock('@renderer/pages/team/groupChat/conversationTeam', () => ({
  useConversationTeam: hooks.team,
  startConversationTeam: hooks.startTeam,
}));
vi.mock('@renderer/hooks/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
// Auto's decision for the first message (the main process is not here).
vi.mock('@/renderer/components/agentThread/autoAgent', async (original) => ({
  ...(await original<typeof import('@/renderer/components/agentThread/autoAgent')>()),
  autoStartChoice: hooks.autoStart,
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
          leaderSelectionId: 's2',
        })
      }
    />
  ),
}));
vi.mock('@/renderer/components/workspace/projectMembers/ConversationTeamButton', () => ({
  default: ({
    conversation,
    context,
    labeled,
    onJoined,
  }: {
    conversation: { id: string };
    context?: string;
    labeled?: boolean;
    onJoined?: (teamId: string) => void;
  }) => (
    <span
      data-testid='fake-add-members'
      data-conversation={conversation.id}
      data-labeled={String(Boolean(labeled))}
      onClick={() => onJoined?.('team-1')}
    >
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
    embedded?: { testId?: string; headerExtra?: React.ReactNode; actions?: React.ReactNode };
  }) => (
    <div data-testid='fake-team' data-team={team.id} data-frame={embedded?.testId}>
      {embedded?.headerExtra}
      {embedded?.actions}
    </div>
  ),
}));
vi.mock('@renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: hooks.getConversation,
}));
vi.mock('@renderer/pages/conversation/platforms/acp/AcpChat', () => ({
  default: ({ conversation_id }: { conversation_id: string }) => <div data-testid='fake-chat'>{conversation_id}</div>,
}));
vi.mock('@renderer/pages/conversation/hooks/useActiveLease', () => ({ useActiveLease: vi.fn() }));
// The built-in browsers have their own tests; here they only show whether they are open and which tab group they show.
vi.mock('@renderer/pages/conversation/Preview/browser/AgentBrowserPanel', () => ({
  default: ({ open }: { open: boolean }) => <div data-testid='fake-legacy-browser' data-open={String(open)} />,
  useAgentBrowserActivity: () => undefined,
}));
vi.mock('@renderer/pages/conversation/Preview/browser/native/BrowserPanel', () => ({
  default: ({ groupId, onClose }: { groupId: string; onClose?: () => void }) => (
    <div data-testid='fake-native-browser' data-group={groupId}>
      <button type='button' data-testid='fake-native-browser-close' onClick={onClose} />
    </div>
  ),
}));
vi.mock('@/renderer/components/agent/AcpModelSelector', () => ({ default: () => null }));
vi.mock('@/renderer/components/chat/SpeechInputButton', () => ({ default: () => null }));
// The permission picker of the chat window, reduced to what the start composer relies on.
vi.mock('@/renderer/components/agent/AgentModeSelector', () => ({
  default: ({
    initialMode,
    onModeSelect,
    dynamicModes,
  }: {
    initialMode?: string;
    onModeSelect: (mode: string) => void;
    dynamicModes: Array<{ value: string; label: string }>;
  }) => (
    <div data-testid='fake-permission' data-mode={initialMode}>
      {dynamicModes.map((row) => (
        <button key={row.value} type='button' onClick={() => onModeSelect(row.value)}>
          {row.label}
        </button>
      ))}
    </div>
  ),
}));
// A pasted screenshot, as the paste service reports it after copying it into the upload folder.
vi.mock('@/renderer/hooks/file/usePasteService', () => ({
  usePasteService: ({ onFilesAdded }: { onFilesAdded: (files: Array<{ path: string; name: string }>) => void }) => ({
    onPaste: () => onFilesAdded([{ path: 'D:/uploads/shot.png', name: 'shot.png' }]),
    onFocus: () => {},
  }),
}));
vi.mock('@/renderer/components/media/FilePreview', () => ({
  default: ({ path, onRemove }: { path: string; onRemove: () => void }) => (
    <span data-testid='fake-file'>
      {path}
      <button type='button' onClick={onRemove}>
        remove
      </button>
    </span>
  ),
}));
vi.mock('@renderer/pages/guid/components/GuidModelSelector', () => ({ default: () => null }));
vi.mock('@/renderer/hooks/agent/useManagedAgents', () => ({
  useManagedAgentRuntimeCatalog: () => [{ id: 'agent-claude', yolo_id: 'bypassPermissions' }],
}));
vi.mock('@/renderer/utils/model/agentRuntimeCatalog', () => ({
  buildAgentRuntimeModeState: () => hooks.modes,
  buildAgentRuntimeModelInfo: () => ({ current_model_id: 'opus', current_model_label: 'Opus', available_models: [] }),
  buildAgentRuntimeThoughtLevelOption: () => null,
}));

import Workbench from '@renderer/pages/settings/Workbarn/SelfImprovementPage/Workbench';
import {
  loadBrowserEngine,
  resetBrowserEngine,
  resetBrowserReveal,
} from '@renderer/pages/conversation/Preview/browser/native/browserApi';
import {
  homedTeamIdsOf,
  isSidebarConversation,
} from '@renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';

const CATEGORIES: ImprovementCategory[] = [
  { id: 'workbarn', name: 'Workbarn 自身改进', builtin: true, createdAt: '' },
  { id: 'apps', name: '应用', builtin: true, createdAt: '' },
  { id: 'other', name: '其他', builtin: true, createdAt: '' },
];
const INFO = {
  root: 'D:\\Workbarn\\WorkbarnPlatform',
  directory: 'D:\\Workbarn\\WorkbarnPlatform\\data\\improvement',
  source: 'D:\\Workbarn\\WorkbarnPlatform\\.updates\\workspaces\\active',
  notes: 'D:\\Workbarn\\WorkbarnPlatform\\data\\knowledge\\projects\\platform\\notes.md',
};
const MAINTENANCE: MaintenanceStatus = {
  running: false,
  nextRun: '2026-11-09T18:00:00.000Z',
  last: {
    id: '2026-11-02',
    trigger: 'schedule',
    status: 'done',
    startedAt: '2026-11-02T18:00:00.000Z',
    steps: [],
    modelsAdded: [{ agent: 'Claude Code', id: 'opus-6', label: 'opus-6' }],
    findings: [
      { id: 'bug-1', kind: 'bug', severity: 'high', title: 'Inbox crash', detail: 'Null sender', files: ['a.ts'] },
    ],
  },
};
const claude = {
  id: 'a-claude',
  name: 'Claude Code',
  source: 'generated',
  enabled: true,
  agent_id: 'agent-claude',
  agent: { acp_backend: 'claude' },
};
const conversation = (id: string, category: string | undefined, at: number) => ({
  id,
  name: 'chat ' + id,
  created_at: at,
  modified_at: at,
  assistant: { name: 'Claude Code', backend: 'claude' },
  extra: category ? { workbarn_improvement: category, workspace: INFO.root } : { workspace: 'D:\\x' },
});

let categories: ImprovementCategory[];
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  categories = [...CATEGORIES];
  hooks.listAssistants.mockResolvedValue([claude]);
  hooks.team.mockReturnValue(undefined);
  hooks.create.mockResolvedValue({ id: 'new-conv' });
  hooks.getConversation.mockImplementation(async (id: string) =>
    id === 'new-conv' ? conversation('new-conv', 'workbarn', 10) : null
  );
  hooks.conversations.mockResolvedValue({
    items: [
      conversation('old', 'workbarn', 1),
      conversation('new', 'workbarn', 5),
      conversation('lost', 'gone', 3),
      conversation('normal', undefined, 9),
    ],
  });
  hooks.request.mockImplementation(async (action: string, payload?: Record<string, unknown>) => {
    if (action === 'improvementInfo') return INFO;
    if (action === 'improvementCategories') return categories;
    if (action === 'improvementCategoryAdd') {
      const category = { id: 'c-1', name: String(payload?.name), createdAt: '' };
      categories = [...categories, category];
      return { category, categories };
    }
    if (action === 'maintenanceStatus') return MAINTENANCE;
    if (action === 'improvementCheckpoint') return { conversationId: payload?.conversationId };
    return null;
  });
  Object.defineProperty(window, 'workbarnAPI', { value: { request: hooks.request }, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const renderWorkbench = (props: React.ComponentProps<typeof Workbench> = {}) =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <Workbench {...props} />
    </SWRConfig>
  );

const startWith = async (text: string): Promise<void> => {
  const input = await screen.findByTestId('inbox-ai-request');
  fireEvent.change(input.querySelector('textarea') ?? input, { target: { value: text } });
  await waitFor(() => expect(screen.getByTestId('inbox-ai-begin')).not.toBeDisabled());
  fireEvent.click(screen.getByTestId('inbox-ai-begin'));
};

describe('improvement workbench directory', () => {
  it('lists the categories with their conversations, newest first', async () => {
    renderWorkbench();
    await waitFor(() => expect(screen.getAllByTestId('workbench-conversation')).toHaveLength(3));
    const [workbarn] = screen.getAllByTestId('workbench-category');
    expect(workbarn.textContent).toContain('update.workbench.categoryWorkbarn');
    expect(screen.getAllByTestId('workbench-conversation').map((row) => row.textContent?.slice(0, 8))).toEqual([
      'chat new',
      'chat old',
      'chat los',
    ]);
  });

  it('never lists ordinary conversations', async () => {
    renderWorkbench();
    await waitFor(() => expect(screen.getAllByTestId('workbench-conversation')).toHaveLength(3));
    expect(screen.queryByText('chat normal')).toBeNull();
  });
});

describe('improvement workbench: archive and delete from the list', () => {
  /** Opens the "more" menu of the row whose name starts with `name`. */
  const openRowMenu = async (name: string): Promise<void> => {
    await waitFor(() => expect(screen.getAllByTestId('workbench-conversation')).toHaveLength(3));
    const row = screen.getAllByTestId('workbench-conversation').find((item) => item.textContent?.startsWith(name));
    fireEvent.click(within(row!.parentElement as HTMLElement).getByTestId('workbench-conversation-menu'));
  };
  const withoutNew = () => ({
    items: [conversation('old', 'workbarn', 1), conversation('lost', 'gone', 3)],
  });

  it('archives a conversation from its row menu, and the list drops it', async () => {
    hooks.archive.mockResolvedValue(undefined);
    renderWorkbench();
    await openRowMenu('chat new');
    hooks.conversations.mockResolvedValue(withoutNew());
    fireEvent.click(await screen.findByTestId('workbench-conversation-archive'));

    await waitFor(() => expect(hooks.archive).toHaveBeenCalledWith({ item_type: 'conversation', item_id: 'new' }));
    await waitFor(() => expect(screen.getAllByTestId('workbench-conversation')).toHaveLength(2));
    expect(hooks.message.success).toHaveBeenCalledWith('conversation.history.archiveSuccess');
    expect(hooks.remove).not.toHaveBeenCalled();
  });

  it('deletes only after confirmation, and an open conversation gives way to a new one', async () => {
    hooks.remove.mockResolvedValue(true);
    localStorage.setItem('workbarn.workbench.open', 'new');
    hooks.getConversation.mockImplementation(async (id: string) =>
      id === 'new' ? conversation('new', 'workbarn', 5) : null
    );
    renderWorkbench();
    expect(await screen.findByTestId('fake-chat')).toHaveTextContent('new');
    await openRowMenu('chat new');
    fireEvent.click(await screen.findByTestId('workbench-conversation-delete'));

    const config = hooks.confirm.mock.calls.at(-1)?.[0] as { content: string; onOk: () => Promise<void> };
    expect(config.content).toBe('conversation.history.deleteConfirmNamed');
    expect(hooks.remove).not.toHaveBeenCalled();

    hooks.conversations.mockResolvedValue(withoutNew());
    await config.onOk();

    expect(hooks.remove).toHaveBeenCalledWith({ id: 'new' });
    await waitFor(() => expect(screen.getAllByTestId('workbench-conversation')).toHaveLength(2));
    expect(screen.queryByTestId('fake-chat')).toBeNull();
    expect(screen.getByTestId('inbox-ai-request')).toBeInTheDocument();
    expect(hooks.message.success).toHaveBeenCalledWith('conversation.history.deleteSuccess');
  });

  it('reports a failed delete and keeps the conversation', async () => {
    hooks.remove.mockResolvedValue(false);
    renderWorkbench();
    await openRowMenu('chat old');
    fireEvent.click(await screen.findByTestId('workbench-conversation-delete'));
    const [config] = hooks.confirm.mock.calls[0] as [{ onOk: () => Promise<void> }];
    await config.onOk();

    expect(hooks.message.error).toHaveBeenCalledWith('conversation.history.deleteFailed');
    expect(screen.getAllByTestId('workbench-conversation')).toHaveLength(3);
  });
});

describe('improvement workbench start composer', () => {
  it('creates a full-permission conversation in the platform root with the chosen category', async () => {
    localStorage.setItem('workbarn.workbench.category', 'apps');
    renderWorkbench();
    await startWith('Add a weather app');
    await waitFor(() => expect(hooks.create).toHaveBeenCalled());
    expect(hooks.create.mock.calls[0][0]).toMatchObject({
      assistant: { id: 'a-claude', conversation_overrides: { permission: 'bypassPermissions' } },
      extra: { workspace: INFO.root, workbarn_improvement: 'apps', workbarn_engine: 'claude' },
    });
  });

  it('takes a checkpoint for the new conversation before opening it', async () => {
    renderWorkbench();
    await startWith('Fix the inbox');
    await waitFor(() =>
      expect(hooks.request).toHaveBeenCalledWith('improvementCheckpoint', {
        conversationId: 'new-conv',
        categoryId: 'workbarn',
      })
    );
    expect(await screen.findByTestId('fake-chat')).toHaveTextContent('new-conv');
  });

  it('sends only the typed text visibly and the working rules as hidden context', async () => {
    renderWorkbench();
    await startWith('Fix the inbox');
    await waitFor(() => expect(sessionStorage.getItem('acp_initial_message_new-conv')).not.toBeNull());
    const { input } = JSON.parse(sessionStorage.getItem('acp_initial_message_new-conv')!) as { input: string };
    expect(input.startsWith('Fix the inbox\n\n' + WORKBARN_CONTEXT_START)).toBe(true);
    expect(input).toContain('Build-Platform.ps1');
    expect(input).toContain(INFO.notes);
  });

  it('still opens the conversation with a warning when the checkpoint fails', async () => {
    hooks.request.mockImplementation(async (action: string) => {
      if (action === 'improvementCheckpoint') throw new Error('not a repository');
      if (action === 'improvementInfo') return INFO;
      if (action === 'improvementCategories') return categories;
      return null;
    });
    renderWorkbench();
    await startWith('Fix the inbox');
    expect(await screen.findByTestId('fake-chat')).toHaveTextContent('new-conv');
    expect(hooks.message.warning).toHaveBeenCalledWith('update.workbench.checkpointFailed');
  });

  it('adds a category inline and uses it for the new conversation', async () => {
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('workbench-start-add-category'));
    fireEvent.change(await screen.findByTestId('workbench-category-name'), { target: { value: '  Mail  ' } });
    fireEvent.click(screen.getByText('update.workbench.addCategoryConfirm'));
    await waitFor(() => expect(hooks.request).toHaveBeenCalledWith('improvementCategoryAdd', { name: 'Mail' }));
    await startWith('Better mail rules');
    await waitFor(() => expect(hooks.create).toHaveBeenCalled());
    expect(hooks.create.mock.calls[0][0].extra.workbarn_improvement).toBe('c-1');
  });

  it('refuses a duplicate category name without asking the main process', async () => {
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('workbench-add-category'));
    fireEvent.change(await screen.findByTestId('workbench-category-name'), { target: { value: '应用' } });
    fireEvent.click(screen.getByText('update.workbench.addCategoryConfirm'));
    expect(await screen.findByTestId('workbench-category-error')).toHaveTextContent(
      'update.workbench.categoryDuplicate'
    );
    expect(hooks.request).not.toHaveBeenCalledWith('improvementCategoryAdd', expect.anything());
  });

  it('prefills a request handed over by another page', async () => {
    renderWorkbench({ request: 'Create an app', requestCategory: 'apps' });
    const input = await screen.findByTestId('inbox-ai-request');
    expect((input.querySelector('textarea') ?? (input as HTMLTextAreaElement)).value).toBe('Create an app');
  });
});

describe('improvement start composer: Auto and group chat, as on the new-chat page', () => {
  const codex = { ...claude, id: 'a-codex', name: 'Codex', agent_id: 'agent-codex', agent: { acp_backend: 'codex' } };
  beforeEach(() => {
    hooks.listAssistants.mockResolvedValue([claude, codex]);
  });

  it('Auto: creates the conversation with the agent Auto chose, marked as Auto, with the rules and its note', async () => {
    hooks.autoStart.mockResolvedValue({
      assistant: codex,
      model: 'gpt',
      thoughtLevel: 'high',
      extra: { workbarn_auto: true, workbarn_auto_reason: 'code' },
      note: 'Dispatcher note',
      decisionId: 'auto-start-1',
    });
    renderWorkbench();
    fireEvent.click((await screen.findByTestId('inbox-ai-agent')).querySelector('.arco-select-view') as Element);
    fireEvent.click(await screen.findByText('conversation.auto.option'));
    await startWith('Fix the inbox');
    await waitFor(() => expect(sessionStorage.getItem('acp_initial_message_new-conv')).not.toBeNull());
    expect(hooks.create.mock.calls[0][0]).toMatchObject({
      assistant: { id: 'a-codex', conversation_overrides: { model: 'gpt', thought_level: 'high' } },
      extra: { workbarn_improvement: 'workbarn', workbarn_engine: 'codex', workbarn_auto: true },
    });
    const { input } = JSON.parse(sessionStorage.getItem('acp_initial_message_new-conv')!) as { input: string };
    expect(input).toContain('Build-Platform.ps1');
    expect(input).toContain('Dispatcher note');
    expect(hooks.request).toHaveBeenCalledWith('autoAdopt', { from: 'auto-start-1', to: 'new-conv' });
  });

  it('members: starts a group chat in the platform root after the checkpoint, the rules hidden', async () => {
    hooks.startTeam.mockResolvedValue({ id: 'team-1' });
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('fake-pick-members'));
    await startWith('Redesign the inbox');
    await waitFor(() => expect(hooks.startTeam).toHaveBeenCalled());
    expect(hooks.startTeam.mock.calls[0][0]).toMatchObject({
      conversation: { id: 'new-conv' },
      userId: 'u1',
      workspace: INFO.root,
      members: [
        { assistantId: 'a-claude', leader: false },
        { assistantId: 'a-codex', leader: true },
      ],
      message: 'Redesign the inbox',
      context: expect.stringContaining('Build-Platform.ps1'),
    });
    expect(hooks.create.mock.calls[0][0].extra.workbarn_improvement).toBe('workbarn');
    const checkpoint = hooks.request.mock.calls.findIndex(([action]) => action === 'improvementCheckpoint');
    expect(hooks.request.mock.invocationCallOrder[checkpoint]).toBeLessThan(
      hooks.startTeam.mock.invocationCallOrder[0]
    );
    // The Leader has the first message: the conversation must not send it a second time.
    expect(sessionStorage.getItem('acp_initial_message_new-conv')).toBeNull();
  });
});

describe('weekly maintenance in the workbench', () => {
  it('prefills a fix conversation from a finding instead of sending it', async () => {
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('workbench-maintenance'));
    const finding = await screen.findByTestId('workbench-finding');
    fireEvent.click(within(finding).getByTestId('workbench-finding-fix'));
    const input = await screen.findByTestId('inbox-ai-request');
    expect((input.querySelector('textarea') ?? (input as HTMLTextAreaElement)).value).toContain('Inbox crash');
    expect(hooks.create).not.toHaveBeenCalled();
  });

  it('links the fix conversation to its finding once it is sent', async () => {
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('workbench-maintenance'));
    fireEvent.click(within(await screen.findByTestId('workbench-finding')).getByTestId('workbench-finding-fix'));
    await waitFor(() => expect(screen.getByTestId('inbox-ai-begin')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('inbox-ai-begin'));
    await waitFor(() =>
      expect(hooks.request).toHaveBeenCalledWith('maintenanceLink', { findingId: 'bug-1', conversationId: 'new-conv' })
    );
  });

  it('re-checks the open findings with the refresh button', async () => {
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('workbench-maintenance'));
    fireEvent.click(await screen.findByTestId('workbench-maintenance-recheck'));
    await waitFor(() => expect(hooks.request).toHaveBeenCalledWith('maintenanceRecheck', undefined));
  });

  it('shows why a finding is still open and lists the resolved ones apart', async () => {
    const report = MAINTENANCE.last!;
    hooks.request.mockImplementation(async (action: string) => {
      if (action === 'maintenanceStatus')
        return {
          ...MAINTENANCE,
          last: {
            ...report,
            findings: [{ ...report.findings[0], check: { at: '2026-11-03T18:00:00.000Z', reason: 'Still null' } }],
            resolved: [
              {
                id: 'rules-1',
                kind: 'rules',
                severity: 'medium',
                title: 'Rules out of sync',
                detail: '',
                resolvedAt: '2026-11-03T18:00:00.000Z',
                reason: 'Both files agree now',
                via: 'fix',
              },
            ],
          },
        };
      if (action === 'improvementInfo') return INFO;
      if (action === 'improvementCategories') return categories;
      return null;
    });
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('workbench-maintenance'));
    expect(await screen.findByTestId('workbench-finding-check')).toHaveTextContent('update.workbench.stillOpen');
    expect(screen.getAllByTestId('workbench-finding')).toHaveLength(1);
    expect(screen.getByTestId('workbench-resolved')).toHaveTextContent('update.workbench.resolved');
  });

  it('shows the models added by the last run', async () => {
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('workbench-maintenance'));
    expect(await screen.findByTestId('workbench-new-models')).toHaveTextContent('Claude Code: opus-6');
  });
});

describe('sidebar history filter', () => {
  it('hides improvement-workbench conversations', () => {
    expect(isSidebarConversation({ extra: { workbarn_improvement: 'apps' } })).toBe(false);
  });
  it('keeps ordinary conversations', () => {
    expect(isSidebarConversation({ extra: { workspace: 'D:\\x' } })).toBe(true);
  });
  it('hides Auto workers and former team members', () => {
    expect(isSidebarConversation({ extra: { workspace: 'D:\\x', workbarn_auto_worker: 'root-1' } })).toBe(false);
    expect(isSidebarConversation({ extra: { workspace: 'D:\\x', workbarn_former_team_id: 'team-1' } })).toBe(false);
  });
});

describe('improvement start composer: attachments and permission like the chat window', () => {
  afterEach(() => {
    hooks.modes = { options: [] };
  });

  it('shows full auto first, and starts with the permission the user picks instead', async () => {
    hooks.modes = {
      currentMode: 'default',
      options: [
        { value: 'default', label: 'Ask' },
        { value: 'bypassPermissions', label: 'Full auto' },
      ],
    };
    renderWorkbench();
    const picker = await screen.findByTestId('fake-permission');
    expect(picker).toHaveAttribute('data-mode', 'bypassPermissions');

    fireEvent.click(within(picker).getByText('Ask'));
    await startWith('Check the inbox');

    await waitFor(() => expect(hooks.create).toHaveBeenCalled());
    expect(hooks.create.mock.calls[0][0]).toMatchObject({
      assistant: { conversation_overrides: { permission: 'default' } },
    });
  });

  it('takes a pasted screenshot into the first message', async () => {
    renderWorkbench();
    const input = await screen.findByTestId('inbox-ai-request');
    fireEvent.paste(input.querySelector('textarea') ?? input);
    expect(await screen.findByTestId('fake-file')).toHaveTextContent('D:/uploads/shot.png');

    await startWith('What is wrong in this screenshot?');

    await waitFor(() => expect(sessionStorage.getItem('acp_initial_message_new-conv')).not.toBeNull());
    const first = JSON.parse(sessionStorage.getItem('acp_initial_message_new-conv')!) as {
      files?: Array<{ path?: string }>;
    };
    expect(first.files).toHaveLength(1);
    expect(JSON.stringify(first.files)).toContain('D:/uploads/shot.png');
  });
});

describe('improvement conversation: the built-in browser beside the chat', () => {
  let browserEvents: ((event: unknown) => void) | null = null;
  const useNativeBrowser = async (): Promise<void> => {
    Object.defineProperty(window, 'workbarnAPI', {
      value: {
        request: async (action: string, payload?: Record<string, unknown>) =>
          action === 'browser' ? { engine: 'native' } : hooks.request(action, payload),
        onBrowserEvent: (listener: (event: unknown) => void) => {
          browserEvents = listener;
          return () => {
            browserEvents = null;
          };
        },
      },
      configurable: true,
    });
    resetBrowserEngine();
    await loadBrowserEngine();
  };
  beforeEach(() => {
    localStorage.setItem('workbarn.workbench.open', 'new');
    hooks.getConversation.mockImplementation(async (id: string) =>
      id === 'new' ? conversation('new', 'workbarn', 5) : null
    );
  });
  afterEach(() => {
    resetBrowserEngine();
    resetBrowserReveal();
  });

  it('toggles Workbarn’s own browser on the conversation’s tab group from the chat header', async () => {
    await useNativeBrowser();
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('workbench-browser-toggle'));
    expect(screen.getByTestId('fake-native-browser').dataset.group).toBe('new');
    // Narrower than on Messages by default, so the conversation keeps most of this page; remembered on its own.
    expect(screen.getByTestId('workbench-browser-column').style.getPropertyValue('--workbench-browser-width')).toBe(
      '560px'
    );
    fireEvent.click(screen.getByTestId('fake-native-browser-close'));
    expect(screen.queryByTestId('fake-native-browser')).toBeNull();
    fireEvent.click(screen.getByTestId('workbench-browser-toggle'));
    expect(screen.getByTestId('fake-native-browser')).toBeInTheDocument();
  });

  it('opens by itself when this conversation’s agent uses the browser or waits for the user, not for others', async () => {
    await useNativeBrowser();
    renderWorkbench();
    await screen.findByTestId('workbench-browser-toggle');
    expect(screen.queryByTestId('fake-native-browser')).toBeNull();

    // Another conversation's agent working in its own tabs leaves this page alone.
    act(() =>
      browserEvents?.({ type: 'activity', entry: { id: 'a0', groupId: 'other', actor: 'agent', status: 'running' } })
    );
    expect(screen.queryByTestId('fake-native-browser')).toBeNull();

    act(() =>
      browserEvents?.({ type: 'activity', entry: { id: 'a1', groupId: 'new', actor: 'agent', status: 'running' } })
    );
    expect(screen.getByTestId('fake-native-browser').dataset.group).toBe('new');

    fireEvent.click(screen.getByTestId('fake-native-browser-close'));
    // Closed by the user: the agent's next operations do not bring it back.
    act(() =>
      browserEvents?.({ type: 'activity', entry: { id: 'a2', groupId: 'new', actor: 'agent', status: 'running' } })
    );
    expect(screen.queryByTestId('fake-native-browser')).toBeNull();
    act(() =>
      browserEvents?.({
        type: 'tabs',
        groupId: 'new',
        tabs: [{ id: 't1', attention: { id: 'q1', prompt: 'Sign in', kind: 'login' } }],
      })
    );
    expect(screen.getByTestId('fake-native-browser')).toBeInTheDocument();
  });

  it('falls back to the old webview browser when that engine is on', async () => {
    resetBrowserEngine();
    renderWorkbench();
    fireEvent.click(await screen.findByTestId('workbench-browser-toggle'));
    expect(screen.getByTestId('fake-legacy-browser').dataset.open).toBe('true');
  });
});

describe('improvement conversation: teammates and group chat, as in the chat window', () => {
  const TEAM = { id: 'team-1', name: 'chat new', assistants: [{ slot_id: 's1', conversation_id: 'm1' }] };
  const withTeam = (id: string) => ({
    ...conversation(id, 'workbarn', 5),
    extra: { workbarn_improvement: 'workbarn', workspace: INFO.root, workbarn_team_id: 'team-1' },
  });
  beforeEach(() => {
    localStorage.setItem('workbarn.workbench.open', 'new');
    hooks.getConversation.mockImplementation(async (id: string) =>
      id === 'new' ? conversation('new', 'workbarn', 5) : null
    );
  });

  it('offers 「添加成员」 in the chat header and hands the members the working rules', async () => {
    renderWorkbench();
    const button = await screen.findByTestId('fake-add-members');
    expect(button.dataset.conversation).toBe('new');
    expect(button.dataset.labeled).toBe('true');
    await waitFor(() => expect(button.textContent).toContain('Workbarn improvement conversation'));
    expect(button.textContent).toContain('Build-Platform.ps1');
    expect(button.textContent).toContain(INFO.source);
    expect(screen.queryByTestId('fake-team')).toBeNull();
  });

  it('shows the group chat in place once the conversation has teammates, with the workbench tools', async () => {
    hooks.getTeam.mockResolvedValue(TEAM);
    hooks.team.mockImplementation((row?: { id: string }) => (row?.id === 'new' ? TEAM : undefined));
    renderWorkbench();
    const team = await screen.findByTestId('fake-team');
    expect(team.dataset.team).toBe('team-1');
    expect(team.dataset.frame).toBe('workbench-chat-team');
    expect(hooks.getTeam).toHaveBeenCalledWith({ id: 'team-1' });
    // The single-agent chat gives way to the group chat; browser, revert and 「新对话」 stay; the category is not shown.
    expect(screen.queryByTestId('fake-chat')).toBeNull();
    expect(within(team).queryByTestId('workbench-chat-category')).toBeNull();
    expect(within(team).getByTestId('workbench-browser-toggle')).toBeInTheDocument();
    expect(within(team).getByTestId('workbench-revert')).toBeInTheDocument();
    fireEvent.click(within(team).getByTestId('workbench-chat-new'));
    expect(await screen.findByTestId('inbox-ai-request')).toBeInTheDocument();
  });

  it('reloads the conversation when members joined, so the group chat opens without leaving the page', async () => {
    renderWorkbench();
    const button = await screen.findByTestId('fake-add-members');
    hooks.getTeam.mockResolvedValue(TEAM);
    hooks.getConversation.mockImplementation(async (id: string) => (id === 'new' ? withTeam('new') : null));
    hooks.team.mockImplementation((row?: { extra?: { workbarn_team_id?: string } }) =>
      row?.extra?.workbarn_team_id === 'team-1' ? TEAM : undefined
    );
    fireEvent.click(button);
    expect(await screen.findByTestId('fake-team')).toBeInTheDocument();
  });

  it('falls back to the plain conversation when its team is gone', async () => {
    hooks.getTeam.mockResolvedValue(null);
    hooks.team.mockReturnValue(TEAM);
    renderWorkbench();
    expect(await screen.findByTestId('fake-chat')).toHaveTextContent('new');
    expect(screen.queryByTestId('fake-team')).toBeNull();
  });

  it('removes the team together with its deleted conversation', async () => {
    hooks.remove.mockResolvedValue(true);
    hooks.removeTeam.mockResolvedValue(undefined);
    hooks.conversations.mockResolvedValue({ items: [withTeam('new'), conversation('old', 'workbarn', 1)] });
    renderWorkbench();
    await waitFor(() => expect(screen.getAllByTestId('workbench-conversation')).toHaveLength(2));
    const row = screen
      .getAllByTestId('workbench-conversation')
      .find((item) => item.textContent?.startsWith('chat new'));
    fireEvent.click(within(row!.parentElement as HTMLElement).getByTestId('workbench-conversation-menu'));
    fireEvent.click(await screen.findByTestId('workbench-conversation-delete'));
    const config = hooks.confirm.mock.calls.at(-1)?.[0] as { onOk: () => Promise<void> };
    await config.onOk();
    expect(hooks.remove).toHaveBeenCalledWith({ id: 'new' });
    expect(hooks.removeTeam).toHaveBeenCalledWith({ id: 'team-1' });
  });

  it('leaves teams alone when the deleted conversation never had teammates', async () => {
    hooks.remove.mockResolvedValue(true);
    renderWorkbench();
    await waitFor(() => expect(screen.getAllByTestId('workbench-conversation')).toHaveLength(3));
    const row = screen
      .getAllByTestId('workbench-conversation')
      .find((item) => item.textContent?.startsWith('chat old'));
    fireEvent.click(within(row!.parentElement as HTMLElement).getByTestId('workbench-conversation-menu'));
    fireEvent.click(await screen.findByTestId('workbench-conversation-delete'));
    const config = hooks.confirm.mock.calls.at(-1)?.[0] as { onOk: () => Promise<void> };
    await config.onOk();
    expect(hooks.remove).toHaveBeenCalledWith({ id: 'old' });
    expect(hooks.removeTeam).not.toHaveBeenCalled();
  });
});

describe('sidebar: the team of a conversation shown on its own page', () => {
  it('is known as that conversation’s group chat, so the sidebar gives it no row', () => {
    const ids = homedTeamIdsOf([
      { id: 'a', extra: { workbarn_improvement: 'workbarn', workbarn_team_id: 'team-a' } },
      { id: 'b', extra: { workbarn_inbox: 'all', workbarn_team_id: 'team-b' } },
      { id: 'c', extra: { workbarn_improvement: 'workbarn' } },
      // An ordinary conversation with teammates keeps its own sidebar row, which opens the group chat.
      { id: 'd', extra: { workspace: 'D:\\x', workbarn_team_id: 'team-d' } },
    ]);
    expect([...ids].toSorted()).toEqual(['team-a', 'team-b']);
  });
});
