import React from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, renderHook, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SWRConfig } from 'swr';
const mocks = vi.hoisted(() => ({ catalog: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/renderer/hooks/agent/useManagedAgents', () => ({ useManagedAgentRuntimeCatalog: mocks.catalog }));
vi.mock('@renderer/hooks/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
// Member picking is covered by projectTeamFlow.dom.test.tsx; these cases only need the plain dialog.
vi.mock('@/renderer/components/workspace/projectMembers/ProjectMemberPicker', () => ({ default: () => null }));
vi.mock('@/common/config/configService', () => ({
  configService: { get: () => undefined, set: () => Promise.resolve(), whenReady: () => Promise.resolve() },
}));
const assistants = [
  {
    id: 'cli',
    agent_id: 'agent-cli',
    agent: { type: 'acp', source: 'builtin', acp_backend: 'codex' },
    source: 'generated',
    name: 'Codex',
    enabled: true,
    models: [],
  },
];
vi.mock('@/renderer/pages/guid/hooks/useCustomAgentsLoader', () => ({ useCustomAgentsLoader: () => ({ assistants }) }));
import { useGuidAssistantSelection } from '@/renderer/pages/guid/hooks/useGuidAssistantSelection';
import ExecutionControls from '@/renderer/pages/settings/Workbarn/SelfImprovementPage/ExecutionControls';
import ProjectCreateModal from '@/renderer/components/workspace/ProjectCreateModal';
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete window.workbarnAPI;
});
describe('project and execution controls', () => {
  it('recovers from malformed runtime catalogs and retains a typed model', () => {
    mocks.catalog.mockReturnValue([{ backend: 'claude', agent_source: 'builtin', available_models: 'bad json' }]);
    render(<ExecutionControls engine='claude' value={{ model: 'my-custom-model' }} onChange={vi.fn()} />);
    expect(screen.getByText('my-custom-model')).toBeTruthy();
  });
  it('limits effort choices to the selected model capabilities', async () => {
    mocks.catalog.mockReturnValue([
      {
        backend: 'claude',
        agent_source: 'builtin',
        available_models: { available_models: [{ id: 'small', label: 'small', reasoning_efforts: ['low', 'medium'] }] },
      },
    ]);
    render(<ExecutionControls engine='claude' value={{ model: 'small' }} onChange={vi.fn()} />);
    fireEvent.click(screen.getByTestId('improvement-effort'));
    await waitFor(() => expect(screen.getByText('medium')).toBeTruthy());
    expect(screen.queryByText('max')).toBeNull();
  });
  it('offers every Codex CLI model before the runtime catalog loads', async () => {
    mocks.catalog.mockReturnValue([]);
    render(<ExecutionControls engine='codex' value={{}} onChange={vi.fn()} />);
    fireEvent.click(screen.getByTestId('improvement-model'));
    for (const label of [
      'GPT-6.1-Sol',
      'GPT-6-Astra',
      'GPT-6-Sol',
      'GPT-6-Luna',
      'GPT-5.6-Sol',
      'GPT-5.6-Terra',
      'GPT-5.6-Luna',
    ]) {
      await waitFor(() => expect(screen.getByText(label)).toBeTruthy());
    }
  });
  it('merges live Codex catalog models with the CLI list without duplicates', async () => {
    mocks.catalog.mockReturnValue([
      {
        backend: 'codex',
        agent_source: 'builtin',
        available_models: {
          available_models: [
            { id: 'gpt-6.1-sol', label: 'Live 6.1' },
            { id: 'gpt-7-preview', label: 'GPT-7 Preview' },
          ],
        },
      },
    ]);
    render(<ExecutionControls engine='codex' value={{}} onChange={vi.fn()} />);
    fireEvent.click(screen.getByTestId('improvement-model'));
    await waitFor(() => expect(screen.getByText('GPT-7 Preview')).toBeTruthy());
    expect(screen.getByText('Live 6.1')).toBeTruthy();
    expect(screen.queryByText('GPT-6.1-Sol')).toBeNull();
    expect(screen.getByText('GPT-6-Astra')).toBeTruthy();
  });
  it('uses CLI-listed efforts for Codex models missing from the catalog', async () => {
    mocks.catalog.mockReturnValue([]);
    render(<ExecutionControls engine='codex' value={{ model: 'gpt-6-luna' }} onChange={vi.fn()} />);
    fireEvent.click(screen.getByTestId('improvement-effort'));
    await waitFor(() => expect(screen.getByText('max')).toBeTruthy());
    expect(screen.queryByText('ultra')).toBeNull();
    expect(screen.queryByText('minimal')).toBeNull();
  });
  it('creates no project when the dialog is cancelled', () => {
    const request = vi.fn();
    window.workbarnAPI = { request };
    const close = vi.fn();
    render(
      <MemoryRouter>
        <SWRConfig value={{ provider: () => new Map() }}>
          <ProjectCreateModal visible onClose={close} />
        </SWRConfig>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByText('common.cancel'));
    expect(request).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });
  it('sends the selected new folder name through the application bridge', async () => {
    const request = vi.fn().mockResolvedValue({ id: 'one', workspace: 'D:/Projects/MyProject', name: 'MyProject' });
    window.workbarnAPI = { request };
    render(
      <MemoryRouter>
        <SWRConfig value={{ provider: () => new Map() }}>
          <ProjectCreateModal visible onClose={vi.fn()} />
        </SWRConfig>
      </MemoryRouter>
    );
    fireEvent.change(screen.getByTestId('new-project-name'), { target: { value: 'MyProject' } });
    fireEvent.click(screen.getByText('common.create'));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('projectCreate', {
        mode: 'new',
        name: 'MyProject',
        root: '',
        members: [],
      })
    );
  });
  it('turns the Code rules on for the project when the box is ticked', async () => {
    const request = vi.fn().mockResolvedValue({ id: 'one', workspace: 'D:/Projects/Engine', name: 'Engine' });
    window.workbarnAPI = { request };
    render(
      <MemoryRouter>
        <SWRConfig value={{ provider: () => new Map() }}>
          <ProjectCreateModal visible onClose={vi.fn()} />
        </SWRConfig>
      </MemoryRouter>
    );
    fireEvent.change(screen.getByTestId('new-project-name'), { target: { value: 'Engine' } });
    const box = screen.getByTestId('new-project-code-rules').querySelector('input');
    expect(box).toBeTruthy();
    fireEvent.click(box as HTMLInputElement);
    fireEvent.click(screen.getByText('common.create'));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('projectCreate', {
        mode: 'new',
        name: 'Engine',
        root: '',
        members: [],
        code: true,
      })
    );
  });
});

