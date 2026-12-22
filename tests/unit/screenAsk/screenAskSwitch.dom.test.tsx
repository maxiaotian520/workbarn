import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('react-i18next', () => {
  const t = (key: string, options?: Record<string, unknown>): string =>
    options ? `${key}|${JSON.stringify(options)}` : key;
  return { useTranslation: () => ({ t, i18n: { language: 'zh-CN' } }) };
});

import { SCREEN_ASK_DEFAULT_HOLD_MS } from '@/common/types/screenAsk';
import ScreenAskSwitch, {
  HOLD_CHOICES,
} from '@renderer/components/settings/SettingsModal/contents/SystemModalContent/ScreenAskSwitch';

let stored = { enabled: true, holdMs: 1000 };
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
  stored = { enabled: true, holdMs: 1500 };
  failWrite = false;
  request.mockClear();
  window.workbarnAPI = { request } as unknown as typeof window.workbarnAPI;
});

afterEach(() => cleanup());

describe('screen ask settings', () => {
  it('offers 0.3 s to 3 s, the default among them', () => {
    expect(HOLD_CHOICES).toEqual([300, 500, 800, 1000, 1500, 2000, 2500, 3000]);
    expect(HOLD_CHOICES).toContain(SCREEN_ASK_DEFAULT_HOLD_MS);
  });

  it('shows the stored settings once they are read', async () => {
    render(<ScreenAskSwitch />);
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('true'));
    expect(screen.getByTestId('screen-ask-hold').textContent).toContain('screenAsk.settings.seconds|{"count":1.5}');
  });

  it('stores a switch change', async () => {
    render(<ScreenAskSwitch />);
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle());
    await waitFor(() => expect(request).toHaveBeenCalledWith('screenAskSettingsSet', { enabled: false }));
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('false'));
  });

  it('stores a hold time picked from the list', async () => {
    render(<ScreenAskSwitch />);
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByTestId('screen-ask-hold').querySelector('.arco-select-view') as Element);
    fireEvent.click(await screen.findByText('screenAsk.settings.seconds|{"count":2.5}'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('screenAskSettingsSet', { holdMs: 2500 }));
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
