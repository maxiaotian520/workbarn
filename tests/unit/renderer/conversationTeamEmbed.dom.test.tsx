import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TChatConversation } from '@/common/config/storage';

const mocks = vi.hoisted(() => ({
  conversation: vi.fn(),
  team: vi.fn(),
  closePreviewIfScopeChanged: vi.fn(),
  linkedTeam: undefined as { id: string } | undefined,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock('react-router-dom', () => ({ useParams: () => ({ id: 'c1' }), useNavigate: () => vi.fn() }));
vi.mock('@/renderer/pages/conversation/components/ChatConversation', () => ({
  default: () => <div data-testid='chat' />,
}));
vi.mock('@/renderer/pages/team/TeamPage', () => ({
  default: ({ team }: { team: { id: string } }) => <div data-testid='group-chat'>{team.id}</div>,
}));
vi.mock('@/renderer/pages/team/groupChat/conversationTeam', () => ({ useConversationTeam: () => mocks.linkedTeam }));
vi.mock('@/renderer/pages/conversation/Preview', () => ({
  usePreviewContext: () => ({ closePreviewIfScopeChanged: mocks.closePreviewIfScopeChanged }),
}));
vi.mock('@/renderer/hooks/chat/useAutoTitle', () => ({ useAutoTitle: () => ({ syncTitleFromHistory: vi.fn() }) }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: () => mocks.conversation(),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    conversation: { listChanged: { on: () => () => {} } },
    team: { get: { invoke: () => mocks.team() } },
  },
}));

import ChatConversationIndex from '@/renderer/pages/conversation/index';
import { resetBrowserEngine } from '@/renderer/pages/conversation/Preview/browser/native/browserApi';

const renderIndex = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ChatConversationIndex />
    </SWRConfig>
  );

afterEach(() => {
  cleanup();
  mocks.linkedTeam = undefined;
  mocks.closePreviewIfScopeChanged.mockClear();
});

describe('a conversation that gained members', () => {
  it('opens as the group chat right here, in its own page', async () => {
    mocks.conversation.mockResolvedValue({ id: 'c1', name: 'Design review', extra: {} } as TChatConversation);
    mocks.team.mockResolvedValue({ id: 'team-1', assistants: [] });
    mocks.linkedTeam = { id: 'team-1' };
    renderIndex();
    expect((await screen.findByTestId('group-chat')).textContent).toBe('team-1');
    expect(screen.queryByTestId('chat')).toBeNull();
  });
  it('shares the tab group of the browser beside it with every member', async () => {
    const request = vi.fn(async (_channel: string, payload: { op: string }) =>
      payload.op === 'config' ? { engine: 'native' } : { group: 'c1' }
    );
    window.workbarnAPI = { request, onBrowserEvent: () => () => {} } as unknown as typeof window.workbarnAPI;
    resetBrowserEngine();
    mocks.conversation.mockResolvedValue({ id: 'c1', name: 'Design review', extra: {} } as TChatConversation);
    mocks.team.mockResolvedValue({ id: 'team-1', assistants: [{ conversation_id: 'm1' }, { conversation_id: 'm2' }] });
    mocks.linkedTeam = { id: 'team-1' };
    renderIndex();
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('browser', {
        op: 'group.alias',
        root: 'c1',
        parts: ['m1', 'm2'],
        members: true,
      })
    );
    delete window.workbarnAPI;
    resetBrowserEngine();
  });
  it('stays a plain conversation when it has no members, or its team is gone', async () => {
    mocks.conversation.mockResolvedValue({ id: 'c1', name: 'Design review', extra: {} } as TChatConversation);
    renderIndex();
    expect(await screen.findByTestId('chat')).toBeTruthy();
    cleanup();
    mocks.team.mockResolvedValue(null);
    mocks.linkedTeam = { id: 'team-gone' };
    renderIndex();
    expect(await screen.findByTestId('chat')).toBeTruthy();
    expect(screen.queryByTestId('group-chat')).toBeNull();
  });
  it('leaves the preview scope to the team page, so the two never fight over it', async () => {
    mocks.conversation.mockResolvedValue({
      id: 'c1',
      name: 'Design review',
      project_id: 'project-of-the-conversation',
      extra: { workspace: 'D:/work' },
    } as TChatConversation);
    mocks.team.mockResolvedValue({ id: 'team-1', assistants: [] });
    mocks.linkedTeam = { id: 'team-1' };
    renderIndex();
    await screen.findByTestId('group-chat');
    expect(mocks.closePreviewIfScopeChanged).not.toHaveBeenCalled();
  });
  it('still publishes its own preview scope as a plain conversation', async () => {
    mocks.conversation.mockResolvedValue({
      id: 'c1',
      name: 'Design review',
      project_id: 'project-of-the-conversation',
      extra: { workspace: 'D:/work' },
    } as TChatConversation);
    renderIndex();
    await screen.findByTestId('chat');
    expect(mocks.closePreviewIfScopeChanged).toHaveBeenCalled();
  });
});
