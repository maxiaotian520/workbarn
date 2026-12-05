import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

const mocks = vi.hoisted(() => ({ create: vi.fn(), request: vi.fn(), agents: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('@/common', () => ({
  ipcBridge: {
    acpConversation: { createCustomAgent: { invoke: mocks.create }, deleteCustomAgent: { invoke: vi.fn() } },
  },
}));
vi.mock('@/renderer/utils/model/agentTypes', () => ({
  MANAGED_AGENTS_SWR_KEY: 'managed-agents',
  fetchManagedAgents: mocks.agents,
}));
import { Message } from '@arco-design/web-react';
import CliAccountsSection from '@/renderer/pages/settings/Workbarn/UpdateCenter/CliAccountsSection';

const renderSection = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <CliAccountsSection
        engine='claude'
        title='Claude Code'
        refreshKey={0}
        renderUsage={(usage, title, actions) => (
          <div>
            <span data-testid='usage-title'>{title}</span>
            <span data-testid='usage-email'>{usage.email}</span>
            {actions}
          </div>
        )}
      />
    </SWRConfig>
  );

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('extra accounts on the usage page', () => {
  it('asks the CLI again once per refresh; the reads after it only pick up what is known', async () => {
    mocks.agents.mockResolvedValue([
      {
        id: 'acc2',
        name: 'Claude Code 2',
        backend: 'claude',
        agent_source: 'custom',
        enabled: true,
        env: [{ name: 'CLAUDE_CONFIG_DIR', value: 'D:/acc/claude-2' }],
      },
    ]);
    mocks.request.mockResolvedValue({ engine: 'claude', loggedIn: true, email: 'two@example.com', windows: [] });
    window.workbarnAPI = { request: mocks.request };
    const cache = new Map();
    const view = (refreshKey: number): React.ReactElement => (
      <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>
        <CliAccountsSection
          engine='claude'
          title='Claude Code'
          refreshKey={refreshKey}
          pollMs={40}
          renderUsage={(usage) => <span data-testid='usage-email'>{usage.email}</span>}
        />
      </SWRConfig>
    );
    const forced = (): boolean[] =>
      mocks.request.mock.calls.filter(([action]) => action === 'accountUsage').map(([, payload]) => payload.force);
    const { rerender } = render(view(0));
    await waitFor(() => expect(screen.getByTestId('usage-email').textContent).toBe('two@example.com'));
    await waitFor(() => expect(forced().length).toBeGreaterThan(1));
    expect(forced()).not.toContain(true);

    rerender(view(1));
    // The last numbers stay on screen while the CLI is asked.
    expect(screen.getByTestId('usage-email').textContent).toBe('two@example.com');
    await waitFor(() => expect(forced()).toContain(true));
    const asked = forced().length;
    await waitFor(() => expect(forced().length).toBeGreaterThan(asked + 1));
    expect(forced().filter(Boolean)).toHaveLength(1);
  });

  it('adds "Claude Code 2" as a native claude agent with its own folder, then opens the login', async () => {
    vi.spyOn(Message, 'info').mockImplementation(() => () => {});
    mocks.agents.mockResolvedValue([
      { id: 'claude', name: 'Claude Code', backend: 'claude', agent_source: 'builtin', enabled: true },
    ]);
    mocks.request.mockImplementation(async (action: string) =>
      action === 'accountPrepare' ? { dir: 'D:/state/accounts/claude-x', envName: 'CLAUDE_CONFIG_DIR' } : { ok: true }
    );
    window.workbarnAPI = { request: mocks.request };
    mocks.create.mockResolvedValue({ id: 'acc2' });
    renderSection();
    fireEvent.click(screen.getByTestId('account-add-claude'));
    expect((screen.getByTestId('account-name') as HTMLInputElement).value).toBe('Claude Code 2');
    fireEvent.click(screen.getByRole('button', { name: 'update.workbarn.accountAddConfirm' }));
    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('accountLogin', {
        engine: 'claude',
        dir: 'D:/state/accounts/claude-x',
      })
    );
    // The rules file is not shared unless the user ticks the box.
    expect(mocks.request).toHaveBeenCalledWith('accountPrepare', { engine: 'claude', shareInstructions: false });
    expect(mocks.create).toHaveBeenCalledWith({
      name: 'Claude Code 2',
      command: 'claude',
      env: [{ name: 'CLAUDE_CONFIG_DIR', value: 'D:/state/accounts/claude-x' }],
      advanced: { native_backend: 'claude' },
    });
  });

  it('cleans up the new folder when the agent cannot be created', async () => {
    const error = vi.spyOn(Message, 'error').mockImplementation(() => () => {});
    mocks.agents.mockResolvedValue([]);
    mocks.request.mockImplementation(async (action: string) =>
      action === 'accountPrepare' ? { dir: 'D:/state/accounts/claude-y', envName: 'CLAUDE_CONFIG_DIR' } : { ok: true }
    );
    window.workbarnAPI = { request: mocks.request };
    mocks.create.mockRejectedValue(new Error('core down'));
    renderSection();
    fireEvent.click(screen.getByTestId('account-add-claude'));
    fireEvent.click(screen.getByRole('button', { name: 'update.workbarn.accountAddConfirm' }));
    await waitFor(() => expect(error).toHaveBeenCalled());
    expect(mocks.request).toHaveBeenCalledWith('accountRemove', { dir: 'D:/state/accounts/claude-y' });
    expect(mocks.request).not.toHaveBeenCalledWith('accountLogin', expect.anything());
  });

  it('shows each extra account with its own usage', async () => {
    mocks.agents.mockResolvedValue([
      {
        id: 'acc2',
        name: 'Claude Code 2',
        backend: 'claude',
        agent_source: 'custom',
        enabled: true,
        env: [{ name: 'CLAUDE_CONFIG_DIR', value: 'D:/state/accounts/claude-2' }],
      },
    ]);
    mocks.request.mockResolvedValue({ engine: 'claude', loggedIn: true, email: 'two@example.com', windows: [] });
    window.workbarnAPI = { request: mocks.request };
    renderSection();
    await waitFor(() => expect(screen.getByTestId('usage-email').textContent).toBe('two@example.com'));
    expect(screen.getByTestId('usage-title').textContent).toBe('Claude Code 2');
    expect(mocks.request).toHaveBeenCalledWith('accountUsage', {
      engine: 'claude',
      dir: 'D:/state/accounts/claude-2',
      force: false,
    });
  });
});
