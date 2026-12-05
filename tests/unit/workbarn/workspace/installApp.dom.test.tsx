import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { InstalledApp } from '@/common/platformTypes';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
// Arco's responsive grid needs matchMedia, which jsdom does not provide.
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation(() => ({
    matches: false,
    media: '',
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});
import InstallApp from '@/renderer/pages/settings/Workbarn/SelfImprovementPage/Apps/InstallApp';

const saved: InstalledApp = {
  id: 'app_1',
  name: 'DET Lab',
  url: 'http://127.0.0.1:8767/#today',
  workspace: 'D:\\Projects\\Demo-Lab',
  projectId: 'project_1',
  installedAt: '2026-10-18T00:00:00.000Z',
  microphone: true,
  launch: { command: 'C:\\Python\\pythonw.exe', args: ['-X', 'utf8', 'D:\\My Apps\\server.py'] },
};

function mockApi(): ReturnType<typeof vi.fn> {
  const request = vi.fn(async (action: string) => (action === 'appInstall' ? saved : undefined));
  (window as unknown as { workbarnAPI: unknown }).workbarnAPI = { request };
  return request;
}

afterEach(() => {
  cleanup();
  delete (window as unknown as { workbarnAPI?: unknown }).workbarnAPI;
});

describe('InstallApp launch settings', () => {
  it('prefills the saved launcher and sends parsed arguments', async () => {
    const request = mockApi();
    const onInstalled = vi.fn();
    render(<InstallApp app={saved} onClose={vi.fn()} onInstalled={onInstalled} />);
    expect((screen.getByTestId('app-install-launch-args') as HTMLInputElement).value).toBe(
      '-X utf8 "D:\\My Apps\\server.py"'
    );
    fireEvent.change(screen.getByTestId('app-install-launch-args'), {
      target: { value: '-X utf8 "D:\\My Apps\\server.py" --port 8767' },
    });
    fireEvent.click(screen.getByRole('button', { name: /ok|确定|confirm/i }));
    await waitFor(() => expect(onInstalled).toHaveBeenCalled());
    expect(request).toHaveBeenCalledWith(
      'appInstall',
      expect.objectContaining({
        launch: {
          command: 'C:\\Python\\pythonw.exe',
          args: ['-X', 'utf8', 'D:\\My Apps\\server.py', '--port', '8767'],
        },
      })
    );
  });
  it('clears the launcher when the program is left empty', async () => {
    const request = mockApi();
    const onInstalled = vi.fn();
    render(<InstallApp app={saved} onClose={vi.fn()} onInstalled={onInstalled} />);
    fireEvent.change(screen.getByTestId('app-install-launch-command'), { target: { value: '  ' } });
    expect((screen.getByTestId('app-install-launch-args') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /ok|确定|confirm/i }));
    await waitFor(() => expect(onInstalled).toHaveBeenCalled());
    expect(request).toHaveBeenCalledWith('appInstall', expect.objectContaining({ launch: null }));
  });
});
