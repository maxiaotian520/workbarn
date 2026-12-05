import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  info: vi.fn(),
  send: undefined as undefined | ((payload: { input: string; files: never[] }) => Promise<void>),
  decorate: undefined as undefined | ((input: string) => string),
  getConversation: vi.fn(async (_id: string): Promise<unknown> => null),
  feeds: {} as Record<string, unknown[]>,
  feedIds: [] as string[],
  items: [] as Array<Record<string, unknown>>,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@arco-design/web-react', () => ({ Message: { info: mocks.info, error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/common', () => ({ ipcBridge: {} }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: mocks.getConversation,
}));
vi.mock('@/renderer/pages/team/groupChat/GroupTimeline', () => ({
  default: ({ items }: { items: Array<Record<string, unknown>> }) => {
    mocks.items = items;
    return null;
  },
}));
// Each member feed hands its conversation's messages up, as the real one does after loading them.
vi.mock('@/renderer/pages/team/groupChat/MemberFeed', async () => {
  const { useEffect } = await import('react');
  return {
    default: ({
      conversationId,
      onMessages,
    }: {
      conversationId: string;
      onMessages: (id: string, messages: unknown[]) => void;
    }) => {
      useEffect(() => {
        mocks.feedIds.push(conversationId);
        onMessages(conversationId, mocks.feeds[conversationId] ?? []);
      }, [conversationId, onMessages]);
      return null;
    },
  };
});
vi.mock('@/renderer/pages/team/groupChat/groupRound', async (original) => ({
  ...(await original<object>()),
  runGroupRound: mocks.run,
}));
const ASSISTANTS = [
  { slot_id: 's-codex', conversation_id: 'c-codex', assistant_name: 'Codex CLI', role: 'leader' },
  { slot_id: 's-claude', conversation_id: 'c-claude', assistant_name: 'Claude Code 2', role: 'teammate' },
];
const tabs = vi.hoisted(() => ({ assistants: [] as Array<Record<string, unknown>>, activeSlotId: '' }));
vi.mock('@/renderer/pages/team/hooks/TeamTabsContext', () => ({
  useTeamTabs: () => ({
    assistants: tabs.assistants,
    activeSlotId: tabs.activeSlotId,
    statusMap: new Map(),
    colorOf: () => 'red',
  }),
}));

import GroupChatPane from '@/renderer/pages/team/groupChat/GroupChatPane';
import { getSendBoxDraftHook } from '@/renderer/hooks/chat/useSendBoxDraft';
import { rememberTeamSource } from '@/renderer/pages/team/groupChat/teamSource';
import {
  readSavedGroupRound,
  saveGroupRound,
  setGroupChatEnabled,
} from '@/renderer/pages/team/groupChat/groupChatStore';

const TEAM = { id: 'team-3d' } as never;
const pane = () =>
  render(
    <GroupChatPane
      team={TEAM}
      renderMemberChat={(_assistant, group) => {
        mocks.send = group.sendOverride as never;
        return null;
      }}
    />
  );
const plainPane = (teamId: string) => <GroupChatPane team={{ id: teamId } as never} renderMemberChat={() => null} />;
const cutOffRound = () =>
  saveGroupRound('team-3d', {
    hostSlotId: 's-codex',
    otherSlotIds: ['s-claude'],
    question: 'Give me one version you agreed on',
    startedAt: Date.now() - 60_000,
    steps: { 'question:s-codex': { at: Date.now() - 60_000, visible: 'Give me one version you agreed on' } },
  });

