import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhoneRemoteStatus } from '@/common/types/phoneRemote';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

import PhoneRemoteCard from '@renderer/components/settings/SettingsModal/contents/WebuiModalContent/PhoneRemoteCard';

let status: PhoneRemoteStatus;
const request = vi.fn(async (_action: string, payload: Record<string, unknown>) => {
  if (payload.op === 'enable')
    status = { ...status, enabled: payload.enabled === true, url: payload.enabled ? 'http://100.64.0.1:25818' : '' };
  if (payload.op === 'revoke') status = { ...status, devices: [] };
  if (payload.op === 'pair') return { url: 'http://100.64.0.1:25818/#pair=x', expiresAt: Date.now() + 60_000 };
  return status;
});

beforeEach(() => {
  request.mockClear();
  status = { enabled: false, url: '', devices: [] };
  Object.assign(window, { workbarnAPI: { request } });
});
afterEach(() => {
  Reflect.deleteProperty(window, 'workbarnAPI');
});

describe('PhoneRemoteCard', () => {
  it('is switched on, then shows a pairing code', async () => {
    render(<PhoneRemoteCard />);
    const toggle = await screen.findByRole('switch');
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    fireEvent.click(toggle);
    fireEvent.click(await screen.findByText('phone.settings.pair'));
    expect(await screen.findByText('phone.settings.pairHint')).toBeTruthy();
    expect(request).toHaveBeenCalledWith('phoneRemote', { op: 'enable', enabled: true });
  });

  it('says why phones cannot connect', async () => {
    status = { enabled: true, url: '', problem: 'noTailscale', devices: [] };
    render(<PhoneRemoteCard />);
    expect(await screen.findByText('phone.settings.problem.noTailscale')).toBeTruthy();
    expect(screen.queryByText('phone.settings.pair')).toBeNull();
  });

  it('removes a phone after confirmation, also while switched off', async () => {
    status = { ...status, devices: [{ id: 'd1', name: 'iPhone', pairedAt: 1, lastSeenAt: 1 }] };
    render(<PhoneRemoteCard />);
    fireEvent.click(await screen.findByText('phone.settings.remove'));
    fireEvent.click(await screen.findByText('phone.confirm'));
    await waitFor(() => expect(screen.queryByTestId('phone-device')).toBeNull());
    expect(request).toHaveBeenCalledWith('phoneRemote', { op: 'revoke', id: 'd1' });
  });
});
