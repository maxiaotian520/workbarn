import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
const mocks = vi.hoisted(() => ({
  refresh: vi.fn().mockResolvedValue([]),
  agents: vi.fn(),
  overrides: vi.fn(),
  save: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/common/adapter/ipcBridge', () => ({
  acpConversation: {
    getManagedAgents: { invoke: mocks.agents },
    getAgentOverrides: { invoke: mocks.overrides },
    setAgentOverrides: { invoke: mocks.save },
  },
}));
vi.mock('@/common/config/configService', () => ({ configService: { whenReady: () => Promise.resolve() } }));
vi.mock('@/renderer/hooks/agent/useManagedAgents', () => ({ refreshManagedAgentCatalogAndAssistants: mocks.refresh }));
import NativeBootstrap from '@/renderer/pages/settings/Workbarn/NativeBootstrap';
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete window.workbarnAPI;
});
describe('native desktop agent initialization', () => {
  it('refreshes assistant pickers after changing Claude configuration even when Codex is already configured', async () => {
    window.workbarnAPI = {
      request: vi.fn().mockResolvedValue({
        command: 'D:/platform/runtime/codex-memory.exe',
        original: 'D:/original/codex.exe',
        model: 'gpt-5.6-sol',
      }),
    };
    mocks.agents.mockResolvedValue([
      { id: 'claude', backend: 'claude', name: 'Claude Code', agent_source: 'builtin' },
      { id: 'codex', backend: 'codex', name: 'Codex CLI', agent_source: 'builtin' },
    ]);
    mocks.overrides.mockImplementation(async ({ id }: { id: string }) => ({
      command_override: id === 'codex' ? 'D:/platform/runtime/codex-memory.exe' : null,
      env_override: [],
    }));
    render(<NativeBootstrap />);
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledOnce());
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'claude', env_override: [{ name: 'CLAUDE_CODE_DISABLE_AUTO_MEMORY', value: '1' }] })
    );
    expect(mocks.save).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'codex' }));
  });
});
