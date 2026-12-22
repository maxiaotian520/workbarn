import React from 'react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SWRConfig } from 'swr';
import { Message } from '@arco-design/web-react';
import type { CliUpdateState, CliUsageState, PlatformState } from '@/common/platformTypes';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/renderer/pages/settings/components/SettingsPageWrapper', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
import UpdateCenter from '@/renderer/pages/settings/Workbarn/UpdateCenter';
import UsageSettings from '@/renderer/pages/settings/Workbarn/UpdateCenter/UsageSettings';

const state = (codexModel?: string): PlatformState => ({
  revision: 1,
  settings: {
    enabled: true,
    weekday: 1,
    time: '10:00',
    timezone: 'America/Los_Angeles',
    engine: 'codex',
    analyseAutomatically: false,
    codexModel,
  },
  sources: [],
  features: [],
  runs: [],
  lastCheck: null,
  nextCheck: '2026-10-19T17:00:00.000Z',
  busy: null,
  progress: '',
  scheduler: { installed: true, error: null },
  currentRelease: null,
  previousRelease: null,
});

const target = (engine: 'claude' | 'codex', models: CliUpdateState['targets']['codex']['models'] = []) => ({
  engine,
  path: 'D:/cli/' + engine + '.exe',
  current: '1.0.0',
  latest: '1.0.1',
  models,
  status: 'available' as const,
  error: null,
  checkedAt: null,
  history: [],
});
const cliState = (models: CliUpdateState['targets']['codex']['models'] = []): CliUpdateState => ({
  autoUpdate: true,
  running: false,
  lastCheck: null,
  nextCheck: null,
  targets: { claude: target('claude'), codex: target('codex', models) },
});

const renderCenter = async (
  codexModel?: string,
  cli: CliUpdateState = cliState()
): Promise<ReturnType<typeof vi.fn>> => {
  const request = vi.fn(async (action: string, payload?: Record<string, unknown>) => {
    if (action === 'cliStatus' || action === 'cliCheck') return cli;
    if (action === 'cliSettings') return { ...cli, autoUpdate: payload?.autoUpdate };
    return state(codexModel);
  });
  window.workbarnAPI = { request };
  render(
    <MemoryRouter>
      <SWRConfig value={{ provider: () => new Map() }}>
        <UpdateCenter />
      </SWRConfig>
    </MemoryRouter>
  );
  await waitFor(() => expect(screen.getByTestId('update-codex-model')).toBeTruthy());
  return request;
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  delete window.workbarnAPI;
});

