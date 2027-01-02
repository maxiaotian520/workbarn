import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TChatConversation } from '@/common/config/storage';
import { stripWorkbarnContext } from '@/common/platformTypes';
import type { AssistantChoice } from '@renderer/pages/inbox/AssistantStart';
import type { EmbeddedChatProps } from '@renderer/pages/settings/Workbarn/SelfImprovementPage/EmbeddedChat';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  detail: vi.fn(),
  startTeam: vi.fn(),
  navigate: vi.fn(),
  chat: { current: undefined as unknown },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }) }));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: { create: { invoke: mocks.create } },
    assistants: { get: { invoke: mocks.detail } },
  },
}));
vi.mock('@/common/adapter/ipcBridge', () => ({ systemSettings: { setKeepAwake: { invoke: vi.fn() } } }));
vi.mock('@/common/config/configService', () => ({ configService: { get: () => false, setLocal: vi.fn() } }));
vi.mock('@renderer/hooks/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@renderer/hooks/context/LayoutContext', () => ({ useLayoutContext: () => ({ isMobile: false }) }));
vi.mock('@renderer/pages/cron/useCronJobs', () => ({ useAllCronJobs: () => ({ jobs: [], loading: false }) }));
vi.mock('@renderer/pages/conversation/hooks/useConversationAssistants', () => ({
  useConversationAssistants: () => ({ presetAssistants: [] }),
}));
vi.mock('@renderer/utils/model/agentLogo', () => ({ useAgentLogos: () => ({}) }));
vi.mock('@renderer/pages/cron/ScheduledTasksPage/CreateTaskDialog', () => ({ default: () => null }));
vi.mock('@/renderer/components/base', () => ({ WorkbarnSearchInput: () => null }));
vi.mock('@/renderer/components/base/TalkToButlerButton', () => ({
  default: ({ onChat }: { onChat: () => void }) => <span data-testid='create-via-chat' onClick={onChat} />,
}));
vi.mock('@/renderer/components/workspace/useSidebarProjects', () => ({
  useSidebarProjects: () => [
    { workspace: 'D:/Garden', displayName: 'Garden', conversations: [] },
    { workspace: 'D:/Diary', displayName: 'Diary', conversations: [], private: true },
  ],
}));
vi.mock('@/renderer/hooks/mcp/catalog', () => ({
  ensureBackendMcpCatalog: async () => ({
    allServers: [
      { id: 'm1', name: 'notes', transport: {} },
      { id: 'm2', name: 'unused', transport: {} },
    ],
  }),
  toSessionMcpServer: (server: { id: string }) => ({ id: server.id }),
}));
vi.mock('@renderer/pages/team/groupChat/conversationTeam', () => ({ startConversationTeam: mocks.startTeam }));
// The chat itself has its own tests (`appChatDock.dom.test.tsx`); here: what this page gives it.
vi.mock('@renderer/pages/settings/Workbarn/SelfImprovementPage/EmbeddedChat', () => ({
  default: (props: EmbeddedChatProps) => {
    mocks.chat.current = props;
    return <textarea data-testid='fake-chat' data-conversation={props.conversationId ?? ''} />;
  },
}));

import ScheduledTasksPage from '@renderer/pages/cron/ScheduledTasksPage';
import { cronConversations } from '@renderer/pages/cron/ScheduledTasksPage/CronChat/cronChat';
import {
  conversationHomeOf,
  isSidebarConversation,
} from '@renderer/pages/conversation/GroupedHistory/hooks/useConversationListSync';

const chat = (): EmbeddedChatProps => mocks.chat.current as EmbeddedChatProps;
const choice = {
  assistant: { id: 'a-claude', name: 'Claude Code', agent: { acp_backend: 'claude' } },
  request: 'Every weekday at 9 water the plants',
  model: 'opus',
  thoughtLevel: 'high',
  mode: 'bypassPermissions',
  files: [],
} as unknown as AssistantChoice;
const page = (state?: unknown) =>
  render(
    <MemoryRouter initialEntries={[{ pathname: '/scheduled', state }]}>
      <ScheduledTasksPage />
    </MemoryRouter>
  );