beforeEach(() => {
  tabs.assistants = ASSISTANTS;
  tabs.activeSlotId = 's-codex';
  mocks.feeds = {};
  mocks.feedIds = [];
  mocks.items = [];
  mocks.getConversation.mockImplementation(async () => null);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

describe('a group round cut off by a restart', () => {
  it('goes on from where it stopped when the group chat opens again, then is no longer saved', async () => {
    setGroupChatEnabled('team-3d', true);
    cutOffRound();
    let finish: () => void = () => {};
    mocks.run.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    pane();
    await waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(1));
    const [input] = mocks.run.mock.calls[0];
    expect(input).toMatchObject({
      host: { slotId: 's-codex', name: 'Codex CLI' },
      others: [{ slotId: 's-claude', name: 'Claude Code 2' }],
      question: 'Give me one version you agreed on',
      resume: { 'question:s-codex': { visible: 'Give me one version you agreed on' } },
    });
    expect(mocks.info).toHaveBeenCalledWith('update.workbarn.groupResumed');
    await act(async () => finish());
    expect(readSavedGroupRound('team-3d')).toBeNull();
  });

  it('is dropped, not resumed, when group chat was switched off', async () => {
    setGroupChatEnabled('team-3d', false);
    cutOffRound();
    pane();
    await waitFor(() => expect(readSavedGroupRound('team-3d')).toBeNull());
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('a new round is saved while it runs and cleared when it ends', async () => {
    setGroupChatEnabled('team-3d', true);
    let finish: () => void = () => {};
    mocks.run.mockImplementation((input: { onHandedOff?: () => void }) => {
      input.onHandedOff?.();
      return new Promise<void>((resolve) => (finish = resolve));
    });
    pane();
    await waitFor(() => expect(mocks.send).toBeDefined());
    await act(async () => {
      await mocks.send!({ input: 'Compare both plans', files: [] });
    });
    expect(readSavedGroupRound('team-3d')).toMatchObject({
      hostSlotId: 's-codex',
      otherSlotIds: ['s-claude'],
      question: 'Compare both plans',
    });
    await act(async () => finish());
    expect(readSavedGroupRound('team-3d')).toBeNull();
  });
});

describe('the unsent draft in the group chat send box', () => {
  const acpDraft = getSendBoxDraftHook('acp', { _type: 'acp', atPath: [], content: '', uploadFile: [] });
  // Read during render, as the send box does, so SWR re-renders when the draft moves.
  const useDraft = (id: string) => {
    const draft = acpDraft(id);
    return { data: draft.data, mutate: draft.mutate };
  };
  const type = (id: string, content: string) => {
    const hook = renderHook(() => useDraft(id));
    act(() => hook.result.current.mutate((prev) => ({ ...prev, content, uploadFile: ['D:/shot.png'] })));
    return hook;
  };
  const leaderOnly = [ASSISTANTS[0]];

  it('takes over what was typed in the conversation, in any part, when it gains members', async () => {
    // The conversation switched agents once: the draft sits in its newest part.
    rememberTeamSource('team-a', { conversationId: 'c-root', name: 'Login bug', parts: ['c-root', 'c-part2'] });
    const typed = type('c-part2', 'half-written question');
    await waitFor(() => expect(typed.result.current.data?.content).toBe('half-written question'));
    const target = renderHook(() => useDraft('c-codex'));

    render(plainPane('team-a'));

    await waitFor(() => expect(target.result.current.data?.content).toBe('half-written question'));
    expect(target.result.current.data?.uploadFile).toEqual(['D:/shot.png']);
    await waitFor(() => expect(typed.result.current.data).toBeUndefined());
  });

  it('follows a member that was just added, once its conversation exists', async () => {
    tabs.assistants = leaderOnly;
    const typed = type('c-codex', 'ask the new member');
    await waitFor(() => expect(typed.result.current.data?.content).toBe('ask the new member'));
    const { rerender } = render(plainPane('team-b'));
    // The new member is picked straight away, before the backend has given it a conversation.
    tabs.assistants = [...leaderOnly, { slot_id: 's-new', conversation_id: '', assistant_name: 'Claude Code' }];
    tabs.activeSlotId = 's-new';
    rerender(plainPane('team-b'));
    expect(typed.result.current.data?.content).toBe('ask the new member');

    tabs.assistants = [...leaderOnly, { slot_id: 's-new', conversation_id: 'c-new', assistant_name: 'Claude Code' }];
    const target = renderHook(() => useDraft('c-new'));
    rerender(plainPane('team-b'));

    await waitFor(() => expect(target.result.current.data?.content).toBe('ask the new member'));
    await waitFor(() => expect(typed.result.current.data).toBeUndefined());
  });
});

const text = (id: string, position: 'left' | 'right', content: string, created_at: number) => ({
  id,
  type: 'text',
  position,
  created_at,
  content: { content },
});

describe('the history of a conversation that gained members', () => {
  it('shows every part of a conversation whose agent was switched, each under its own agent', async () => {
    // Asked Claude first, switched to Codex, asked again, then added a member: the newest question is in part 2.
    rememberTeamSource('team-p', { conversationId: 'c-root', name: 'Research' });
    mocks.getConversation.mockImplementation(async (id: string) =>
      id === 'c-root'
        ? { id, extra: { workbarn_thread_parts: ['c-part2'] }, assistant: { name: 'Claude Code', backend: 'claude' } }
        : { id, extra: { workbarn_thread: 'c-root' }, assistant: { name: 'Codex CLI', backend: 'codex' } }
    );
    mocks.feeds = {
      'c-root': [text('r1', 'right', 'first question', 100), text('r2', 'left', 'first answer', 110)],
      'c-part2': [text('p1', 'right', 'the question just asked', 200), text('p2', 'left', 'its answer', 210)],
      'c-claude': [text('m1', 'right', 'hello new member', 300)],
    };
    render(
      <GroupChatPane
        team={{ id: 'team-p' } as never}
        renderMemberChat={(_assistant, group) => {
          mocks.decorate = group.inputDecorator;
          return group.messageSlot;
        }}
      />
    );

    await waitFor(() => expect(mocks.feedIds).toContain('c-part2'));
    await waitFor(() =>
      expect(mocks.items.map((item) => (item.message as { content: { content: string } }).content.content)).toEqual([
        'first question',
        'first answer',
        'the question just asked',
        'its answer',
        'hello new member',
      ])
    );
    const answer = mocks.items.find((item) => item.id === 's-codex:p2') as { from: { name: string } };
    expect(answer.from.name).toBe('Codex CLI');
    const firstAnswer = mocks.items.find((item) => item.id === 's-codex:r2') as { from: { name: string } };
    expect(firstAnswer.from.name).toBe('Claude Code');
    // The history before the members joined is handed over separately, not repeated as messages the member missed.
    const sent = mocks.decorate!('next question');
    expect(sent).not.toContain('the question just asked');
    expect(sent).toContain('hello new member');
  });

  it('still shows the recorded parts when the conversation cannot be read', async () => {
    rememberTeamSource('team-q', { conversationId: 'c-root', name: 'Research', parts: ['c-root', 'c-part2'] });
    mocks.getConversation.mockImplementation(async () => {
      throw new Error('backend restarting');
    });
    render(plainPane('team-q'));
    await waitFor(() => expect(mocks.feedIds).toEqual(expect.arrayContaining(['c-root', 'c-part2', 'c-codex'])));
  });
});
