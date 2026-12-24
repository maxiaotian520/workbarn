import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('react-i18next', () => {
  const t = (key: string, options?: Record<string, unknown>): string =>
    options ? `${key}|${JSON.stringify(options)}` : key;
  return { useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }) };
});

import ScreenAskSwitch from '@renderer/components/settings/SettingsModal/contents/SystemModalContent/ScreenAskSwitch';

let stored = { enabled: true };
let failWrite = false;
const request = vi.fn(async (action: string, payload: Record<string, unknown> = {}): Promise<unknown> => {
  if (action === 'screenAskSettings') return stored;
  if (action === 'screenAskSettingsSet') {
    if (failWrite) throw new Error('nope');
    stored = { ...stored, ...payload };
    return stored;
  }
  return null;
});

const toggle = (): HTMLElement => screen.getByTestId('screen-ask-switch');

beforeEach(() => {
  stored = { enabled: true };
  failWrite = false;
  request.mockClear();
  window.workbarnAPI = { request } as unknown as typeof window.workbarnAPI;
});

afterEach(() => cleanup());

describe('screen ask settings', () => {
  it('shows the stored setting once it is read', async () => {
    stored = { enabled: false };
    render(<ScreenAskSwitch />);
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false));
    expect(toggle().getAttribute('aria-checked')).toBe('false');
  });

  it('stores a switch change', async () => {
    render(<ScreenAskSwitch />);
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle());
    await waitFor(() => expect(request).toHaveBeenCalledWith('screenAskSettingsSet', { enabled: false }));
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('false'));
  });

  it('goes back when the change is not stored', async () => {
    failWrite = true;
    render(<ScreenAskSwitch />);
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle());
    await waitFor(() => expect(request).toHaveBeenCalledWith('screenAskSettingsSet', { enabled: false }));
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('true'));
  });
});
