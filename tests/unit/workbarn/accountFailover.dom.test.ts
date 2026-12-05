import { act, render, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  messages: vi.fn(),
  managed: vi.fn(),
  listener: null as null | ((message: { conversation_id: string; type: string; data: unknown }) => void),
  info: vi.fn(),
  warning: vi.fn(),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    database: { getConversationMessages: { invoke: mocks.messages } },
    acpConversation: {
      getManagedAgents: { invoke: mocks.managed },
      responseStream: {
        on: (listener: typeof mocks.listener) => {
          mocks.listener = listener;
          return () => {
            mocks.listener = null;
          };
        },
      },
    },
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, values?: { name?: string }) => `${key}${values?.name ?? ''}` }),
}));
vi.mock('@arco-design/web-react', () => ({
  Message: { info: mocks.info, warning: mocks.warning, error: vi.fn() },
}));
import AccountFailover, {
  failoverTarget,
  latestRequest,
} from '@/renderer/components/workspace/cliAccounts/AccountFailover';
import type { AgentThread } from '@/renderer/components/agentThread/useAgentThread';

const text = (id: string, position: 'left' | 'right', content: string, created_at: number) => ({
  id,
  type: 'text',
  position,
  created_at,
  content: { content },
});
const part = (id: string, agentId: string, backend = 'claude') =>
  ({ id, name: id, backend, conversation: { id, extra: { agent_id: agentId, backend } } }) as never;
const accounts = [
  { agentId: 'claude', engine: 'claude' as const, name: 'Claude Code', dir: null },
  { agentId: 'acc2', engine: 'claude' as const, name: 'Claude Code 2', dir: 'D:/acc/2' },
  { agentId: 'codex', engine: 'codex' as const, name: 'Codex', dir: null },
];
const agents = [
  { id: 'bare:claude', agent_id: 'claude' },
  { id: 'bare:acc2', agent_id: 'acc2' },
  { id: 'bare:codex', agent_id: 'codex' },
] as never[];
const managed = [
  { id: 'claude', name: 'Claude Code', backend: 'claude', agent_source: 'builtin', enabled: true },
  {
    id: 'acc2',
    name: 'Claude Code 2',
    backend: 'claude',
    agent_source: 'custom',
    enabled: true,
    env: [{ name: 'CLAUDE_CONFIG_DIR', value: 'D:/acc/2' }],
  },
];
const weekly = "You've hit your weekly limit · resets Nov 16, 4am (America/Los_Angeles)";

afterEach(() => {
  vi.clearAllMocks();
  mocks.listener = null;
});

describe('choosing the next login of the same CLI', () => {
  it('picks a login of the same CLI that this conversation has not used yet', () => {
    expect(failoverTarget({ parts: [part('p1', 'claude')], accounts, agents })).toMatchObject({
      account: { name: 'Claude Code 2' },
      agent: { id: 'bare:acc2' },
    });
    // Both Claude logins were used in this conversation: nothing left (Codex is another CLI).
    expect(failoverTarget({ parts: [part('p1', 'claude'), part('p2', 'acc2')], accounts, agents })).toBeUndefined();
    expect(failoverTarget({ parts: [part('p1', 'x', 'gemini')], accounts, agents })).toBeUndefined();
  });

  it('re-sends the latest request, without Workbarn hidden context', () => {
    expect(
      latestRequest([
        text('m3', 'left', weekly, 3),
        text(
          'm2',
          'right',
          'Now fix it\n\n<!--workbarn-project-memory:v1-->\nmemory\n<!--/workbarn-project-memory:v1-->',
          2
        ),
        text('m1', 'right', 'Why does login fail?', 1),
      ] as never)
    ).toBe('Now fix it');
  });
});

describe('AccountFailover', () => {
  it('continues the same conversation on the next login when the answering one runs out of usage', async () => {
    mocks.managed.mockResolvedValue(managed);
    mocks.messages.mockResolvedValue({
      items: [text('m1', 'right', 'Fix the login', 1), text('m2', 'left', weekly, 2)],
    });
    const handOffTo = vi.fn().mockResolvedValue(undefined);
    const parts = [part('root', 'claude')];
    const thread = { parts, last: parts[0], agents, handOffTo } as unknown as AgentThread;
    render(React.createElement(AccountFailover, { thread }));
    await waitFor(() => expect(mocks.listener).not.toBeNull());

    // Another conversation's error and an ordinary error change nothing.
    act(() => mocks.listener!({ conversation_id: 'other', type: 'error', data: weekly }));
    act(() => mocks.listener!({ conversation_id: 'root', type: 'error', data: { message: 'connection reset' } }));
    expect(handOffTo).not.toHaveBeenCalled();

    act(() => mocks.listener!({ conversation_id: 'root', type: 'error', data: { message: weekly } }));
    act(() => mocks.listener!({ conversation_id: 'root', type: 'tips', data: { type: 'error', content: weekly } }));
    await waitFor(() => expect(mocks.info).toHaveBeenCalledWith('update.workbarn.accountSwitchedClaude Code 2'));
    expect(handOffTo).toHaveBeenCalledTimes(1);
    expect(handOffTo).toHaveBeenCalledWith(expect.objectContaining({ id: 'bare:acc2' }), {
      input: 'Fix the login',
      files: [],
    });
  });

  it('says so when every login of the CLI was already used', async () => {
    mocks.managed.mockResolvedValue(managed);
    const handOffTo = vi.fn();
    const parts = [part('root', 'claude'), part('p2', 'acc2')];
    const thread = { parts, last: parts[1], agents, handOffTo } as unknown as AgentThread;
    render(React.createElement(AccountFailover, { thread }));
    await waitFor(() => expect(mocks.listener).not.toBeNull());
    act(() => mocks.listener!({ conversation_id: 'p2', type: 'error', data: weekly }));
    expect(mocks.warning).toHaveBeenCalledWith('update.workbarn.accountAllExhausted');
    expect(handOffTo).not.toHaveBeenCalled();
  });
});
