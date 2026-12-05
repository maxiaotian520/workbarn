import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SWRConfig } from 'swr';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key}:${JSON.stringify(options)}` : key),
  }),
}));
vi.mock('@/renderer/pages/settings/components/SettingsPageWrapper', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
import { Message } from '@arco-design/web-react';
import BrowserVaultSettings, { REVEAL_MS } from '@/renderer/pages/settings/Workbarn/UpdateCenter/BrowserVaultSettings';

type Entry = { id: string; origin: string; username: string; usedAt: number };

/** A stand-in for the vault in the main process; it answers the same requests. */
function fakeVault(initial: { entries?: Entry[]; status?: Record<string, unknown> } = {}) {
  const state = {
    entries: initial.entries ?? [
      { id: 'a1', origin: 'https://shop.example.com', username: 'alice', usedAt: 1_700_000_000_000 },
      { id: 'b2', origin: 'http://intranet.local:8080', username: '', usedAt: 1_600_000_000_000 },
    ],
    settings: { autoSave: true, neverSave: ['bank.example.com'] },
    passwords: { a1: 'S3cret!pass', b2: 'intranet-pass' } as Record<string, string>,
    brokenFiles: Number(initial.status?.brokenFiles ?? 0),
    certificates: [
      { host: '192.168.1.99', fingerprint: 'sha256/AbCdEf123', issuer: 'FortiGate', addedAt: 1_700_000_000_000 },
    ],
  };
  const request = vi.fn(async (action: string, payload: Record<string, unknown> = {}) => {
    if (action !== 'browser') throw new Error(`unexpected action ${action}`);
    switch (payload.op) {
      case 'vault.status':
        return { available: true, count: state.entries.length, ...initial.status, brokenFiles: state.brokenFiles };
      case 'vault.list':
        return { entries: state.entries };
      case 'vault.settings.get':
        return state.settings;
      case 'vault.settings.set':
        state.settings = { ...state.settings, ...(payload as Partial<typeof state.settings>) };
        state.settings = { autoSave: state.settings.autoSave, neverSave: state.settings.neverSave };
        return state.settings;
      case 'vault.reveal':
        return { password: state.passwords[String(payload.id)] };
      case 'vault.copy':
        return { copied: true, clearsAfterMs: 30_000 };
      case 'vault.broken.delete': {
        const removed = state.brokenFiles;
        state.brokenFiles = 0;
        return { removed };
      }
      case 'vault.delete':
        state.entries = state.entries.filter((entry) => entry.id !== payload.id);
        return { removed: true };
      case 'cert.list':
        return { entries: state.certificates };
      case 'cert.forget':
        state.certificates = state.certificates.filter(
          (entry) => !(entry.host === payload.host && entry.fingerprint === payload.fingerprint)
        );
        return { removed: true };
      default:
        throw new Error(`unexpected op ${String(payload.op)}`);
    }
  });
  window.workbarnAPI = { request };
  return { request, state };
}

const renderPage = () =>
  render(
    <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
      <BrowserVaultSettings />
    </SWRConfig>
  );
const ops = (request: ReturnType<typeof fakeVault>['request']): unknown[] =>
  request.mock.calls.map(([, payload]) => payload?.op);

beforeEach(() => {
  vi.spyOn(Message, 'success').mockImplementation(() => () => {});
  vi.spyOn(Message, 'error').mockImplementation(() => () => {});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.workbarnAPI;
});

describe('browser vault settings page', () => {
  it('lists saved sign-ins without asking for any password', async () => {
    const { request } = fakeVault();
    renderPage();
    const row = await screen.findByTestId('vault-entry-a1');
    expect(row.textContent).toContain('shop.example.com');
    expect(row.textContent).toContain('alice');
    expect(screen.getByTestId('vault-entry-b2').textContent).toContain('http://intranet.local:8080');
    expect(screen.getByTestId('vault-entry-b2').textContent).toContain('settings.vault.noUsername');
    expect(screen.getByTestId('vault-saved-title').textContent).toBe('settings.vault.saved:{"total":2}');
    expect(ops(request)).not.toContain('vault.reveal');
    expect(document.body.textContent).not.toContain('S3cret!pass');
    expect(screen.queryByTestId('vault-unavailable')).toBeNull();
  });

  it('shows a password only after a click and hides it again by itself', async () => {
    const { request } = fakeVault();
    renderPage();
    const reveal = await screen.findByTestId('vault-reveal-a1');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fireEvent.click(reveal);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByTestId('vault-password').textContent).toBe('S3cret!pass');
    expect(request).toHaveBeenCalledWith('browser', { op: 'vault.reveal', id: 'a1' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REVEAL_MS);
    });
    expect(screen.queryByTestId('vault-password')).toBeNull();
    // A second click on a shown password hides it at once.
    fireEvent.click(reveal);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByTestId('vault-password')).toBeTruthy();
    fireEvent.click(reveal);
    expect(screen.queryByTestId('vault-password')).toBeNull();
  });

  it('has the main process copy a password: it never reaches the window', async () => {
    const { request } = fakeVault();
    const clipboard = vi.fn();
    Object.assign(navigator, { clipboard: { writeText: clipboard } });
    renderPage();
    fireEvent.click(await screen.findByTestId('vault-copy-b2'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('browser', { op: 'vault.copy', id: 'b2' }));
    await waitFor(() => expect(Message.success).toHaveBeenCalledWith('settings.vault.copied'));
    expect(ops(request)).not.toContain('vault.reveal');
    expect(clipboard).not.toHaveBeenCalled();
    expect(screen.queryByTestId('vault-password')).toBeNull();
  });

  it('shows how many backups of unreadable files exist and deletes them after a confirmation', async () => {
    const { request } = fakeVault({ status: { brokenFiles: 2 } });
    renderPage();
    expect((await screen.findByTestId('vault-broken')).textContent).toContain('settings.vault.brokenFiles:{"total":2}');
    fireEvent.click(screen.getByTestId('vault-broken-delete'));
    expect(await screen.findByText('settings.vault.brokenDeleteConfirm')).toBeTruthy();
    expect(ops(request)).not.toContain('vault.broken.delete');
    const confirm = screen
      .getAllByRole('button', { name: 'settings.vault.brokenDelete' })
      .find((button) => button.closest('.arco-popconfirm'))!;
    fireEvent.click(confirm);
    await waitFor(() => expect(request).toHaveBeenCalledWith('browser', { op: 'vault.broken.delete' }));
    await waitFor(() => expect(screen.queryByTestId('vault-broken')).toBeNull());
    expect(Message.success).toHaveBeenCalledWith('settings.vault.brokenDeleted');
  });

  it('deletes only after the user confirms', async () => {
    const { request } = fakeVault();
    renderPage();
    fireEvent.click(await screen.findByTestId('vault-delete-a1'));
    expect(await screen.findByText('settings.vault.deleteConfirm')).toBeTruthy();
    expect(ops(request)).not.toContain('vault.delete');
    const confirm = screen
      .getAllByRole('button', { name: 'settings.vault.delete' })
      .find((button) => button.closest('.arco-popconfirm'))!;
    fireEvent.click(confirm);
    await waitFor(() => expect(request).toHaveBeenCalledWith('browser', { op: 'vault.delete', id: 'a1' }));
    await waitFor(() => expect(screen.queryByTestId('vault-entry-a1')).toBeNull());
    expect(screen.getByTestId('vault-entry-b2')).toBeTruthy();
  });

  it('searches by site and by account', async () => {
    fakeVault();
    renderPage();
    await screen.findByTestId('vault-entry-a1');
    const search = screen.getByPlaceholderText('settings.vault.search');
    fireEvent.change(search, { target: { value: 'intranet' } });
    expect(screen.queryByTestId('vault-entry-a1')).toBeNull();
    expect(screen.getByTestId('vault-entry-b2')).toBeTruthy();
    fireEvent.change(search, { target: { value: 'ALICE' } });
    expect(screen.getByTestId('vault-entry-a1')).toBeTruthy();
    fireEvent.change(search, { target: { value: 'nothing-like-this' } });
    expect(screen.getByTestId('vault-empty').textContent).toBe('settings.vault.noMatch');
  });

  it('switches auto-save and edits the "never save" list', async () => {
    const { request, state } = fakeVault();
    renderPage();
    fireEvent.click(await screen.findByTestId('vault-auto-save'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('browser', { op: 'vault.settings.set', autoSave: false }));
    const input = screen.getByTestId('vault-never-input');
    expect(screen.getByTestId('vault-never-add')).toBeDisabled();
    fireEvent.change(input, { target: { value: ' news.example.org ' } });
    fireEvent.click(screen.getByTestId('vault-never-add'));
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('browser', {
        op: 'vault.settings.set',
        neverSave: ['bank.example.com', 'news.example.org'],
      })
    );
    expect(await screen.findByTestId('vault-never-news.example.org')).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe('');
    fireEvent.click(screen.getByTestId('vault-never-bank.example.com').querySelector('.arco-tag-close-btn')!);
    await waitFor(() => expect(state.settings.neverSave).toEqual(['news.example.org']));
    expect(state.settings.autoSave).toBe(false);
  });

  it('says so when the system cannot encrypt, when the old file was set aside, and when the browser is off', async () => {
    fakeVault({ entries: [], status: { available: false, reason: 'no-encryption', count: 0 } });
    renderPage();
    expect((await screen.findByTestId('vault-unavailable')).textContent).toContain('settings.vault.unavailable');
    expect(screen.queryByTestId('vault-broken')).toBeNull();
    expect(screen.getByTestId('vault-empty').textContent).toBe('settings.vault.empty');
    cleanup();

    fakeVault({ status: { available: true, reason: 'corrupt', count: 2 } });
    renderPage();
    expect((await screen.findByTestId('vault-recovered')).textContent).toContain('settings.vault.recovered');
    cleanup();

    fakeVault({ entries: [], status: { available: false, reason: 'locked', count: 0 } });
    renderPage();
    expect((await screen.findByTestId('vault-unavailable')).textContent).toContain('settings.vault.locked');
    cleanup();

    window.workbarnAPI = { request: vi.fn().mockRejectedValue(new Error('The in-app browser is not running.')) };
    renderPage();
    expect((await screen.findByTestId('vault-not-running')).textContent).toContain(
      'The in-app browser is not running.'
    );
    expect(screen.queryByTestId('vault-auto-save')).toBeNull();
  });

  it('reports a failed request instead of hiding it', async () => {
    const { request } = fakeVault();
    renderPage();
    const reveal = await screen.findByTestId('vault-reveal-a1');
    request.mockRejectedValueOnce(new Error('Saved login not found.'));
    fireEvent.click(reveal);
    await waitFor(() =>
      expect(Message.error).toHaveBeenCalledWith('settings.vault.failed:{"reason":"Saved login not found."}')
    );
    expect(screen.queryByTestId('vault-password')).toBeNull();
  });
});

describe('trusted local network certificates', () => {
  it('lists the trusted certificates and forgets one after confirmation', async () => {
    const { request, state } = fakeVault();
    renderPage();
    expect(await screen.findByTestId('vault-cert-192.168.1.99')).toBeTruthy();
    expect(screen.getByText(/AbCdEf123/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('vault-cert-forget-192.168.1.99'));
    fireEvent.click(await screen.findByText('settings.vault.certs.forget', { selector: 'button span, button' }));
    await waitFor(() => expect(state.certificates).toEqual([]));
    expect(request).toHaveBeenCalledWith('browser', {
      op: 'cert.forget',
      host: '192.168.1.99',
      fingerprint: 'sha256/AbCdEf123',
    });
    expect(await screen.findByTestId('vault-certs-empty')).toBeTruthy();
  });
});
