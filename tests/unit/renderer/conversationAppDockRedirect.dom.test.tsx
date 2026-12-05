import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TChatConversation } from '@/common/config/storage';

const mocks = vi.hoisted(() => ({
  conversation: vi.fn(),
  navigate: vi.fn(),
  close: vi.fn(),
  active: true,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock('react-router-dom', () => ({ useParams: () => ({ id: 'part-2' }), useNavigate: () => mocks.navigate }));
vi.mock('@/renderer/components/layout/Navigation/AppTabsContext', () => ({
  useAppTab: () => ({ active: mocks.active, close: mocks.close }),
}));
vi.mock('@/renderer/pages/conversation/components/ChatConversation', () => ({
  default: () => <div data-testid='chat' />,
}));
vi.mock('@/renderer/pages/team/TeamPage', () => ({ default: () => null }));
vi.mock('@/renderer/pages/team/groupChat/conversationTeam', () => ({ useConversationTeam: () => undefined }));
vi.mock('@/renderer/pages/conversation/Preview', () => ({
  usePreviewContext: () => ({ closePreviewIfScopeChanged: vi.fn() }),
}));
vi.mock('@/renderer/hooks/chat/useAutoTitle', () => ({ useAutoTitle: () => ({ syncTitleFromHistory: vi.fn() }) }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: () => mocks.conversation(),
}));
vi.mock('@/common', () => ({ ipcBridge: { conversation: { listChanged: { on: () => () => {} } } } }));

import ChatConversationIndex from '@/renderer/pages/conversation/index';

const renderIndex = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <ChatConversationIndex />
    </SWRConfig>
  );
// A later part of a trading-lab dock conversation (its root is `root-1`).
const labPart = {
  id: 'part-2',
  name: 'Backtest check',
  extra: { workspace: 'D:/lab', workbarn_app: 'app_lab', workbarn_thread: 'root-1' },
} as unknown as TChatConversation;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.active = true;
});

describe("an app's dock conversation opened in the main window", () => {
  it('goes to the app page with the dock on the whole conversation, in place of this tab', async () => {
    mocks.conversation.mockResolvedValue(labPart);
    renderIndex();
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/apps', {
        replace: true,
        state: { workbarnReplaceTab: '/conversation/part-2', appId: 'app_lab', appConversation: 'root-1' },
      })
    );
    // It is never shown as a main-window conversation, not even for a moment.
    expect(screen.queryByTestId('chat')).toBeNull();
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.close).not.toHaveBeenCalled();
  });
  it('a hidden tab of it just closes', async () => {
    mocks.active = false;
    mocks.conversation.mockResolvedValue(labPart);
    renderIndex();
    await waitFor(() => expect(mocks.close).toHaveBeenCalled());
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
  it('a Messages assistant conversation goes to the Messages page, shown in the assistant', async () => {
    mocks.conversation.mockResolvedValue({
      id: 'part-2',
      name: 'PIPN',
      extra: { workbarn_inbox: 'all', workbarn_thread: 'root-1' },
    });
    renderIndex();
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/inbox', {
        replace: true,
        state: { workbarnReplaceTab: '/conversation/part-2', inboxConversation: 'root-1' },
      })
    );
    expect(screen.queryByTestId('chat')).toBeNull();
  });
  it("one message's chat goes to that message on the Messages page", async () => {
    mocks.conversation.mockResolvedValue({ id: 'part-2', name: 'Reply', extra: { workbarn_inbox: 'outlook:m1' } });
    renderIndex();
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/inbox', {
        replace: true,
        state: { workbarnReplaceTab: '/conversation/part-2', inboxMail: 'outlook:m1' },
      })
    );
  });
  it('an improvement conversation goes to 「改进 Workbarn」', async () => {
    mocks.conversation.mockResolvedValue({
      id: 'part-2',
      name: 'Rules',
      extra: { workspace: 'D:/Projects', workbarn_improvement: 'workbarn' },
    });
    renderIndex();
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/improvements', {
        replace: true,
        state: { workbarnReplaceTab: '/conversation/part-2', improvementConversation: 'part-2' },
      })
    );
    expect(screen.queryByTestId('chat')).toBeNull();
  });
  it('an ordinary conversation still opens here', async () => {
    mocks.conversation.mockResolvedValue({ id: 'part-2', name: 'Plain', extra: { workspace: 'D:/lab' } });
    renderIndex();
    expect(await screen.findByTestId('chat')).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });
});
