import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
import { AppTabContext } from '@/renderer/components/layout/Navigation/AppTabsContext';
import AppSurface from '@/renderer/pages/settings/Workbarn/SelfImprovementPage/Apps/AppSurface';

const app = { id: 'notes', name: 'Notes', url: 'http://127.0.0.1:5001/' } as never;
const surface = (active: boolean) => (
  <AppTabContext.Provider value={{ active, close: vi.fn() }}>
    <AppSurface app={app} />
  </AppTabContext.Provider>
);

afterEach(() => {
  cleanup();
  delete window.workbarnAPI;
});

describe('app surface inside tabs', () => {
  it('parks the app when its tab goes to the background and shows it again when it returns', async () => {
    const request = vi.fn().mockResolvedValue(null);
    window.workbarnAPI = { request };
    const view = render(surface(true));
    await waitFor(() => expect(request).toHaveBeenCalledWith('appShow', expect.objectContaining({ id: 'notes' })));
    request.mockClear();
    view.rerender(surface(false));
    expect(request.mock.calls).toEqual([['appHide', { id: 'notes', keepAlive: true }]]);
    request.mockClear();
    view.rerender(surface(true));
    await waitFor(() => expect(request).toHaveBeenCalledWith('appShow', expect.objectContaining({ id: 'notes' })));
    expect(request).not.toHaveBeenCalledWith('appHide', { id: 'notes' });
  });
  it('does not show an app whose tab opens in the background', () => {
    const request = vi.fn().mockResolvedValue(null);
    window.workbarnAPI = { request };
    render(surface(false));
    expect(request).not.toHaveBeenCalledWith('appShow', expect.anything());
  });
  it('really closes the app when the page goes away', async () => {
    const request = vi.fn().mockResolvedValue(null);
    window.workbarnAPI = { request };
    const view = render(surface(true));
    await waitFor(() => expect(request).toHaveBeenCalledWith('appShow', expect.anything()));
    view.unmount();
    expect(request).toHaveBeenCalledWith('appHide', { id: 'notes' });
  });
});
