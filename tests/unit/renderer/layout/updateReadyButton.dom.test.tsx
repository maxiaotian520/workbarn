import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { n?: number }) => (options?.n === undefined ? key : `${key}:${options.n}`),
  }),
}));

import UpdateReadyButton from '@/renderer/components/layout/Navigation/UpdateReadyButton';

const request = vi.fn();
const show = (answer: unknown, busy = 0): void => {
  request.mockImplementation(async (action: string) => (action === 'pendingUpdate' ? answer : {}));
  (window as unknown as { workbarnAPI: unknown }).workbarnAPI = { request };
  render(
    <SWRConfig value={{ provider: () => new Map() }}>
      <UpdateReadyButton busy={busy} />
    </SWRConfig>
  );
};

describe('UpdateReadyButton', () => {
  afterEach(() => {
    request.mockReset();
    delete (window as unknown as { workbarnAPI?: unknown }).workbarnAPI;
  });

  it('shows nothing while no update waits', async () => {
    show(null);
    await waitFor(() => expect(request).toHaveBeenCalledWith('pendingUpdate'));
    expect(screen.queryByTestId('update-ready-button')).toBeNull();
  });

  it('restarts only when the user asks, and names the busy conversations first', async () => {
    show({ state: 'ready', runId: 'r', title: 'Faster' }, 2);
    fireEvent.click(await screen.findByTestId('update-ready-button'));
    expect(await screen.findByText('update.workbarn.readyBusy:2')).toBeTruthy();
    expect(request).not.toHaveBeenCalledWith('restart');
    fireEvent.click(screen.getByText('update.workbarn.readyRestart'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('restart'));
  });

  it('says that the last update failed, without a restart button', async () => {
    show({ state: 'failed', runId: 'r', title: 'Faster', error: 'no window' });
    fireEvent.click(await screen.findByTestId('update-ready-button'));
    expect(await screen.findByText('no window')).toBeTruthy();
    expect(screen.queryByText('update.workbarn.readyRestart')).toBeNull();
  });
});
