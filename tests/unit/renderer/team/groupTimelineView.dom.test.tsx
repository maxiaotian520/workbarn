import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => ({ navigate: vi.fn(), messageInfo: vi.fn() }));
// Arco's static Message cannot mount under React 19 in jsdom; the switch's notice is checked through this stub.
vi.mock('@arco-design/web-react', async () => {
  const actual = await vi.importActual<typeof import('@arco-design/web-react')>('@arco-design/web-react');
  return { ...actual, Message: { ...actual.Message, info: mocks.messageInfo } };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('react-router-dom', async (original) => ({ ...(await original<object>()), useNavigate: () => mocks.navigate }));
// The message rows themselves are the normal chat rows; here they only need to show their text.
vi.mock('@renderer/pages/conversation/Messages/MessageList', () => ({
  MessageItem: ({ message }: { message: { content: { content: string } } }) => (
    <div data-testid='row'>{message.content.content}</div>
  ),
}));
// The card has its own tests; here only when the timeline shows it, and for which conversations, matters.
vi.mock('@renderer/pages/conversation/Messages/question/AskBlockCard', () => ({
  default: (props: { card: { messageId: string }; sourceConversationId: string; conversationId: string }) => (
    <div data-testid='ask-card'>
      {props.card.messageId} from {props.sourceConversationId} answer in {props.conversationId}
    </div>
  ),
}));
vi.mock('@/renderer/pages/team/components/TeamAgentIdentity', () => ({
  default: ({ assistant_name }: { assistant_name: string }) => <span data-testid='who'>{assistant_name}</span>,
}));
import { ConversationProvider } from '@/renderer/hooks/context/ConversationContext';
import GroupTimeline from '@/renderer/pages/team/groupChat/GroupTimeline';
import GroupChatSwitch from '@/renderer/pages/team/groupChat/GroupChatSwitch';
import { readGroupChatEnabled, readTeamAuto } from '@/renderer/pages/team/groupChat/groupChatStore';
import type { GroupItem } from '@/renderer/pages/team/groupChat/timelineItems';

const claude = { slotId: 's1', conversationId: 'c1', name: 'Claude Code', isLeader: true };
const codex = { slotId: 's2', conversationId: 'c2', name: 'Codex', isLeader: false };
const msg = (id: string, content: string, position: 'left' | 'right') =>
  ({ id, type: 'text', position, created_at: 1, content: { content } }) as never;
const assistants = [
  { slot_id: 's1', conversation_id: 'c1', role: 'leader', assistant_name: 'Claude Code', assistant_backend: 'claude' },
  { slot_id: 's2', conversation_id: 'c2', role: 'teammate', assistant_name: 'Codex', assistant_backend: 'codex' },
] as never;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

describe('the group chat timeline', () => {
  it('shows the model and effort each reply ran with next to the agent, when told how to find them', () => {
    const items: GroupItem[] = [
      { kind: 'user', id: 'a', at: 1, to: claude, message: msg('a', 'Fix it', 'right') },
      { kind: 'reply', id: 'b', at: 2, from: claude, message: msg('b', 'Done', 'left') },
      { kind: 'reply', id: 'd', at: 4, from: codex, message: msg('d', 'Checked', 'left') },
    ];
    const settingOf = vi.fn((conversationId: string) =>
      conversationId === 'c1'
        ? { at: 1, model: 'default', modelLabel: 'Opus 5.5', effort: 'high', source: 'agent' as const }
        : undefined
    );
    render(
      <MemoryRouter>
        <GroupTimeline
          items={items}
          assistants={assistants}
          workingSlotIds={[]}
          colorOf={() => ''}
          settingOf={settingOf}
        />
      </MemoryRouter>
    );
    expect(screen.getAllByTestId('turn-setting-tag').map((tag) => tag.textContent)).toEqual(['Opus 5.5 · high']);
    expect(settingOf).toHaveBeenCalledWith('c2', 1);
  });

  it('keeps a scheduled run to one line that opens on request, without an agent name', () => {
    const items: GroupItem[] = [
      { kind: 'reply', id: 'a', at: 1, from: codex, message: msg('a', 'The mail', 'left') },
      {
        kind: 'scheduled',
        id: 'b',
        at: 2,
        to: claude,
        name: 'GPU prices',
        messages: [msg('b1', 'Two offers', 'left')],
      },
    ];
    render(
      <MemoryRouter>
        <GroupTimeline items={items} assistants={assistants} workingSlotIds={[]} colorOf={() => ''} />
      </MemoryRouter>
    );
    expect(screen.getAllByTestId('row').map((row) => row.textContent)).toEqual(['The mail']);
    expect(screen.getAllByTestId('who').map((who) => who.textContent)).toEqual(['Codex']);
    expect(screen.getByTestId('group-scheduled').textContent).toContain('"name":"GPU prices"');
    fireEvent.click(screen.getByTestId('group-scheduled-toggle'));
    expect(screen.getAllByTestId('row').map((row) => row.textContent)).toEqual(['The mail', 'Two offers']);
    fireEvent.click(screen.getByTestId('group-scheduled-toggle'));
    expect(screen.getAllByTestId('row')).toHaveLength(1);
  });

  it('names a reply from an earlier part after the agent that wrote it, not after the leader', () => {
    const part = { ...claude, conversationId: 'old', name: 'Codex CLI' };
    const rows = [
      ...(assistants as unknown as object[]),
      {
        slot_id: 'source:old',
        conversation_id: 'old',
        role: 'teammate',
        assistant_name: 'Codex CLI',
        assistant_backend: 'codex',
      },
    ] as never;
    render(
      <MemoryRouter>
        <GroupTimeline
          items={[
            { kind: 'reply', id: 'a', at: 1, from: part, message: msg('a', 'Old answer', 'left') },
            { kind: 'reply', id: 'b', at: 2, from: claude, message: msg('b', 'New answer', 'left') },
          ]}
          assistants={rows}
          workingSlotIds={[]}
          colorOf={() => ''}
        />
      </MemoryRouter>
    );
    expect(screen.getAllByTestId('who').map((who) => who.textContent)).toEqual(['Codex CLI', 'Claude Code']);
  });

  it('shows who each message went to or came from, with the round phase', () => {
    const items: GroupItem[] = [
      { kind: 'user', id: 'a', at: 1, to: claude, message: msg('a', 'Fix the race', 'right') },
      { kind: 'reply', id: 'b', at: 2, from: claude, phase: 'draft', message: msg('b', 'Draft', 'left') },
      { kind: 'routed', id: 'c', at: 3, to: codex, text: 'review Claude Code', routed: 'review' },
      { kind: 'reply', id: 'd', at: 4, from: codex, phase: 'review', message: msg('d', 'Add a retry', 'left') },
      { kind: 'reply', id: 'e', at: 5, from: claude, phase: 'final', message: msg('e', 'Final', 'left') },
      { kind: 'teammate', id: 'f', at: 6, fromName: 'Claude Code', to: codex, text: 'check auth.ts' },
    ];
    render(
      <MemoryRouter>
        <GroupTimeline
          items={items}
          assistants={assistants}
          workingSlotIds={['s2']}
          roundPhase='review'
          source={{ conversationId: 'orig', name: 'Login bug' }}
          colorOf={() => 'var(--brand)'}
        />
      </MemoryRouter>
    );
    expect(screen.getAllByTestId('row').map((row) => row.textContent)).toEqual([
      'Fix the race',
      'Draft',
      'Add a retry',
      'Final',
    ]);
    expect(screen.getByTestId('group-user').textContent).toContain('update.workbarn.groupYouTo:{"name":"Claude Code"}');
    expect(screen.getAllByTestId('who').map((who) => who.textContent)).toEqual(['Claude Code', 'Codex', 'Claude Code']);
    expect(screen.getByTestId('group-phase-draft')).toBeTruthy();
    expect(screen.getByTestId('group-phase-review')).toBeTruthy();
    expect(screen.getByTestId('group-phase-final')).toBeTruthy();
    expect(screen.getByTestId('group-routed').textContent).toContain('Codex: review Claude Code');
    expect(screen.getByTestId('group-teammate').textContent).toContain('check auth.ts');
    expect(screen.getByTestId('group-working').textContent).toContain('update.workbarn.groupRound_review');
    expect(screen.getByTestId('group-working').textContent).toContain('"name":"Codex"');
    // The original conversation's history is part of the timeline now, so this only says where it started.
    expect(screen.getByTestId('group-source').textContent).toContain(
      'update.workbarn.groupContinuedInline:{"name":"Login bug"}'
    );
    fireEvent.click(screen.getByTestId('group-source'));
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('shows a member context reset as a sentence, not as raw data', () => {
    const notice = JSON.stringify({ kind: 'context_reset', member_name: 'Codex', runtime_status: 'ready' });
    render(
      <MemoryRouter>
        <GroupTimeline
          items={[{ kind: 'teammate', id: 'r', at: 1, fromName: 'team_system', to: codex, text: notice }]}
          assistants={assistants}
          workingSlotIds={[]}
          colorOf={() => ''}
        />
      </MemoryRouter>
    );
    const row = screen.getByTestId('group-teammate').textContent ?? '';
    expect(row).toContain('team.systemNotice.contextResetSuccess:{"memberName":"Codex"}');
    expect(row).toContain('"from":"team.systemNotice.sender"');
    expect(row).not.toContain('context_reset');
  });

  it('shows the empty state until anyone has said anything', () => {
    render(
      <MemoryRouter>
        <GroupTimeline
          items={[]}
          assistants={assistants}
          workingSlotIds={[]}
          colorOf={() => ''}
          emptySlot={<div data-testid='empty' />}
        />
      </MemoryRouter>
    );
    expect(screen.getByTestId('empty')).toBeTruthy();
  });

  it('offers a button for earlier history, loads it once per click, and shows a spinner while loading', async () => {
    let finish: () => void = () => {};
    const onLoadEarlier = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const view = (loadingEarlier: boolean) => (
      <MemoryRouter>
        <GroupTimeline
          items={[]}
          assistants={assistants}
          workingSlotIds={[]}
          colorOf={() => ''}
          canLoadEarlier
          loadingEarlier={loadingEarlier}
          onLoadEarlier={onLoadEarlier}
        />
      </MemoryRouter>
    );
    const { rerender } = render(view(false));
    fireEvent.click(screen.getByTestId('group-load-earlier'));
    // A second click before the first load ends does not start another one.
    fireEvent.click(screen.getByTestId('group-load-earlier'));
    expect(onLoadEarlier).toHaveBeenCalledTimes(1);
    rerender(view(true));
    expect(screen.getByTestId('group-loading-earlier')).toBeTruthy();
    expect(screen.queryByTestId('group-load-earlier')).toBeNull();
    finish();
  });
});

describe('the question card of an ask block in the timeline', () => {
  const ASK = 'Which port?\n<!--ask {"questions":[{"question":"Which port?","options":[{"label":"8080"}]}]} -->';
  const asked: GroupItem[] = [
    { kind: 'user', id: 'a', at: 1, to: claude, message: msg('a', 'Start it', 'right') },
    { kind: 'reply', id: 'b', at: 2, from: codex, message: msg('b', ASK, 'left') },
  ];
  /** The timeline inside the chat of the member the user is talking to (Claude Code, conversation c1). */
  const view = (items: GroupItem[], extra: { workingSlotIds?: string[]; roundPhase?: 'review' } = {}) => (
    <MemoryRouter>
      <ConversationProvider value={{ conversation_id: 'c1', type: 'acp' }}>
        <GroupTimeline
          items={items}
          assistants={assistants}
          workingSlotIds={extra.workingSlotIds ?? []}
          roundPhase={extra.roundPhase}
          colorOf={() => ''}
        />
      </ConversationProvider>
    </MemoryRouter>
  );

  it('sits under the newest reply and answers through the send box of the chat', () => {
    render(view(asked));
    expect(screen.getByTestId('ask-card').textContent).toBe('b from c2 answer in c1');
    expect(screen.getByTestId('group-reply').contains(screen.getByTestId('ask-card'))).toBe(true);
  });

  it('is gone once anything follows the question', () => {
    const answered = [
      ...asked,
      { kind: 'user', id: 'c', at: 3, to: claude, message: msg('c', '8080', 'right') },
    ] as GroupItem[];
    render(view(answered));
    expect(screen.queryByTestId('ask-card')).toBeNull();
  });

  it('waits while a member is working or a group round is running', () => {
    const working = render(view(asked, { workingSlotIds: ['s1'] }));
    expect(screen.queryByTestId('ask-card')).toBeNull();
    working.unmount();
    render(view(asked, { roundPhase: 'review' }));
    expect(screen.queryByTestId('ask-card')).toBeNull();
  });

  it('is not offered where no send box could send the answer', () => {
    render(
      <MemoryRouter>
        <GroupTimeline items={asked} assistants={assistants} workingSlotIds={[]} colorOf={() => ''} />
      </MemoryRouter>
    );
    expect(screen.queryByTestId('ask-card')).toBeNull();
  });
});

describe('following the latest message', () => {
  const rows: GroupItem[] = [
    { kind: 'user', id: 'a', at: 1, to: claude, message: msg('a', 'Old question', 'right') },
    { kind: 'reply', id: 'b', at: 2, from: claude, message: msg('b', 'Old answer', 'left') },
  ];
  const view = (items: GroupItem[], onLoadEarlier = vi.fn(async () => {})) => (
    <MemoryRouter>
      <GroupTimeline
        items={items}
        assistants={assistants}
        workingSlotIds={[]}
        colorOf={() => ''}
        canLoadEarlier
        onLoadEarlier={onLoadEarlier}
      />
    </MemoryRouter>
  );
  /** jsdom has no layout: give the timeline a tall history in a short window. */
  const sized = (): HTMLElement => {
    const box = screen.getByTestId('group-timeline');
    Object.defineProperty(box, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(box, 'clientHeight', { configurable: true, value: 400 });
    return box;
  };

  it('keeps following when the browser moves the timeline to the top, e.g. when its tab is shown again', () => {
    const onLoadEarlier = vi.fn(async () => {});
    render(view(rows, onLoadEarlier));
    const box = sized();
    box.scrollTop = 0;
    fireEvent.scroll(box);
    expect(box.scrollTop).toBe(2000);
    expect(onLoadEarlier).not.toHaveBeenCalled();
    expect(screen.queryByTestId('group-jump-latest')).toBeNull();
  });

  it('lets you scroll up yourself, then brings you back to the latest message with one click', () => {
    render(view(rows));
    const box = sized();
    fireEvent.wheel(box, { deltaY: -400 });
    box.scrollTop = 900;
    fireEvent.scroll(box);
    expect(box.scrollTop).toBe(900);
    fireEvent.click(screen.getByTestId('group-jump-latest'));
    expect(box.scrollTop).toBe(2000);
    expect(screen.queryByTestId('group-jump-latest')).toBeNull();
  });

  it('jumps to the bottom when you send a message, even while reading older history', () => {
    const { rerender } = render(view(rows));
    const box = sized();
    fireEvent.wheel(box, { deltaY: -400 });
    box.scrollTop = 900;
    fireEvent.scroll(box);
    rerender(view([...rows, { kind: 'user', id: 'c', at: 3, to: claude, message: msg('c', 'New question', 'right') }]));
    expect(box.scrollTop).toBe(2000);
    expect(screen.queryByTestId('group-jump-latest')).toBeNull();
  });

  it('stays put after a small scroll up, still close to the bottom, while a reply keeps growing', () => {
    const { rerender } = render(view(rows));
    const box = sized();
    // The view settles at the bottom first (jsdom does not clamp, so the bottom reads as scrollHeight).
    fireEvent.scroll(box);
    expect(box.scrollTop).toBe(2000);
    fireEvent.wheel(box, { deltaY: -100 });
    // The first frames of an animated scroll: 20px above the bottom, well inside the follow distance.
    const readingAt = 1580;
    box.scrollTop = readingAt;
    fireEvent.scroll(box);
    rerender(view([...rows, { kind: 'reply', id: 'c', at: 3, from: codex, message: msg('c', 'More', 'left') }]));
    expect(box.scrollTop).toBe(readingAt);
  });

  it('fills its host instead of growing with its content, so its own scroller is the one that scrolls', () => {
    // The chat surface hosts the timeline in a fixed-size block, not a flex column: without h-full the timeline grew
    // to its content height, the scroller never scrolled and the view stayed on the oldest rows.
    render(view(rows));
    expect(screen.getByTestId('group-timeline-root').className.split(' ')).toContain('h-full');
  });

  it('stays where you are reading when someone else replies', () => {
    const { rerender } = render(view(rows));
    const box = sized();
    fireEvent.wheel(box, { deltaY: -400 });
    box.scrollTop = 900;
    fireEvent.scroll(box);
    rerender(view([...rows, { kind: 'reply', id: 'c', at: 3, from: codex, message: msg('c', 'More', 'left') }]));
    expect(box.scrollTop).toBe(900);
    expect(screen.getByTestId('group-jump-latest')).toBeTruthy();
  });
});

describe('the group chat switch', () => {
  it('is off by default and remembers the choice per team', () => {
    render(<GroupChatSwitch teamId='team-9' />);
    expect(readGroupChatEnabled('team-9')).toBe(false);
    fireEvent.click(within(screen.getByTestId('group-chat-switch')).getByRole('switch'));
    expect(readGroupChatEnabled('team-9')).toBe(true);
    expect(readGroupChatEnabled('team-other')).toBe(false);
  });

  it('offers Auto while group chat is off, and greys it out and turns it off once group chat is on', () => {
    render(<GroupChatSwitch teamId='team-10' />);
    const autoSwitch = (): HTMLElement => within(screen.getByTestId('team-auto-switch')).getByRole('switch');
    expect(autoSwitch()).not.toBeDisabled();
    fireEvent.click(autoSwitch());
    expect(readTeamAuto('team-10')).toBe(true);
    expect(autoSwitch()).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(within(screen.getByTestId('group-chat-switch')).getByRole('switch'));
    expect(readTeamAuto('team-10')).toBe(false);
    expect(mocks.messageInfo).toHaveBeenCalledWith('conversation.auto.team.turnedOff');
    expect(autoSwitch()).toBeDisabled();
    expect(autoSwitch()).toHaveAttribute('aria-checked', 'false');
  });
});