describe('requested chat execution settings', () => {
  it('keeps an explicit effort before a fresh CLI has returned a catalog', async () => {
    mocks.catalog.mockReturnValue([]);
    const { result } = renderHook(() =>
      useGuidAssistantSelection({
        preselectAssistantId: 'cli',
        initialExecution: { assistantId: 'cli', model: 'gpt-5.6-sol', effort: 'high' },
      })
    );
    await waitFor(() => expect(result.current.selectedThoughtLevelValue).toBe('high'));
    expect(result.current.selectedAcpModel).toBe('gpt-5.6-sol');
  });
  it('does not turn Default effort into the first or last catalog effort', async () => {
    mocks.catalog.mockReturnValue([
      {
        id: 'agent-cli',
        config_options: [
          {
            id: 'reasoning_effort',
            category: 'thought_level',
            type: 'select',
            currentValue: 'max',
            options: [
              { value: 'low', label: 'low' },
              { value: 'max', label: 'max' },
            ],
          },
        ],
      },
    ]);
    const { result } = renderHook(() =>
      useGuidAssistantSelection({ preselectAssistantId: 'cli', initialExecution: { assistantId: 'cli' } })
    );
    await waitFor(() => expect(result.current.selectedAssistantId).toBe('cli'));
    expect(result.current.selectedThoughtLevelValue).toBe('');
  });
});