describe('update center Codex model', () => {
  it('lists every Codex CLI model', async () => {
    await renderCenter();
    fireEvent.click(screen.getByTestId('update-codex-model'));
    for (const label of ['GPT-6.1-Sol', 'GPT-6-Astra', 'GPT-6-Sol', 'GPT-6-Luna', 'GPT-5.6-Terra', 'GPT-5.6-Luna']) {
      await waitFor(() => expect(screen.getByText(label)).toBeTruthy());
    }
  });
  it('prefers the models reported by the installed Codex CLI', async () => {
    await renderCenter(undefined, cliState([{ id: 'gpt-7', label: 'GPT-7', efforts: ['low'] }]));
    await waitFor(() => expect(screen.getAllByText('GPT-7').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByTestId('update-codex-model'));
    await waitFor(() => expect(screen.getAllByText('GPT-7').length).toBeGreaterThan(1));
    expect(screen.queryByText('GPT-5.6-Terra')).toBeNull();
  });
  it('shows both CLIs and sends check and automatic update actions', async () => {
    const request = await renderCenter();
    await waitFor(() => expect(screen.getByTestId('cli-target-claude')).toBeTruthy());
    expect(screen.getByText('Claude Code CLI')).toBeTruthy();
    expect(screen.getByText('Codex CLI', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('D:/cli/codex.exe')).toBeTruthy();
    fireEvent.click(screen.getByText('update.workbarn.cli.checkNow'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('cliCheck', undefined));
    fireEvent.click(screen.getByTestId('cli-auto-update'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('cliSettings', { autoUpdate: false }));
  });
  it('shows the models the last check found new, and nothing when there are none', async () => {
    const cli = cliState();
    cli.targets.claude = {
      ...cli.targets.claude,
      newModels: [
        { id: 'opus', label: 'Opus 5.6', efforts: [] },
        { id: 'sonnet', label: 'Sonnet 5.6', efforts: [] },
      ],
      newModelsAt: '2026-12-21T21:30:00.000Z',
    };
    await renderCenter(undefined, cli);
    const row = await waitFor(() => screen.getByTestId('cli-new-models-claude'));
    expect(row.textContent).toContain('update.workbarn.cli.newModels');
    expect(row.textContent).toContain('Opus 5.6');
    expect(row.textContent).toContain('Sonnet 5.6');
    expect(screen.queryByTestId('cli-new-models-codex')).toBeNull();
  });
  it('lists discoveries and official releases and sends follow decisions', async () => {
    const recent = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const request = vi.fn(async (action: string) => {
      if (action === 'cliStatus') return cliState();
      return {
        ...state(),
        sources: [
          {
            id: 'watch-acme-desk',
            repository: 'acme/followed',
            baseline: 'a'.repeat(40),
            observed: '',
            latest: '',
            ahead: 0,
            error: null,
            release: null,
            reference: true,
          },
        ],
        discoveries: [
          {
            repository: 'acme/cc-desk',
            url: 'https://github.com/acme/cc-desk',
            description: 'English description',
            stars: 1000,
            previousStars: 900,
            language: 'TypeScript',
            license: 'MIT',
            topics: [],
            categories: ['multi-agent', 'desktop'],
            pushedAt: recent,
            firstSeen: recent,
            lastSeen: recent,
            status: 'new',
            summary: '多智能体桌面工作台',
            relevance: 'high',
            reason: '可借鉴团队视图',
          },
          {
            repository: 'acme/hidden',
            url: 'https://github.com/acme/hidden',
            description: 'ignored one',
            stars: 50,
            previousStars: null,
            language: null,
            license: null,
            topics: [],
            categories: ['memory'],
            pushedAt: recent,
            firstSeen: recent,
            lastSeen: recent,
            status: 'ignored',
          },
        ],
        officialReleases: [
          {
            repository: 'openai/codex',
            tag: 'rust-v0.163.0',
            name: '0.163.0',
            url: 'https://github.com/openai/codex',
            publishedAt: recent,
            notes: 'raw notes',
            summary: '新增插件市场',
          },
        ],
        discovery: { lastCheck: recent, error: null },
      };
    });
    window.workbarnAPI = { request };
    render(
      <MemoryRouter>
        <SWRConfig value={{ provider: () => new Map() }}>
          <UpdateCenter />
        </SWRConfig>
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByTestId('discovery-card')).toBeTruthy());
    expect(screen.getByText('多智能体桌面工作台')).toBeTruthy();
    expect(screen.getByText(/可借鉴团队视图/)).toBeTruthy();
    expect(screen.getByText(/\+100/)).toBeTruthy();
    expect(screen.getByText('新增插件市场')).toBeTruthy();
    expect(screen.getByText('update.workbarn.discovery.referenceTag')).toBeTruthy();
    expect(screen.queryByTestId('discovery-acme/hidden')).toBeNull();
    fireEvent.click(screen.getByText('update.workbarn.discovery.follow'));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('discoveryDecide', { repository: 'acme/cc-desk', status: 'followed' })
    );
    fireEvent.click(screen.getByText('update.workbarn.discovery.ignore'));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('discoveryDecide', { repository: 'acme/cc-desk', status: 'ignored' })
    );
    fireEvent.click(screen.getByText(/update\.workbarn\.discovery\.viewIgnored/));
    await waitFor(() => expect(screen.getByTestId('discovery-acme/hidden')).toBeTruthy());
  });
  it('keeps a saved custom model selectable', async () => {
    await renderCenter('my-custom-codex');
    expect(screen.getByText('my-custom-codex')).toBeTruthy();
  });
});

describe('update center allocation brain', () => {
  it('shows recent allocations and saves the brain switch', async () => {
    const routing = {
      settings: { enabled: true, model: 'opus', effort: 'medium', timeoutSeconds: 45 },
      decisions: [
        {
          at: '2026-10-18T12:00:00.000Z',
          kind: 'chat',
          engine: 'claude',
          task: 'Translate a sentence',
          model: 'haiku',
          effort: 'low',
          complexity: 'trivial',
          reason: 'simple translation',
          source: 'brain',
          durationMs: 5000,
        },
      ],
    };
    const request = vi.fn(async (action: string, payload?: Record<string, unknown>) => {
      if (action === 'cliStatus') return cliState();
      if (action === 'routingStatus') return routing;
      if (action === 'routingSettings')
        return { ...routing, settings: { ...routing.settings, ...(payload?.settings as object) } };
      return state();
    });
    window.workbarnAPI = { request };
    render(
      <MemoryRouter>
        <SWRConfig value={{ provider: () => new Map() }}>
          <UpdateCenter />
        </SWRConfig>
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByTestId('routing-card')).toBeTruthy());
    expect(screen.getByText('Translate a sentence')).toBeTruthy();
    expect(screen.getByText('haiku · low (trivial)')).toBeTruthy();
    expect(screen.getByText('simple translation')).toBeTruthy();
    fireEvent.click(screen.getByTestId('routing-enabled'));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('routingSettings', {
        settings: { enabled: false, model: 'opus', effort: 'medium', timeoutSeconds: 45 },
      })
    );
  });
});

