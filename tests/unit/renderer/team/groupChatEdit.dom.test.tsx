import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { stripWorkbarnContext } from '@/common/platformTypes';

const mocks = vi.hoisted(() => ({
  run: vi.fn(),
  sendToLeader: vi.fn(async (): Promise<void> => undefined),
  sendToAgent: vi.fn(async (): Promise<void> => undefined),
  reset: vi.fn(async () => ({ reset_status: 'completed', runtime_status: 'ready', preserved_unread_count: 0 })),
  switchTab: vi.fn(),
  emit: vi.fn(),
  edit: undefined as undefined | ((request: { message: unknown; text: string; files: never[] }) => Promise<void>),
  feeds: {} as Record<string, unknown[]>,
  items: [] as Array<{ kind: string; id: string }>,
  status: new Map<string, { status: string }>(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => (options?.name ? `${key}:${options.name}` : key),
  }),
}));
vi.mock('@arco-design/web-react', () => ({ Message: { info: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/common', () => ({
  ipcBridge: {
    team: {
      sendMessage: { invoke: mocks.sendToLeader },
      sendMessageToAgent: { invoke: mocks.sendToAgent },
      resetAgentContext: { invoke: mocks.reset },
    },
  },
}));
vi.mock('@/renderer/utils/emitter', () => ({ emitter: { emit: mocks.emit } }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({ getConversationOrNull: async () => null }));
vi.mock('@/renderer/pages/team/groupChat/GroupTimeline', () => ({
  default: ({ items }: { items: Array<{ kind: string; id: string }> }) => {
    mocks.items = items;
    return null;
  },
}));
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
      useEffect(() => onMessages(conversationId, mocks.feeds[conversationId] ?? []), [conversationId, onMessages]);
      return null;
    },
  };
});
vi.mock('@/renderer/pages/team/groupChat/groupRound', async (original) => ({
  ...(await original<object>()),
  runGroupRound: mocks.run,
}));
vi.mock('@/renderer/pages/team/hooks/TeamTabsContext', () => ({
  useTeamTabs: () => ({
    assistants: [
      { slot_id: 's-codex', conversation_id: 'c-codex', assistant_name: 'Codex CLI', role: 'leader' },
      {
        slot_id: 's-claude',
        conversation_id: 'c-claude',
        assistant_name: 'Claude Code 2',
        role: 'teammate',
        context_reset: { supported: true, availability: 'ready' },
      },
    ],
    activeSlotId: 's-codex',
    statusMap: mocks.status,
    colorOf: () => 'red',
    switchTab: mocks.switchTab,
  }),
}));

import GroupChatPane from '@/renderer/pages/team/groupChat/GroupChatPane';
import { useGroupEdit } from '@/renderer/hooks/editResend/GroupEditContext';
import { GROUP_EDIT_HINT, GROUP_EDIT_RESET_INTRO } from '@/renderer/hooks/editResend/editedTurns';
import { setGroupChatEnabled } from '@/renderer/pages/team/groupChat/groupChatStore';

const text = (
  id: string,
  conversation_id: string,
  position: 'left' | 'right',
  content: string,
  created_at: number
) => ({
  id,
  msg_id: id,
  conversation_id,
  type: 'text',
  position,
  created_at,
  content: { content },
});

/** What the member's chat sees: the group's edit handler, as MessageText would get it. */
function EditProbe(): null {
  mocks.edit = useGroupEdit() as never;
  return null;
}

const asked = text('u-claude', 'c-claude', 'right', '1688 买的，你问下有没有能提供证书的', 1000);
const pane = () =>
  render(
    <GroupChatPane
      team={{ id: 'team-edit' } as never}
      renderMemberChat={(_assistant, group) => (
        <>
          {group.messageSlot}
          <EditProbe />
        </>
      )}
    />
  );