const firstMessage = (id: string): string =>
  (JSON.parse(sessionStorage.getItem(`acp_initial_message_${id}`) ?? '{}') as { input: string }).input;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mocks.create.mockResolvedValue({ id: 'c1' });
  mocks.detail.mockResolvedValue({
    defaults: {
      model: { mode: 'auto' },
      permission: { mode: 'auto' },
      skills: { mode: 'fixed', value: ['s1'] },
      mcps: { mode: 'fixed', value: ['m1'] },
    },
    preferences: {},
    capabilities: {},
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the chat of the scheduled tasks page', () => {
  it('is shown under the list with Auto, members and teammates', () => {
    page();
    expect(screen.getByTestId('fake-chat')).toBeTruthy();
    expect(chat()).toMatchObject({ conversationId: null, withAuto: true, withMembers: true, teamChat: {} });
  });

  it('starts a conversation of this page with the picked agent and its default connections', async () => {
    page();
    expect(await chat().create(choice)).toBe('c1');
    const request = mocks.create.mock.calls[0][0];
    expect(request.assistant.conversation_overrides).toMatchObject({
      model: 'opus',
      thought_level: 'high',
      permission: 'bypassPermissions',
      skill_ids: ['s1'],
      mcp_ids: ['m1'],
    });
    expect(request.extra).toMatchObject({ workbarn_cron_chat: true, workbarn_engine: 'claude' });
  });

  it('shows only the words of the user, and tells the agent how to create independent tasks', async () => {
    page();
    await chat().create(choice);
    const input = firstMessage('c1');
    expect(stripWorkbarnContext(input).trim()).toBe(choice.request);
    expect(input).toContain('"execution_mode": "new_conversation"');
    expect(input).toContain('"assistant_id": "a-claude"');
    expect(input).toContain('"model_id": "opus"');
    expect(input).toContain('Garden: D:/Garden');
    // A private project is not named in another conversation.
    expect(input).not.toContain('Diary');
  });

  it('does not pin the model Auto chose for one message to the task, and passes its note on', async () => {
    page();
    await chat().create({ ...choice, auto: true, note: 'AUTO-NOTE' });
    expect(firstMessage('c1')).not.toContain('model_id');
    expect(firstMessage('c1')).toContain('AUTO-NOTE');
  });

  it('starts a group chat when members are picked', async () => {
    page();
    await chat().create({ ...choice, team: { members: [], leaderSelectionId: undefined } } as AssistantChoice);
    expect(mocks.startTeam).toHaveBeenCalledWith(
      expect.objectContaining({ message: choice.request, context: expect.stringContaining('config cron jobs') })
    );
    expect(sessionStorage.getItem('acp_initial_message_c1')).toBeNull();
  });

  it('remembers the conversation, and folds away', async () => {
    const first = page();
    chat().onOpen('c9');
    await waitFor(() => expect(screen.getByTestId('fake-chat').dataset.conversation).toBe('c9'));
    first.unmount();
    page();
    expect(screen.getByTestId('fake-chat').dataset.conversation).toBe('c9');
    fireEvent.click(screen.getByTestId('cron-chat-toggle'));
    expect(screen.queryByTestId('fake-chat')).toBeNull();
  });

  it('「create via chat」 opens it here for a new request, with the cursor in it', async () => {
    localStorage.setItem('workbarn.cronChat', JSON.stringify({ open: false, conversation: 'c9' }));
    page();
    fireEvent.click(screen.getByTestId('create-via-chat'));
    expect(screen.getByTestId('fake-chat').dataset.conversation).toBe('');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('fake-chat')));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('shows the conversation the route asks for', () => {
    page({ cronConversation: 'c5' });
    expect(screen.getByTestId('fake-chat').dataset.conversation).toBe('c5');
  });
});

describe('where these conversations live', () => {
  const row = (id: string, at: number, extra: Record<string, unknown>) =>
    ({ id, name: id, created_at: at, modified_at: at, extra }) as unknown as TChatConversation;
  const own = row('own', 1, { workbarn_cron_chat: true });
  it('on the scheduled tasks page, not in the sidebar', () => {
    expect(isSidebarConversation(own)).toBe(false);
    expect(conversationHomeOf(own)).toEqual({ path: '/scheduled', state: { cronConversation: 'own' } });
    // A conversation a task started stays an ordinary one.
    expect(isSidebarConversation(row('run', 1, { cron_job_id: 'j1' }))).toBe(true);
  });
  it('its history lists them newest first and nothing else', () => {
    const newer = row('newer', 5, { workbarn_cron_chat: true });
    expect(cronConversations([own, row('other', 9, {}), newer]).map((item) => item.id)).toEqual(['newer', 'own']);
  });
});