const usageState = (): CliUsageState => ({
  claude: {
    engine: 'claude',
    loggedIn: true,
    email: 'me@example.com',
    plan: 'max',
    method: 'claude.ai',
    organization: null,
    windows: [
      { kind: 'session', label: 'Current session', usedPercent: 20, resetsAt: null, resetsText: 'Oct 18, 3:40pm' },
      { kind: 'week', label: 'Current week (all models)', usedPercent: 86, resetsAt: null },
    ],
    credits: null,
    error: null,
    checkedAt: '2026-10-18T12:00:00.000Z',
  },
  codex: {
    engine: 'codex',
    loggedIn: false,
    email: null,
    plan: null,
    method: null,
    organization: null,
    windows: [],
    credits: null,
    error: null,
    checkedAt: '2026-10-18T12:00:00.000Z',
  },
});

describe('usage and accounts settings', () => {
  const renderUsage = async (next: CliUsageState = usageState()): Promise<ReturnType<typeof vi.fn>> => {
    const request = vi.fn(async () => next);
    window.workbarnAPI = { request };
    render(
      <MemoryRouter>
        <SWRConfig value={{ provider: () => new Map() }}>
          <UsageSettings />
        </SWRConfig>
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByTestId('usage-card-claude')).toBeTruthy());
    return request;
  };

  it('shows the signed-in account and one bar per usage window', async () => {
    const request = await renderUsage();
    expect(request).toHaveBeenCalledWith('usageStatus', { force: false });
    const claude = screen.getByTestId('usage-card-claude');
    expect(claude.textContent).toContain('me@example.com');
    expect(claude.textContent).toContain('Max');
    expect(claude.textContent).toContain('settings.usage.loggedIn');
    expect(claude.querySelectorAll('[data-testid="usage-window"]')).toHaveLength(2);
    expect(claude.textContent).toContain('settings.usage.session');
  });

  it('shows the Gemini account and points to /stats for its quota', async () => {
    const next = usageState();
    next.gemini = {
      engine: 'gemini',
      loggedIn: true,
      email: 'me@gmail.com',
      plan: null,
      method: 'Google',
      organization: null,
      windows: [],
      credits: null,
      error: null,
      checkedAt: '2026-10-18T12:00:00.000Z',
      limitsInteractiveOnly: true,
    };
    await renderUsage(next);
    const gemini = screen.getByTestId('usage-card-gemini');
    expect(gemini.textContent).toContain('Gemini CLI');
    expect(gemini.textContent).toContain('me@gmail.com');
    expect(gemini.textContent).toContain('settings.usage.loggedIn');
    expect(gemini.querySelector('[data-testid="usage-no-limits"]')?.textContent).toBe('settings.usage.interactiveOnly');
  });

  it('shows the Cursor account, plan and model, and points to the website for its usage', async () => {
    const next = usageState();
    next.cursor = {
      engine: 'cursor',
      loggedIn: true,
      email: 'me@example.com',
      plan: 'Ultra',
      method: null,
      organization: null,
      windows: [],
      credits: null,
      error: null,
      checkedAt: '2026-12-12T12:00:00.000Z',
      model: 'Grok 4.7',
      limitsOnWeb: 'cursor.com',
    };
    await renderUsage(next);
    const cursor = screen.getByTestId('usage-card-cursor');
    expect(cursor.textContent).toContain('Grok Build（Cursor）');
    expect(cursor.textContent).toContain('Ultra');
    expect(cursor.textContent).toContain('Grok 4.7');
    expect(cursor.querySelector('[data-testid="usage-no-limits"]')?.textContent).toBe('settings.usage.webOnly');
  });

  it('asks the user to sign in when a CLI is not logged in', async () => {
    await renderUsage();
    const codex = screen.getByTestId('usage-card-codex');
    expect(codex.textContent).toContain('settings.usage.loggedOut');
    // The hint points at the Sign in button, not at a terminal command that would sign in another folder.
    expect(codex.textContent).toContain('settings.usage.loginButtonHint');
    expect(codex.textContent).not.toContain('settings.usage.loginHint');
    expect(codex.querySelectorAll('[data-testid="usage-window"]')).toHaveLength(0);
  });

  it('has a Sign in button on each main account that opens the main login', async () => {
    const info = vi.spyOn(Message, 'info').mockImplementation(() => () => undefined);
    const request = await renderUsage();
    expect(screen.getByTestId('usage-card-claude').querySelector('[data-testid="usage-login-claude"]')).toBeTruthy();
    fireEvent.click(screen.getByTestId('usage-login-codex'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('accountLogin', { engine: 'codex', main: true }));
    await waitFor(() => expect(info).toHaveBeenCalledWith('update.workbarn.accountLoginOpened'));
    info.mockRestore();
  });

  it('shows errors and credits, and refresh bypasses the cache', async () => {
    const next = usageState();
    next.codex = {
      ...next.codex,
      loggedIn: true,
      credits: { balance: '62500.0000000000', unlimited: false },
      error: 'Codex app-server timed out.',
    };
    const request = await renderUsage(next);
    expect(screen.getByTestId('usage-card-codex').textContent).toContain('settings.usage.failed');
    expect(screen.getByTestId('usage-credits').textContent).toBe((62500).toLocaleString());
    fireEvent.click(screen.getByTestId('usage-refresh'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('usageStatus', { force: true }));
  });
});
