import React from 'react';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { TChatConversation } from '@/common/config/storage';
import ChatConversation from '@/renderer/pages/conversation/components/ChatConversation';
import type { AgentThread } from '@/renderer/components/agentThread/useAgentThread';

vi.mock('@/renderer/pages/conversation/components/ChatLayout', () => ({
  default: ({ headerExtra }: { headerExtra?: React.ReactNode }) => <div>{headerExtra}</div>,
}));
vi.mock('@/renderer/pages/conversation/platforms/acp/AcpChat', () => ({ default: () => null }));
vi.mock('@/renderer/components/agent/AcpModelSelector', () => ({
  default: () => <div data-testid='model-selector' />,
}));
vi.mock('@/renderer/components/agent/AcpRuntimeRestartButton', () => ({
  default: () => <div data-testid='restart' />,
}));
vi.mock('@/renderer/components/workspace/projectMembers/ConversationTeamButton', () => ({
  default: ({ conversation, current }: { conversation: TChatConversation; current?: TChatConversation }) => (
    <div data-testid='add-members'>{`${conversation.id}/${current?.id}`}</div>
  ),
}));
vi.mock('@/renderer/components/workspace/cliAccounts/AccountFailover', () => ({ default: () => null }));
vi.mock('@/renderer/components/agentThread/AgentSwitch', () => ({
  default: ({ value }: { value?: string }) => <div data-testid='agent-switch'>{value}</div>,
}));
vi.mock('@/renderer/components/agentThread/AutoReasonTag', () => ({ default: () => null }));
vi.mock('@/renderer/pages/conversation/components/ChatSlider.tsx', () => ({ default: () => null }));
vi.mock('@/renderer/pages/cron', () => ({ CronJobManager: () => null }));
vi.mock('@/renderer/hooks/agent/usePresetAssistantInfo', () => ({
  resolveAssistantConfigId: () => undefined,
  usePresetAssistantInfo: () => ({ info: undefined, isLoading: false }),
}));
vi.mock('@/renderer/hooks/context/LayoutContext', () => ({ useLayoutContext: () => ({ isMobile: false }) }));

const part = (id: string, type: string, backend: string): TChatConversation =>
  ({
    id,
    name: 'Cards',
    type,
    extra: { workspace: '/tmp/cards', backend },
    status: 'finished',
    created_at: 1,
    modified_at: 1,
  }) as TChatConversation;

/** A conversation that started with Codex and was handed to another agent, which answers now. */
const switchedTo = (type: string, backend: string): { root: TChatConversation; thread: AgentThread } => {
  const root = part('root', 'acp', 'codex');
  const parts = [root, part('newest', type, backend)].map((conversation) => ({
    id: conversation.id,
    name: conversation.name,
    backend: String((conversation.extra as { backend?: string }).backend),
    conversation,
  }));
  const agents = [{ id: 'codex' }, { id: backend }];
  return { root, thread: { parts, last: parts[1], agents, current: agents[1] } as unknown as AgentThread };
};

describe('the tools in the chat header', () => {
  beforeEach(() => {
    vi.stubGlobal('workbarnAPI', {});
  });

  it.each([
    ['acp', 'claude'],
    ['antigravity', 'antigravity'],
  ])('offers switching, members and restart while a %s agent answers', (type, backend) => {
    const { root, thread } = switchedTo(type, backend);
    render(<ChatConversation conversation={root} thread={thread} />);
    expect(screen.getByTestId('agent-switch')).toHaveTextContent(backend);
    expect(screen.getByTestId('add-members')).toHaveTextContent('root/newest');
    expect(screen.getByTestId('restart')).toBeInTheDocument();
    expect(screen.getByTestId('model-selector')).toBeInTheDocument();
  });

  it('offers none of them on an old read-only conversation', () => {
    render(<ChatConversation conversation={part('old', 'gemini', 'gemini')} />);
    for (const id of ['agent-switch', 'add-members', 'restart']) expect(screen.queryByTestId(id)).toBeNull();
  });
});
