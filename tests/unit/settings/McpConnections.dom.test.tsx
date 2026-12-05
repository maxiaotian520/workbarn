import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { IMcpServer } from '@/common/config/storage';

const hooks = vi.hoisted(() => ({
  getAgentMcpConfigs: vi.fn(),
  handleAddMcpServer: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'name' in options ? `${key}:${String(options.name)}` : key,
  }),
}));

vi.mock('@/renderer/components/base/TalkToButlerButton', () => ({ default: () => null }));
vi.mock('@/renderer/pages/settings/components/AddMcpServerModal', () => ({ default: () => null }));
vi.mock('@/renderer/pages/settings/ToolsSettings/McpServerItem', () => ({ default: () => null }));

vi.mock('@/renderer/hooks/mcp', () => ({
  useMcpConnection: () => ({ testingServers: {}, handleTestMcpConnection: vi.fn(), handleTestMcpConnections: vi.fn() }),
  useMcpModal: () => ({
    showMcpModal: false,
    editingMcpServer: undefined,
    deleteConfirmVisible: false,
    serverToDelete: undefined,
    showAddMcpModal: vi.fn(),
    showEditMcpModal: vi.fn(),
    hideMcpModal: vi.fn(),
    showDeleteConfirm: vi.fn(),
    hideDeleteConfirm: vi.fn(),
  }),
  useMcpServerCRUD: () => ({
    handleAddMcpServer: hooks.handleAddMcpServer,
    handleBatchImportMcpServers: vi.fn(),
    handleEditMcpServer: vi.fn(),
    handleDeleteMcpServer: vi.fn(),
  }),
  useMcpOAuth: () => ({
    oauthStatus: {},
    loggingIn: {},
    checkOAuthStatus: vi.fn(),
    markLoginRequired: vi.fn(),
    clearLoginRequired: vi.fn(),
    login: vi.fn(),
  }),
}));

vi.mock('@/common/adapter/ipcBridge', () => ({
  mcpService: { getAgentMcpConfigs: { invoke: hooks.getAgentMcpConfigs } },
  shell: { openExternal: { invoke: hooks.openExternal } },
}));

import McpConnections, { toCliConnections } from '@/renderer/pages/settings/ToolsSettings/McpConnections';
import {
  buildPresetTransport,
  matchPreset,
  MCP_PRESETS,
  presetCliCommands,
} from '@/renderer/pages/settings/ToolsSettings/McpConnections/presets';

const detected = (name: string, url: string, importable: boolean, reason?: string) =>
  ({
    id: `detected_${name}`,
    name,
    enabled: false,
    transport: { type: 'http', url },
    created_at: 0,
    updated_at: 0,
    original_json: '{}',
    importable,
    import_skip_reason: reason,
  }) as IMcpServer & { importable: boolean; import_skip_reason?: string };

const preset = (id: string) => MCP_PRESETS.find((item) => item.id === id)!;

const message = { success: vi.fn(), error: vi.fn() } as unknown as Parameters<typeof McpConnections>[0]['message'];

const renderPage = (servers: IMcpServer[] = []) =>
  render(
    <McpConnections
      message={message}
      mcpServers={servers}
      extensionMcpServers={[]}
      setMcpServers={vi.fn()}
      saveMcpServers={vi.fn(() => Promise.resolve())}
    />
  );

describe('MCP connection presets', () => {
  it('matches account connectors and CLI entries to presets by name or endpoint', () => {
    expect(matchPreset('claude.ai Figma', { type: 'http', url: 'https://mcp.figma.com/mcp' })?.id).toBe('figma');
    expect(matchPreset('my-docs', { type: 'http', url: 'https://mcp.context7.com/mcp' })?.id).toBe('context7');
    expect(matchPreset('unknown-server')).toBeUndefined();
  });

  it('builds token and folder transports from user input', () => {
    expect(buildPresetTransport(preset('github'), ' abc ')).toEqual({
      type: 'http',
      url: 'https://api.githubcopilot.com/mcp/',
      headers: { Authorization: 'Bearer abc' },
    });
    const folder = buildPresetTransport(preset('filesystem'), 'D:\\Work');
    expect(folder.type === 'stdio' && folder.args?.at(-1)).toBe('D:\\Work');
  });

  it('offers CLI registration commands only for publicly registrable account apps', () => {
    expect(presetCliCommands(preset('figma'))?.claude).toBe(
      'claude mcp add --transport http --scope user figma https://mcp.figma.com/mcp'
    );
    expect(presetCliCommands(preset('gmail'))).toBeNull();
  });
});

describe('toCliConnections', () => {
  it('hides plugin entries, skips names owned by Workbarn and maps statuses', () => {
    const { connections, pluginCount } = toCliConnections(
      [
        {
          source: 'claude',
          servers: [
            detected('claude.ai Figma', 'https://mcp.figma.com/mcp', true),
            detected('claude.ai Notion', 'https://mcp.notion.com/mcp', false, 'Needs authentication'),
            detected('plugin:design:slack', 'https://mcp.slack.com/mcp', false, 'Plugin-managed MCP'),
            detected('broken', 'https://example.com/mcp', false, 'Failed to connect'),
            detected('mine', 'https://example.com/own', true),
          ],
        },
      ],
      new Set(['mine'])
    );
    expect(pluginCount).toBe(1);
    expect(connections.map((c) => [c.name, c.viaAccount, c.status])).toEqual([
      ['Figma', true, 'connected'],
      ['Notion', true, 'attention'],
      ['broken', false, 'failed'],
    ]);
  });
});

describe('McpConnections gallery', () => {
  beforeEach(() => {
    hooks.getAgentMcpConfigs.mockResolvedValue([
      { source: 'claude', servers: [detected('claude.ai Figma', 'https://mcp.figma.com/mcp', true)] },
    ]);
    hooks.handleAddMcpServer.mockImplementation((draft: Omit<IMcpServer, 'id'>) =>
      Promise.resolve({ ...draft, id: 'new' })
    );
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows apps connected in Claude Code as connected and keeps them out of the available list', async () => {
    renderPage();
    const connected = screen.getByTestId('mcp-connected-grid');
    await waitFor(() => expect(within(connected).getByText('Figma')).toBeTruthy());
    expect(within(connected).getByText('mcp.connections.sourceAccount')).toBeTruthy();
    expect(screen.queryByTestId('mcp-preset-figma')).toBeNull();
    expect(screen.getByTestId('mcp-preset-notion')).toBeTruthy();
  });

  it('adds a no-credential preset to Workbarn in one click', async () => {
    renderPage();
    await waitFor(() => expect(hooks.getAgentMcpConfigs).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('mcp-preset-playwright'));
    fireEvent.click(await screen.findByTestId('mcp-preset-add'));
    await waitFor(() => expect(hooks.handleAddMcpServer).toHaveBeenCalledTimes(1));
    expect(hooks.handleAddMcpServer.mock.calls[0][0]).toMatchObject({
      name: 'playwright',
      enabled: true,
      transport: { type: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
    });
  });

  it('sends account apps to the Claude connector page instead of storing credentials', async () => {
    renderPage();
    await waitFor(() => expect(hooks.getAgentMcpConfigs).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('mcp-preset-notion'));
    fireEvent.click(await screen.findByText('mcp.connections.openClaudeConnectors'));
    expect(hooks.openExternal).toHaveBeenCalledWith('https://claude.ai/settings/connectors');
    expect(hooks.handleAddMcpServer).not.toHaveBeenCalled();
  });
});
