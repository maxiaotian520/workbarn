import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { SWRConfig } from 'swr';

const hooks = vi.hoisted(() => ({
  /** The conversations the backend knows, by id. */
  conversations: {} as Record<string, { id: string; name?: string; extra?: Record<string, unknown> }>,
  /** Ids of conversations whose read never comes back. */
  stuck: new Set<string>(),
  /** Ids of conversations a team's group chat belongs to. */
  teamChats: new Set<string>(),
  shownListener: null as null | ((shown: { conversationId: string; side: 'left' | 'right'; project: string }) => void),
  /** What the embedded chat was last given. */
  chat: null as null | { id: string; onNew?: () => void; layout: unknown; opener: unknown },
  chatMounts: [] as string[],
}));

vi.mock('react-i18next', () => {
  const t = (key: string): string => key;
  return { useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }) };
});

vi.mock('@/common/adapter/ipcBridge', () => ({
  deskAssistant: {
    conversationShown: {
      on: (listener: NonNullable<typeof hooks.shownListener>) => {
        hooks.shownListener = listener;
        return () => {
          hooks.shownListener = null;
        };
      },
    },
  },
}));

vi.mock('@renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: (id: string) =>
    hooks.stuck.has(id) ? new Promise(() => {}) : Promise.resolve(hooks.conversations[id] ?? null),
}));

vi.mock('@renderer/pages/team/groupChat/conversationTeam', () => ({
  useConversationTeam: (conversation: { id: string } | undefined) =>
    conversation && hooks.teamChats.has(conversation.id) ? { id: 'team-1' } : undefined,
}));

// Workbarn's own chat has its own tests; here it is a stand-in that records what the window gives it.
vi.mock('@renderer/pages/settings/Workbarn/SelfImprovementPage/EmbeddedChat/EmbeddedConversation', async () => {
  const react = await import('react');
  const { LayoutContext } = await import('@renderer/hooks/context/LayoutContext');
  const { ConversationOpenContext } = await import('@/renderer/hooks/context/ConversationOpenContext');
  const Chat = (props: { id: string; testId?: string; newLabel: string; onNew?: () => void }): React.ReactElement => {
    const layout = react.useContext(LayoutContext);
    const opener = react.useContext(ConversationOpenContext);
    react.useEffect(() => {
      hooks.chatMounts.push(props.id);
    }, [props.id]);
    hooks.chat = { id: props.id, onNew: props.onNew, layout, opener };
    return react.createElement('div', { 'data-testid': props.testId, 'data-conversation': props.id }, props.newLabel);
  };
  return { default: Chat, embeddedConversationKey: (id: string) => ['workbarn.embedded.chat', id] };
});

import DeskConversationPage, {
  DESK_CONVERSATION_ROUTE,
  READY_FALLBACK_MS,
} from '@renderer/pages/deskAssistant/conversation';

const request = vi.fn(async (_action: string, _payload?: Record<string, unknown>): Promise<unknown> => null);
const requests = (action: string): unknown[] =>
  request.mock.calls.filter(([name]) => name === action).map(([, payload]) => payload);

let location = '';
const Where: React.FC = () => {
  const current = useLocation();
  location = current.pathname + current.search;
  return null;
};

/** Opens the window's page the way the main process loads it. */
function open(path = `${DESK_CONVERSATION_ROUTE}/c1?side=left&project=Shop`): void {
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <MemoryRouter initialEntries={[path]}>
        <Where />
        <Routes>
          <Route path={`${DESK_CONVERSATION_ROUTE}/:id?`} element={<DeskConversationPage />} />
        </Routes>
      </MemoryRouter>
    </SWRConfig>
  );
}

beforeEach(() => {
  hooks.conversations = {
    c1: { id: 'c1', name: 'Shop redesign', extra: {} },
    c2: { id: 'c2', name: 'Invoice export', extra: {} },
  };
  hooks.teamChats = new Set();
  hooks.stuck = new Set();
  hooks.chat = null;
  hooks.chatMounts = [];
  request.mockClear();
  window.workbarnAPI = { request } as unknown as Window['workbarnAPI'];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  delete window.workbarnAPI;
  vi.restoreAllMocks();
});