beforeEach(() => {
  mocks.status = new Map();
  mocks.feeds = {
    'c-codex': [
      text('u-codex', 'c-codex', 'right', 'first question', 500),
      text('a-codex', 'c-codex', 'left', 'first answer', 600),
    ],
    'c-claude': [
      asked,
      text('a-claude', 'c-claude', 'left', 'old answer', 1100),
      text('u-late', 'c-claude', 'right', 'later', 1200),
    ],
  };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

describe('edit and re-run inside a group chat', () => {
  it('re-sends to the same member through the Team API in place and hides the replaced rows (group chat off)', async () => {
    setGroupChatEnabled('team-edit', false);
    pane();
    await waitFor(() => expect(mocks.items.map((item) => item.id)).toContain('s-claude:u-claude'));

    await mocks.edit!({ message: asked, text: 'fixed question', files: [] });

    expect(mocks.sendToAgent).toHaveBeenCalledTimes(1);
    const [payload] = mocks.sendToAgent.mock.calls[0] as unknown as [
      { team_id: string; slot_id: string; input: string },
    ];
    expect(payload).toMatchObject({ team_id: 'team-edit', slot_id: 's-claude' });
    expect(stripWorkbarnContext(payload.input)).toBe('fixed question');
    expect(payload.input).toContain(GROUP_EDIT_RESET_INTRO);
    expect(mocks.sendToLeader).not.toHaveBeenCalled();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.switchTab).toHaveBeenCalledWith('s-claude');
    // The teammate's session is reset first, then it gets only what it had said with the user before the edit.
    expect(mocks.reset).toHaveBeenCalledWith({ team_id: 'team-edit', slot_id: 's-claude' });
    expect(mocks.reset.mock.invocationCallOrder[0]).toBeLessThan(mocks.sendToAgent.mock.invocationCallOrder[0]);
    expect(payload.input).toContain('your context was reset');
    expect(payload.input).not.toContain('old answer');
    expect(payload.input).not.toContain('User: later');
    // The edited message and everything after it are gone from the timeline; earlier rows stay.
    await waitFor(() => expect(mocks.items.map((item) => item.id)).toEqual(['s-codex:u-codex', 's-codex:a-codex']));
  });

  it('starts a new round led by the member the message went to when group chat is on', async () => {
    setGroupChatEnabled('team-edit', true);
    mocks.run.mockImplementation((input: { onHandedOff?: () => void }) => {
      input.onHandedOff?.();
      return Promise.resolve();
    });
    pane();
    await waitFor(() => expect(mocks.edit).toBeDefined());

    await mocks.edit!({ message: asked, text: 'fixed question', files: [] });

    expect(mocks.run).toHaveBeenCalledTimes(1);
    const [input, deps] = mocks.run.mock.calls[0] as [
      { host: { slotId: string }; others: Array<{ slotId: string }>; question: string },
      { context: (member: { slotId: string }) => string },
    ];
    expect(input.host.slotId).toBe('s-claude');
    expect(input.others.map((member) => member.slotId)).toEqual(['s-codex']);
    expect(input.question).toBe('fixed question');
    // Every member is told the earlier message was replaced and what came after it is void.
    expect(deps.context({ slotId: 's-codex' })).toContain(GROUP_EDIT_HINT);
    expect(deps.context({ slotId: 's-claude' })).toContain(GROUP_EDIT_HINT);
    expect(mocks.sendToAgent).not.toHaveBeenCalled();
  });

  it('sends to the leader through the leader endpoint', async () => {
    setGroupChatEnabled('team-edit', false);
    pane();
    await waitFor(() => expect(mocks.edit).toBeDefined());
    const leaderMessage = mocks.feeds['c-codex'][0] as typeof asked;

    await mocks.edit!({ message: leaderMessage, text: 'fixed', files: [] });

    expect(mocks.sendToLeader).toHaveBeenCalledTimes(1);
    expect(mocks.sendToAgent).not.toHaveBeenCalled();
    // The leader cannot be reset: it is told instead.
    expect(mocks.reset).not.toHaveBeenCalled();
    const [leaderPayload] = mocks.sendToLeader.mock.calls[0] as unknown as [{ input: string }];
    expect(leaderPayload.input).toContain(GROUP_EDIT_HINT);
  });

  it('hands the reset teammate its earlier turns with the user, without the replaced ones', async () => {
    setGroupChatEnabled('team-edit', false);
    mocks.feeds['c-claude'] = [
      text('u-first', 'c-claude', 'right', 'remember RED', 400),
      text('a-first', 'c-claude', 'left', 'OK-RED', 450),
      ...mocks.feeds['c-claude'],
    ];
    pane();
    await waitFor(() => expect(mocks.items.map((item) => item.id)).toContain('s-claude:u-claude'));

    await mocks.edit!({ message: asked, text: 'fixed question', files: [] });

    const [payload] = mocks.sendToAgent.mock.calls[0] as unknown as [{ input: string }];
    expect(payload.input).toContain('User: remember RED');
    expect(payload.input).toContain('Assistant: OK-RED');
    expect(payload.input).not.toContain('old answer');
  });

  it('still re-sends, with the notice, when the reset fails', async () => {
    setGroupChatEnabled('team-edit', false);
    mocks.reset.mockRejectedValueOnce(new Error('busy'));
    pane();
    await waitFor(() => expect(mocks.edit).toBeDefined());

    await mocks.edit!({ message: asked, text: 'fixed question', files: [] });

    const [payload] = mocks.sendToAgent.mock.calls[0] as unknown as [{ input: string }];
    expect(payload.input).toContain(GROUP_EDIT_HINT);
  });

  it('refuses while that member is still replying, and changes nothing', async () => {
    setGroupChatEnabled('team-edit', false);
    mocks.status = new Map([['s-claude', { status: 'active' }]]);
    pane();
    await waitFor(() => expect(mocks.items.length).toBe(5));

    await expect(mocks.edit!({ message: asked, text: 'fixed', files: [] })).rejects.toThrow(
      'messages.edit.memberBusy:Claude Code 2'
    );
    expect(mocks.sendToAgent).not.toHaveBeenCalled();
    expect(mocks.items.length).toBe(5);
  });

  it('reports a message that is not in the loaded timeline instead of copying the member', async () => {
    setGroupChatEnabled('team-edit', false);
    pane();
    await waitFor(() => expect(mocks.edit).toBeDefined());

    await expect(
      mocks.edit!({ message: text('gone', 'c-claude', 'right', 'x', 1), text: 'fixed', files: [] })
    ).rejects.toThrow('messages.edit.groupNotFound');
    expect(mocks.sendToAgent).not.toHaveBeenCalled();
  });
});
