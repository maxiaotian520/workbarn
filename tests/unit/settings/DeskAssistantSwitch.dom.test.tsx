import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { getEnabled, setEnabled } = vi.hoisted(() => ({ getEnabled: vi.fn(), setEnabled: vi.fn() }));

vi.mock('@/common/adapter/ipcBridge', () => ({
  systemSettings: {
    getDeskAssistantEnabled: { invoke: getEnabled },
    setDeskAssistantEnabled: { invoke: setEnabled },
  },
}));

import DeskAssistantSwitch from '@/renderer/components/settings/SettingsModal/contents/SystemModalContent/DeskAssistantSwitch';

const toggle = (): HTMLElement => screen.getByRole('switch');
const checked = (): string | null => toggle().getAttribute('aria-checked');

describe('the switch that shows the desk assistant', () => {
  beforeEach(() => {
    getEnabled.mockReset().mockResolvedValue(true);
    setEnabled.mockReset().mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it('shows what the main process says, which is on unless the user switched it off', async () => {
    render(<DeskAssistantSwitch />);
    await waitFor(() => expect(checked()).toBe('true'));
  });

  it('cannot be clicked before the setting is known, so it never shows a guessed value', () => {
    getEnabled.mockReturnValue(new Promise(() => {}));
    render(<DeskAssistantSwitch />);
    expect(toggle().hasAttribute('disabled')).toBe(true);
  });

  it('switches the desk assistant off (its window closes) when turned off', async () => {
    render(<DeskAssistantSwitch />);
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle());
    expect(setEnabled).toHaveBeenCalledWith({ enabled: false });
    expect(checked()).toBe('false');
  });

  it('switches it on again when turned on', async () => {
    getEnabled.mockResolvedValue(false);
    render(<DeskAssistantSwitch />);
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle());
    expect(setEnabled).toHaveBeenCalledWith({ enabled: true });
  });

  it('goes back to the old value when the change could not be applied', async () => {
    setEnabled.mockRejectedValue(new Error('no window'));
    render(<DeskAssistantSwitch />);
    await waitFor(() => expect(checked()).toBe('true'));
    fireEvent.click(toggle());
    await waitFor(() => expect(checked()).toBe('true'));
    expect(setEnabled).toHaveBeenCalledTimes(1);
  });

  it('stays off and usable when the setting cannot be read', async () => {
    getEnabled.mockRejectedValue(new Error('bridge down'));
    render(<DeskAssistantSwitch />);
    await waitFor(() => expect(toggle().hasAttribute('disabled')).toBe(false));
    expect(checked()).toBe('false');
  });
});
