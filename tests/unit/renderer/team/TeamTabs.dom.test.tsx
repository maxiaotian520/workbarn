import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamAssistant } from '@/common/types/team/teamTypes';

vi.mock('@/renderer/pages/team/components/AgentStatusBadge', () => ({
  default: ({ testId }: { testId: string }) => <span data-testid={testId} />,
}));

vi.mock('@/renderer/pages/team/components/TeamAgentIdentity', () => ({
  default: ({ assistant_name, nameTestId }: { assistant_name: string; nameTestId?: string }) => (
    <span data-testid={nameTestId}>{assistant_name}</span>
  ),
}));

vi.mock('@/renderer/pages/team/components/memberPicker/TeamAddMemberPopover', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import TeamTabs from '@/renderer/pages/team/components/TeamTabs';
import { TeamTabsProvider } from '@/renderer/pages/team/hooks/TeamTabsContext';
import { muteForQuota, readMutedSlots } from '@/renderer/pages/team/groupChat/groupChatStore';

const renameAssistantMock = vi.fn();

const assistants: TeamAssistant[] = [
  {
    slot_id: 'lead-slot',
    conversation_id: 'lead-conv',
    role: 'leader',
    assistant_backend: 'claude',
    assistant_name: 'Lead',
    status: 'idle',
  },
  {
    slot_id: 'worker-slot',
    conversation_id: 'worker-conv',
    role: 'teammate',
    assistant_backend: 'claude',
    assistant_name: 'Worker',
    status: 'idle',
  },
];

const renderTabs = (warmingUp: boolean) =>
  render(
    <TeamTabsProvider
      assistants={assistants}
      statusMap={new Map()}
      defaultActiveSlotId='lead-slot'
      team_id='team-1'
      renameAssistant={renameAssistantMock}
    >
      <TeamTabs warmingUp={warmingUp} />
    </TeamTabsProvider>
  );

describe('TeamTabs', () => {
  beforeEach(() => {
    renameAssistantMock.mockReset();
    localStorage.clear();
  });

  it('does not allow tab rename while the team is still warming up', () => {
    renderTabs(true);

    fireEvent.doubleClick(screen.getByTestId('team-tab-worker-slot'));

    expect(screen.queryByTestId('team-tab-edit-worker-slot')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('Worker')).not.toBeInTheDocument();
    expect(renameAssistantMock).not.toHaveBeenCalled();
  });

  it('allows member ops once warmup has ended (ready or failed)', () => {
    renderTabs(false);

    // hover reveals the rename affordance and double-click enters edit mode
    fireEvent.mouseEnter(screen.getByTestId('team-tab-worker-slot'));
    fireEvent.doubleClick(screen.getByTestId('team-tab-worker-slot'));

    expect(screen.getByDisplayValue('Worker')).toBeInTheDocument();
  });

  it('reveals a drag handle on teammate hover but never on the leader', () => {
    renderTabs(false);

    fireEvent.mouseEnter(screen.getByTestId('team-tab-worker-slot'));
    expect(screen.getByTestId('team-tab-drag-worker-slot')).toBeInTheDocument();

    fireEvent.mouseEnter(screen.getByTestId('team-tab-lead-slot'));
    expect(screen.queryByTestId('team-tab-drag-lead-slot')).not.toBeInTheDocument();
  });

  it('does not switch tabs when the drag handle is clicked', () => {
    renderTabs(false);

    // Active tab starts as the leader
    expect(screen.getByTestId('team-tab-lead-slot')).toHaveAttribute('data-active', 'true');

    fireEvent.mouseEnter(screen.getByTestId('team-tab-worker-slot'));
    fireEvent.click(screen.getByTestId('team-tab-drag-worker-slot'));

    expect(screen.getByTestId('team-tab-lead-slot')).toHaveAttribute('data-active', 'true');
    expect(screen.getByTestId('team-tab-worker-slot')).toHaveAttribute('data-active', 'false');
  });

  it('lets any teammate be made Leader, but offers no Leader button on the Leader itself', () => {
    const setLeader = vi.fn();
    render(
      <TeamTabsProvider
        assistants={assistants}
        statusMap={new Map()}
        defaultActiveSlotId='lead-slot'
        team_id='team-1'
        setLeader={setLeader}
      >
        <TeamTabs />
      </TeamTabsProvider>
    );

    fireEvent.mouseEnter(screen.getByTestId('team-tab-lead-slot'));
    expect(screen.queryByTestId('team-tab-set-leader-lead-slot')).not.toBeInTheDocument();

    fireEvent.mouseEnter(screen.getByTestId('team-tab-worker-slot'));
    fireEvent.click(screen.getByTestId('team-tab-set-leader-worker-slot'));
    expect(setLeader).toHaveBeenCalledWith('worker-slot');
    // Choosing the Leader does not switch the open tab.
    expect(screen.getByTestId('team-tab-lead-slot')).toHaveAttribute('data-active', 'true');
  });

  it('puts the new Leader first once the roster changes, and collapses the row at one member', () => {
    const swapped: TeamAssistant[] = [
      { ...assistants[0], role: 'teammate' },
      { ...assistants[1], role: 'leader' },
    ];
    const { rerender } = render(
      <TeamTabsProvider assistants={swapped} statusMap={new Map()} defaultActiveSlotId='lead-slot' team_id='team-1'>
        <TeamTabs />
      </TeamTabsProvider>
    );
    const order = screen.getAllByTestId(/^team-tab-(lead|worker)-slot$/).map((tab) => tab.dataset.testid);
    expect(order).toEqual(['team-tab-worker-slot', 'team-tab-lead-slot']);

    rerender(
      <TeamTabsProvider
        assistants={[swapped[1]]}
        statusMap={new Map()}
        defaultActiveSlotId='worker-slot'
        team_id='team-1'
      >
        <TeamTabs />
      </TeamTabsProvider>
    );
    expect(screen.queryByTestId('team-tab-bar')).not.toBeInTheDocument();
  });

  it('mutes any member, the Leader too, and unmutes it again', () => {
    renderTabs(false);
    fireEvent.mouseEnter(screen.getByTestId('team-tab-lead-slot'));
    fireEvent.click(screen.getByTestId('team-tab-mute-lead-slot'));
    expect(readMutedSlots('team-1')).toEqual(['lead-slot']);
    expect(screen.getByTestId('team-tab-lead-slot').getAttribute('data-muted')).toBe('true');
    expect(screen.getByTestId('team-tab-muted-lead-slot')).toBeTruthy();
    fireEvent.click(screen.getByTestId('team-tab-mute-lead-slot'));
    expect(readMutedSlots('team-1')).toEqual([]);
    expect(screen.getByTestId('team-tab-lead-slot').getAttribute('data-muted')).toBe('false');
  });

  it('says why a member that ran out of usage was muted', () => {
    renderTabs(false);
    act(() => {
      muteForQuota('team-1', 'lead-slot', 'notice-1');
    });
    expect(screen.getByTestId('team-tab-muted-lead-slot').getAttribute('title')).toBe('team.mute.quotaHint');
  });
});