describe('the head of the conversation window', () => {
  it('shows the conversation’s title and its project', async () => {
    open();
    await waitFor(() => expect(screen.getByTestId('desk-conversation-title').textContent).toBe('Shop redesign'));
    expect(screen.getByTestId('desk-conversation-project').textContent).toBe('Shop');
    expect(screen.getByTestId('desk-conversation-head')).toBeTruthy();
  });

  it('shows no project for a conversation that has none, and a stand-in title while the name is unknown', () => {
    open(`${DESK_CONVERSATION_ROUTE}/c1?side=left&project=`);
    expect(screen.queryByTestId('desk-conversation-project')).toBeNull();
    expect(screen.getByTestId('desk-conversation-title').textContent).toBe('desk.task.untitled');
  });

  it('opens this conversation in the main window with 「在主窗口打开」', async () => {
    open();
    const button = screen.getByTestId('desk-conversation-open-main');
    expect(button.textContent).toBe('desk.conversation.openMain');
    fireEvent.click(button);
    await waitFor(() =>
      expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'conversation', conversationId: 'c1' } }])
    );
  });

  it('closes only this window with its close button, which says what it does', async () => {
    open();
    const button = screen.getByTestId('desk-conversation-close');
    expect(button.getAttribute('aria-label')).toBe('desk.conversation.close');
    fireEvent.click(button);
    await waitFor(() => expect(requests('deskAssistantWindow')).toContainEqual({ op: 'closeConversation' }));
    expect(requests('deskAssistantWindow')).not.toContainEqual({ op: 'collapse' });
  });

  it('leaves no room on the side of the panel: the gap is all there is between the two', () => {
    open(`${DESK_CONVERSATION_ROUTE}/c1?side=right&project=Shop`);
    expect(screen.getByTestId('desk-conversation').getAttribute('data-side')).toBe('right');
    cleanup();
    open(`${DESK_CONVERSATION_ROUTE}/c1?side=nonsense`);
    expect(screen.getByTestId('desk-conversation').getAttribute('data-side')).toBe('left');
  });
});

describe('the chat in the conversation window', () => {
  it('is Workbarn’s own embedded chat for that conversation', () => {
    open();
    expect(screen.getByTestId('desk-conversation-chat').getAttribute('data-conversation')).toBe('c1');
  });

  it('tells the chat it is not on a phone and has no side bar', () => {
    open();
    expect(hooks.chat?.layout).toMatchObject({ isMobile: false, siderCollapsed: true });
  });

  /** The conversations the page told the main process it has drawn, in order. */
  const drawn = (): unknown[] =>
    (requests('deskAssistantWindow') as Array<{ op?: string; conversationId?: string }>)
      .filter((payload) => payload.op === 'conversationReady')
      .map((payload) => payload.conversationId);

  it('tells the main process which conversation it has drawn once that one is read, so the window is shown only then', async () => {
    open();
    expect(drawn()).toEqual([]);
    await waitFor(() => expect(drawn()).toEqual(['c1']));
    expect(screen.getByTestId('desk-conversation-title').textContent).toBe('Shop redesign');
  });

  it('says so again for each conversation it switches to', async () => {
    open();
    await waitFor(() => expect(drawn()).toEqual(['c1']));
    act(() => hooks.shownListener?.({ conversationId: 'c2', side: 'left', project: '' }));
    await waitFor(() => expect(drawn()).toEqual(['c1', 'c2']));
  });

  it('still lets the window show when the conversation cannot be read, a moment later', async () => {
    hooks.stuck = new Set(['c1']);
    open();
    await new Promise((resolve) => setTimeout(resolve, READY_FALLBACK_MS - 200));
    expect(drawn()).toEqual([]);
    await waitFor(() => expect(drawn()).toEqual(['c1']), { timeout: 1000 });
  });

  it('is loaded without a conversation when the window is only made ready, and says so at once', async () => {
    open(`${DESK_CONVERSATION_ROUTE}?side=left&project=`);
    expect(screen.queryByTestId('desk-conversation-chat')).toBeNull();
    await waitFor(() => expect(drawn()).toEqual(['']));
    // The click that follows: the page shows that conversation and says when it is drawn.
    act(() => hooks.shownListener?.({ conversationId: 'c2', side: 'right', project: 'Books' }));
    await waitFor(() => expect(drawn()).toEqual(['', 'c2']));
    expect(screen.getByTestId('desk-conversation-chat').getAttribute('data-conversation')).toBe('c2');
    expect(location).toBe(`${DESK_CONVERSATION_ROUTE}/c2?side=right&project=Books`);
  });

  it('is emptied when the main process says no conversation is shown any more (the window is kept ready)', async () => {
    open();
    await waitFor(() => expect(drawn()).toEqual(['c1']));
    act(() => hooks.shownListener?.({ conversationId: '', side: 'left', project: '' }));
    await waitFor(() => expect(drawn()).toEqual(['c1', '']));
    expect(screen.queryByTestId('desk-conversation-chat')).toBeNull();
    expect(location).toBe(`${DESK_CONVERSATION_ROUTE}?side=left&project=`);
  });

  it('shows another conversation in the same window when the main process says so, as a chat of its own', async () => {
    open();
    act(() => hooks.shownListener?.({ conversationId: 'c2', side: 'right', project: 'Books' }));
    await waitFor(() => expect(screen.getByTestId('desk-conversation-title').textContent).toBe('Invoice export'));
    expect(screen.getByTestId('desk-conversation-chat').getAttribute('data-conversation')).toBe('c2');
    expect([
      screen.getByTestId('desk-conversation-project').textContent,
      screen.getByTestId('desk-conversation').getAttribute('data-side'),
      location,
    ]).toEqual(['Books', 'right', `${DESK_CONVERSATION_ROUTE}/c2?side=right&project=Books`]);
    // Nothing of the conversation shown before is kept: the chat was mounted anew.
    expect(hooks.chatMounts).toEqual(['c1', 'c2']);
  });

  it('keeps an id with unusual characters intact when it switches', async () => {
    open();
    act(() => hooks.shownListener?.({ conversationId: 'a b/c', side: 'left', project: '' }));
    await waitFor(() =>
      expect(screen.getByTestId('desk-conversation-chat').getAttribute('data-conversation')).toBe('a b/c')
    );
  });

  it('stays in this window when the chat continues in another conversation (a re-run, a fork)', async () => {
    open();
    const switchTo = hooks.chat?.opener as (id: string) => void;
    switchTo('c2');
    await waitFor(() =>
      expect(requests('deskAssistantWindow')).toContainEqual({ op: 'openConversation', conversationId: 'c2' })
    );
  });

  it('starts a new conversation on the main window’s start page', async () => {
    open();
    hooks.chat?.onNew?.();
    await waitFor(() => expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'newConversation' } }]));
  });

  it('stops listening for conversations when the window goes away', () => {
    open();
    cleanup();
    expect(hooks.shownListener).toBeNull();
  });
});

