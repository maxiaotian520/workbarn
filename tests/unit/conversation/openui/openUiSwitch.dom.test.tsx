import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import OpenUiSwitch from '@/renderer/components/settings/SettingsModal/contents/SystemModalContent/OpenUiSwitch';

const request = vi.fn();

afterEach(() => {
  cleanup();
  request.mockReset();
  delete (window as { workbarnAPI?: unknown }).workbarnAPI;
});

const install = (): void => {
  (window as unknown as { workbarnAPI: { request: typeof request } }).workbarnAPI = { request };
};

describe('OpenUI settings switch', () => {
  it('shows the stored setting and saves a change', async () => {
    install();
    request.mockImplementation(async (action: string, payload: { enabled?: boolean }) =>
      action === 'openUiSettings' ? { enabled: true } : { enabled: payload.enabled }
    );
    render(<OpenUiSwitch />);
    const toggle = screen.getByRole('switch');
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(request).toHaveBeenCalledWith('openUiSettingsSet', { enabled: false }));
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('goes back when the change is not stored', async () => {
    install();
    request.mockImplementation(async (action: string) => {
      if (action === 'openUiSettings') return { enabled: true };
      throw new Error('disk full');
    });
    render(<OpenUiSwitch />);
    const toggle = screen.getByRole('switch');
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  });
});
