import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Assistant } from '@/common/types/agent/assistantTypes';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/common', () => ({ ipcBridge: { dialog: { showOpen: { invoke: vi.fn() } } } }));
vi.mock('@/renderer/hooks/agent/useManagedAgents', () => ({ useManagedAgentRuntimeCatalog: () => [] }));
vi.mock('@renderer/pages/guid/components/GuidModelSelector', () => ({
  default: () => <span data-testid='model-selector' />,
}));
vi.mock('@/renderer/components/chat/SpeechInputButton', () => ({ default: () => null }));
vi.mock('@/renderer/components/agent/AgentModeSelector', () => ({ default: () => null }));
// The member picker is the new-chat page's own; here it can pick Claude + Codex (Codex leads) or one member.
vi.mock('@/renderer/components/workspace/projectMembers/GuidTeamMembers', () => ({
  default: ({
    onTeamChange,
    onSingleMember,
  }: {
    onTeamChange: (team: unknown) => void;
    onSingleMember: (id: string) => void;
  }) => (
    <>
      <span
        data-testid='pick-two'
        onClick={() =>
          onTeamChange({
            members: [
              { selectionId: 's1', assistant: { id: 'claude', name: 'claude' } },
              { selectionId: 's2', assistant: { id: 'codex', name: 'codex' } },
            ],
            leaderSelectionId: 's2',
          })
        }
      />
      <span data-testid='pick-one' onClick={() => onSingleMember('codex')} />
    </>
  ),
}));

import AssistantStart, { type AssistantChoice } from '@renderer/pages/inbox/AssistantStart';

const agent = (id: string): Assistant =>
  ({ id, name: id, agent: { type: 'acp', acp_backend: id } }) as unknown as Assistant;
const agents = [agent('claude'), agent('codex')];

const renderStart = (props: Partial<React.ComponentProps<typeof AssistantStart>> = {}) => {
  const onStart = vi.fn<(choice: AssistantChoice) => void>();
  render(
    <AssistantStart
      agents={agents}
      hint='hint'
      quick={[]}
      placeholder='type'
      starting={false}
      onStart={onStart}
      {...props}
    />
  );
  return onStart;
};
const type = (text: string): void => {
  fireEvent.change(screen.getByTestId('inbox-ai-request'), { target: { value: text } });
  fireEvent.click(screen.getByTestId('inbox-ai-begin'));
};
const pickAuto = async (): Promise<void> => {
  fireEvent.click(screen.getByTestId('inbox-ai-agent').querySelector('.arco-select-view') as Element);
  fireEvent.click(await screen.findByText('conversation.auto.option'));
};

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('start composer modes', () => {
  it('offers neither Auto nor members unless the page asks for them', async () => {
    const onStart = renderStart();
    expect(screen.queryByTestId('assistant-start-members')).toBeNull();
    fireEvent.click(screen.getByTestId('inbox-ai-agent').querySelector('.arco-select-view') as Element);
    await screen.findAllByText('codex');
    expect(screen.queryByText('conversation.auto.option')).toBeNull();
    type('Hello');
    expect(onStart.mock.calls[0][0]).toMatchObject({ assistant: agents[0], request: 'Hello' });
    expect(onStart.mock.calls[0][0].auto).toBeUndefined();
  });

  it('Auto: hides the model and starts an Auto conversation', async () => {
    const onStart = renderStart({ withAuto: true });
    expect(screen.getByTestId('model-selector')).toBeTruthy();
    await pickAuto();
    await waitFor(() => expect(screen.queryByTestId('model-selector')).toBeNull());
    type('Polish my resume');
    expect(onStart).toHaveBeenCalledWith({
      assistant: agents[0],
      request: 'Polish my resume',
      files: [],
      auto: true,
    });
  });

  it('members: two or more start a group chat led by the chosen Leader; one member is simply the agent', async () => {
    const onStart = renderStart({ withAuto: true, withMembers: true });
    fireEvent.click(await screen.findByTestId('pick-two'));
    expect(screen.queryByTestId('inbox-ai-agent')).toBeNull();
    type('Review my resume together');
    const choice = onStart.mock.calls[0][0];
    expect(choice.assistant).toBe(agents[1]);
    expect(choice.team?.members).toHaveLength(2);
    expect(choice.auto).toBeUndefined();
  });

  it('picking one member chooses that agent and leaves Auto', async () => {
    const onStart = renderStart({ withAuto: true, withMembers: true });
    await pickAuto();
    fireEvent.click(await screen.findByTestId('pick-one'));
    type('Hi');
    expect(onStart.mock.calls[0][0]).toMatchObject({ assistant: agents[1] });
    expect(onStart.mock.calls[0][0].auto).toBeUndefined();
  });
});