describe('Escape in the conversation window', () => {
  it('closes the window', async () => {
    open();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(requests('deskAssistantWindow')).toContainEqual({ op: 'closeConversation' }));
  });

  it('is left to whatever inside already used it (a menu that closed, a reply being stopped)', async () => {
    open();
    const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    event.preventDefault();
    window.dispatchEvent(event);
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(window, { key: 'Enter' });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(requests('deskAssistantWindow')).not.toContainEqual({ op: 'closeConversation' });
  });

  it('closes an open dialog or menu first, not the window', async () => {
    open();
    const overlay = document.createElement('div');
    overlay.className = 'arco-modal-wrapper';
    overlay.getClientRects = () => [{}] as unknown as DOMRectList;
    document.body.appendChild(overlay);
    fireEvent.keyDown(window, { key: 'Escape' });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(requests('deskAssistantWindow')).not.toContainEqual({ op: 'closeConversation' });
    overlay.remove();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(requests('deskAssistantWindow')).toContainEqual({ op: 'closeConversation' }));
  });
});

describe('a team’s conversation', () => {
  it('is not shown here: the window says so and offers the main window', async () => {
    hooks.teamChats = new Set(['c1']);
    open();
    const notice = await screen.findByTestId('desk-conversation-team');
    expect(notice.textContent).toContain('desk.conversation.team');
    expect(screen.queryByTestId('desk-conversation-chat')).toBeNull();
    fireEvent.click(screen.getByTestId('desk-conversation-team-open'));
    await waitFor(() =>
      expect(requests('deskAssistantOpen')).toEqual([{ target: { kind: 'conversation', conversationId: 'c1' } }])
    );
  });

  it('is recognised for a team member’s own conversation too', async () => {
    hooks.conversations.c1 = { id: 'c1', name: 'Reviewer', extra: { team_id: 't1' } };
    open();
    await screen.findByTestId('desk-conversation-team');
    expect(screen.queryByTestId('desk-conversation-chat')).toBeNull();
  });

  it('keeps the head with its buttons, so the window can still be closed', async () => {
    hooks.teamChats = new Set(['c1']);
    open();
    await screen.findByTestId('desk-conversation-team');
    fireEvent.click(screen.getByTestId('desk-conversation-close'));
    await waitFor(() => expect(requests('deskAssistantWindow')).toContainEqual({ op: 'closeConversation' }));
  });
});
