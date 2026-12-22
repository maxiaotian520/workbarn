import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SWRConfig } from 'swr';
import type { InboxMessageDetail, InboxState } from '@/common/platformTypes';

const hooks = vi.hoisted(() => ({
  openExternal: vi.fn(),
  browserActivity: { current: null as null | (() => void) },
  message: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn(), loading: vi.fn(() => () => {}) },
}));

// Arco's global Message renders through the legacy ReactDOM API, which the test renderer does not have.
vi.mock('@arco-design/web-react', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@arco-design/web-react');
  return { ...actual, Message: hooks.message };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options?.email ? `${key}:${String(options.email)}` : key),
  }),
}));
vi.mock('@/common/adapter/ipcBridge', () => ({ shell: { openExternal: { invoke: hooks.openExternal } } }));
// The AI conversation and the microphone have their own tests; here they only hand text over.
// The mail assistant has its own tests; here it only shows which message it was given and a text field.
vi.mock('@renderer/pages/inbox/MailAiChat', () => ({
  default: ({ detail }: { detail: { key: string } }) => (
    <div data-testid='fake-ai' data-key={detail.key}>
      <textarea data-testid='fake-ai-input' />
    </div>
  ),
}));
vi.mock('@renderer/pages/inbox/InboxAssistant', () => ({
  default: ({ messages }: { messages: unknown[] }) => <div data-testid='fake-assistant'>{messages.length}</div>,
}));
// The built-in browser has its own test; here it only shows whether it is open.
vi.mock('@renderer/pages/conversation/Preview/browser/AgentBrowserPanel', () => ({
  default: ({ open, onClose }: { open: boolean; onClose: () => void }) => (
    <div data-testid='fake-browser' data-open={String(open)}>
      <button type='button' data-testid='fake-browser-close' onClick={onClose} />
    </div>
  ),
  useAgentBrowserActivity: (onActive: () => void) => {
    hooks.browserActivity.current = onActive;
  },
}));
// Workbarn's own browser has its own tests too; here it only shows which tab group it was given.
vi.mock('@renderer/pages/conversation/Preview/browser/native/BrowserPanel', () => ({
  default: ({ groupId, onClose }: { groupId: string; onClose?: () => void }) => (
    <div data-testid='fake-native-browser' data-group={groupId}>
      <button type='button' data-testid='fake-native-browser-close' onClick={onClose} />
    </div>
  ),
}));
vi.mock('@renderer/pages/settings/components/SettingsPageHeader', () => ({
  default: ({ title, actions }: { title: React.ReactNode; actions?: React.ReactNode }) => (
    <div>
      {title}
      {actions}
    </div>
  ),
}));

import InboxPage from '@renderer/pages/inbox';
import {
  loadBrowserEngine,
  noteViewedConversation,
  resetBrowserEngine,
  resetBrowserReveal,
} from '@renderer/pages/conversation/Preview/browser/native/browserApi';
import SiderInboxEntry from '@renderer/components/layout/Sider/SiderNav/SiderInboxEntry';

const state = (): InboxState => ({
  accounts: [
    { id: 'gmail-me', provider: 'gmail', email: 'me@gmail.com', checkedAt: '2026-10-28T01:00:00Z', error: null },
    {
      id: 'outlook-me',
      provider: 'outlook',
      email: 'me@outlook.com',
      checkedAt: '2026-10-28T01:00:00Z',
      error: 'Token expired',
    },
  ],
  messages: [
    {
      key: 'outlook-me:new',
      accountId: 'outlook-me',
      provider: 'outlook',
      from: 'Bob <bob@y.com>',
      subject: 'Quarterly numbers',
      preview: 'Please see attached',
      receivedAt: '2026-10-28T00:30:00Z',
      unread: true,
      isAd: false,
      link: 'https://outlook.live.com/owa/?ItemID=new',
    },
    {
      key: 'outlook-me:promo',
      accountId: 'outlook-me',
      provider: 'outlook',
      from: 'Shop <deals@shop.com>',
      subject: 'Big sale',
      preview: 'Everything 50% off',
      receivedAt: '2026-10-28T00:20:00Z',
      unread: true,
      isAd: true,
      link: null,
    },
    {
      key: 'gmail-me:old',
      accountId: 'gmail-me',
      provider: 'gmail',
      from: 'Alice <a@x.com>',
      subject: 'Lunch',
      preview: 'Tomorrow?',
      receivedAt: '2026-10-27T10:00:00Z',
      unread: false,
      isAd: false,
      link: 'https://mail.google.com/mail/u/me%40gmail.com/#all/old',
    },
  ],
  newCount: 1,
  unreadCount: 1,
  seenAt: '2026-10-28T00:00:00Z',
  checking: false,
});

const detail: InboxMessageDetail = {
  key: 'gmail-me:old',
  from: 'Alice <a@x.com>',
  to: ['me@gmail.com'],
  cc: ['carol@x.com'],
  subject: 'Lunch',
  receivedAt: '2026-10-27T10:00:00Z',
  body: 'Tomorrow at noon?\nThe usual place.',
  truncated: false,
};

const renderWith = (ui: React.ReactElement, next: InboxState = state(), sent = true) => {
  let drafts = 0;
  const request = vi.fn(async (action: string, _payload?: Record<string, unknown>): Promise<unknown> => {
    if (action === 'inboxRead') return detail;
    if (action === 'inboxDraft') return { draftId: 'draft-' + ++drafts };
    if (action === 'inboxSend') return sent ? { sent: true, message: 'ok' } : { sent: false, message: 'Declined' };
    return next;
  });
  window.workbarnAPI = { request };
  render(
    <MemoryRouter>
      <SWRConfig value={{ provider: () => new Map() }}>{ui}</SWRConfig>
    </MemoryRouter>
  );
  return request;
};

/** The reader's scrolling column (fake layout in the chat-scroll test). */
const isColumn = (element: Element) => element.getAttribute('data-testid') === 'inbox-mail-column';

describe('Messages page', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('lists all mailboxes newest first, marks unread and new mail, and records the visit', async () => {
    const request = renderWith(<InboxPage />);
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    const rows = screen.getAllByTestId('inbox-row');
    expect(rows[0].textContent).toContain('Quarterly numbers');
    expect(rows[0].querySelector('[data-testid="inbox-unread"]')).toBeTruthy();
    expect(rows[0].querySelector('[data-testid="inbox-new"]')).toBeTruthy();
    expect(rows[1].querySelector('[data-testid="inbox-new"]')).toBeNull();
    // Every row says where it came from: provider mark, provider name and the mailbox address.
    expect(rows[0].dataset.provider).toBe('outlook');
    expect(rows[0].querySelector('[data-testid="inbox-source"]')?.textContent).toBe('Outlook');
    expect(rows[0].textContent).toContain('me@outlook.com');
    expect(rows[0].querySelector('[data-testid="inbox-mark-outlook"]')).toBeTruthy();
    expect(rows[1].querySelector('[data-testid="inbox-source"]')?.textContent).toBe('Gmail');
    expect(rows[1].querySelector('[data-testid="inbox-mark-gmail"]')).toBeTruthy();
    // The sender shows as a name; the address appears when the card is opened.
    expect(rows[0].textContent).toContain('Bob');
    expect(rows[0].textContent).not.toContain('<bob@y.com>');
    await waitFor(() => expect(request).toHaveBeenCalledWith('inboxSeen'));
    expect(request).toHaveBeenCalledWith('inboxRefresh');
    expect(screen.getByText('update.inbox.accountFailed:me@outlook.com')).toBeTruthy();
    // The message assistant sits beside the list and sees every message, ads included.
    const side = screen.getByTestId('inbox-side-column');
    expect(screen.getByTestId('fake-assistant').textContent).toBe('3');
    expect(screen.getByTestId('inbox-list-column').contains(side)).toBe(false);
  });

  it('explains a temporary service outage without exposing the nested gateway error', async () => {
    const next = state();
    next.accounts[1].error = '{"error":"Microsoft Graph API error: 502 Bad Gateway - request-id: private-id"}';
    next.accounts[0].error = '503 Service Unavailable';
    renderWith(<InboxPage />, next);
    expect(await screen.findByText('update.inbox.serviceUnavailable:me@outlook.com')).toBeTruthy();
    expect(screen.queryByText(/private-id/)).toBeNull();
    expect(screen.queryByTestId('inbox-sign-in')).toBeNull();
    expect(screen.getAllByTestId('inbox-row')).toHaveLength(2);
  });

  it('filters by mailbox, opens a message in full and in web mail, and goes back to the list', async () => {
    const request = renderWith(<InboxPage />);
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    fireEvent.click(screen.getByTestId('inbox-filter-gmail-me'));
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(1));
    fireEvent.click(screen.getByTestId('inbox-row'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-body').textContent).toBe('Tomorrow at noon?\nThe usual place.')
    );
    expect(request).toHaveBeenCalledWith('inboxRead', { key: 'gmail-me:old' });
    const reader = screen.getByTestId('inbox-reader');
    expect(reader.textContent).toContain('Alice <a@x.com>');
    expect(reader.textContent).toContain('carol@x.com');
    expect(reader.textContent).toContain('Gmail · me@gmail.com');
    expect(screen.getByTestId('fake-ai').dataset.key).toBe('gmail-me:old');
    // The mail assistant sits in the side column, next to the message.
    const side = screen.getByTestId('inbox-side-column');
    expect(side.contains(screen.getByTestId('fake-ai'))).toBe(true);
    expect(screen.getByTestId('inbox-mail-column').contains(side)).toBe(false);
    fireEvent.click(screen.getByTestId('inbox-open'));
    expect(hooks.openExternal).toHaveBeenCalledWith('https://mail.google.com/mail/u/me%40gmail.com/#all/old');
    fireEvent.click(screen.getByTestId('inbox-back'));
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(1));
  });

  it('shows the original format in a sandbox and switches to plain text', async () => {
    detail.html = '<table><tr><td><b>Formatted</b></td></tr></table><img src="https://t.example/p.gif">';
    try {
      renderWith(<InboxPage />);
      await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
      fireEvent.click(screen.getByTestId('inbox-filter-gmail-me'));
      await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(1));
      fireEvent.click(screen.getByTestId('inbox-row'));
      const frame = (await screen.findByTestId('inbox-body-frame')) as HTMLIFrameElement;
      expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
      expect(frame.getAttribute('srcdoc')).toContain('<b>Formatted</b>');
      expect(frame.getAttribute('srcdoc')).not.toContain('t.example');
      fireEvent.click(screen.getByTestId('inbox-show-images'));
      await waitFor(() => expect(screen.getByTestId('inbox-body-frame').getAttribute('srcdoc')).toContain('t.example'));
      fireEvent.click(screen.getByText('update.inbox.plainText'));
      expect(screen.getByTestId('inbox-body').textContent).toBe('Tomorrow at noon?\nThe usual place.');
    } finally {
      delete detail.html;
    }
  });

  it('keeps ads on their own page and moves a sender back to the inbox when the user says it is not an ad', async () => {
    const request = renderWith(<InboxPage />);
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    expect(screen.queryByText('Big sale')).toBeNull();
    expect(screen.getByTestId('inbox-folder-ads').textContent).toContain('1');
    fireEvent.click(screen.getByText('update.inbox.adsFolder'));
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(1));
    expect(screen.getByText('Big sale')).toBeTruthy();
    expect(screen.getByTestId('inbox-ads-note')).toBeTruthy();
    // Open it and correct the classification for this sender.
    request.mockImplementation(async (action: string, payload?: Record<string, unknown>): Promise<unknown> => {
      if (action === 'inboxRead') return { ...detail, key: String(payload?.key) };
      const next = state();
      if (action === 'inboxAdRule')
        next.messages = next.messages.map((row) =>
          row.key === payload?.key ? { ...row, isAd: payload?.ad === true } : row
        );
      return next;
    });
    fireEvent.click(screen.getByTestId('inbox-row'));
    await waitFor(() => expect(screen.getByTestId('inbox-ad-toggle').textContent).toBe('update.inbox.notAd'));
    fireEvent.click(screen.getByTestId('inbox-ad-toggle'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('inboxAdRule', { key: 'outlook-me:promo', ad: false }));
    await waitFor(() => expect(screen.getByTestId('inbox-ad-toggle').textContent).toBe('update.inbox.markAd'));
    expect(hooks.message.success).toHaveBeenCalledWith('update.inbox.movedToInbox');
  });

  it('offers actions on right-click, shows the result and filters starred mail', async () => {
    const request = renderWith(<InboxPage />);
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    request.mockImplementation(async (action: string, payload?: Record<string, unknown>): Promise<unknown> => {
      const next = state();
      if (action === 'inboxAction')
        next.messages = next.messages.map((row) =>
          row.key === payload?.key ? { ...row, unread: false, starred: true } : row
        );
      return next;
    });
    fireEvent.contextMenu(screen.getAllByTestId('inbox-row')[0]);
    fireEvent.click(await screen.findByTestId('inbox-menu-star'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('inboxAction', { key: 'outlook-me:new', action: 'star' }));
    await screen.findByTestId('inbox-starred');
    fireEvent.click(screen.getByText('update.inbox.starredFolder'));
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(1));
    expect(screen.getByTestId('inbox-row').textContent).toContain('Quarterly numbers');
  });

  it('leaves out archive and delete for Teams chats, and reports a failed action', async () => {
    const next = state();
    next.messages[0] = { ...next.messages[0], provider: 'teams' };
    const request = renderWith(<InboxPage />, next);
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    fireEvent.contextMenu(screen.getAllByTestId('inbox-row')[0]);
    await screen.findByTestId('inbox-menu-read');
    expect(screen.queryByTestId('inbox-menu-delete')).toBeNull();
    expect(screen.queryByTestId('inbox-menu-archive')).toBeNull();
    request.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByTestId('inbox-menu-read'));
    await waitFor(() => expect(hooks.message.error).toHaveBeenCalledWith('update.inbox.actionFailed'));
  });

  it('opens a Teams or WhatsApp chat at its newest message (bottom), but an email at the top', async () => {
    // jsdom has no layout: give the reading column a fixed size and a scroll position that can be set.
    const positions = new WeakMap<Element, number>();
    const restore = [
      ['scrollHeight', { get: (element: Element) => (isColumn(element) ? 1000 : 0) }],
      ['clientHeight', { get: (element: Element) => (isColumn(element) ? 300 : 0) }],
      [
        'scrollTop',
        {
          get: (element: Element) => positions.get(element) ?? 0,
          set: (element: Element, value: number) => positions.set(element, value),
        },
      ],
    ].map(([name, access]) => {
      const original = Object.getOwnPropertyDescriptor(Element.prototype, name as string);
      const { get, set } = access as { get: (e: Element) => number; set?: (e: Element, v: number) => void };
      Object.defineProperty(Element.prototype, name as string, {
        configurable: true,
        get(this: Element) {
          return get(this);
        },
        set(this: Element, value: number) {
          set?.(this, value);
        },
      });
      return () => original && Object.defineProperty(Element.prototype, name as string, original);
    });
    try {
      const next = state();
      next.messages[0] = { ...next.messages[0], provider: 'teams' };
      renderWith(<InboxPage />, next);
      await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
      fireEvent.click(screen.getAllByTestId('inbox-row')[0]);
      await screen.findByTestId('inbox-body');
      const column = screen.getByTestId('inbox-mail-column');
      await waitFor(() => expect(column.scrollTop).toBe(1000));

      fireEvent.click(screen.getByTestId('inbox-back'));
      await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
      fireEvent.click(screen.getAllByTestId('inbox-row')[1]);
      await screen.findByTestId('inbox-body');
      expect(screen.getByTestId('inbox-mail-column').scrollTop).toBe(0);
    } finally {
      restore.forEach((undo) => undo());
    }
  });

  it('marks an unread message as read when it is opened, and leaves read ones alone', async () => {
    const request = renderWith(<InboxPage />);
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId('inbox-row')[0]);
    await waitFor(() => expect(request).toHaveBeenCalledWith('inboxAction', { key: 'outlook-me:new', action: 'read' }));
    fireEvent.click(screen.getByTestId('inbox-back'));
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    request.mockClear();
    fireEvent.click(screen.getAllByTestId('inbox-row')[1]);
    await screen.findByTestId('inbox-reader');
    expect(request.mock.calls.some(([action]) => action === 'inboxAction')).toBe(false);
  });

  it('goes back to the list with Esc, but not while typing', async () => {
    renderWith(<InboxPage />);
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    fireEvent.click(screen.getAllByTestId('inbox-row')[0]);
    const text = await screen.findByTestId('fake-ai-input');
    fireEvent.keyDown(text, { key: 'Escape' });
    expect(screen.getByTestId('inbox-reader')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('inbox-reader')).toBeNull());
    expect(screen.getAllByTestId('inbox-row')).toHaveLength(2);
  });

  it('shows WhatsApp chats in green and offers QR sign-in when WhatsApp is not linked', async () => {
    const next = state();
    next.accounts.push({
      id: 'whatsapp-me',
      provider: 'whatsapp',
      email: 'WhatsApp',
      checkedAt: '2026-10-28T01:00:00Z',
      error: 'WhatsApp is not linked on this computer.',
    });
    next.messages[0] = { ...next.messages[0], provider: 'whatsapp', accountId: 'whatsapp-me', link: null };
    const request = renderWith(<InboxPage />, next);
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    expect(screen.getAllByTestId('inbox-mark-whatsapp').length).toBeGreaterThan(0);
    fireEvent.contextMenu(screen.getAllByTestId('inbox-row')[0]);
    await screen.findByTestId('inbox-menu-read');
    expect(screen.queryByTestId('inbox-menu-delete')).toBeNull();
    expect(screen.queryByTestId('inbox-menu-copy')).toBeNull();
    const signIn = screen.getByText('update.inbox.signInWhatsApp');
    fireEvent.click(signIn);
    await waitFor(() => expect(request).toHaveBeenCalledWith('inboxReconnect', { accountId: 'whatsapp-me' }));
  });

  it('lists the accounts with their state, signs Outlook in again and adds a mailbox from the Accounts dialog', async () => {
    const next = state();
    next.accounts.push({
      id: 'outlook-me#teams',
      provider: 'teams',
      email: 'me@outlook.com',
      checkedAt: '2026-10-28T01:00:00Z',
      error: null,
    });
    const request = renderWith(<InboxPage />, next);
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    // The failing Outlook mailbox offers a sign-in right in its warning too.
    expect(screen.getByTestId('inbox-sign-in')).toBeTruthy();
    fireEvent.click(screen.getByTestId('inbox-accounts'));
    const dialog = await screen.findByTestId('inbox-accounts-list');
    expect(dialog.textContent).toContain('update.inbox.accountBroken');
    expect(screen.getByTestId('inbox-account-gmail-me').textContent).toContain('update.inbox.accountOk');
    // Teams signs in with its Outlook connection, so it has no button of its own.
    expect(screen.getByTestId('inbox-account-outlook-me#teams').textContent).toContain(
      'update.inbox.accountTeamsShared:me@outlook.com'
    );
    expect(screen.queryByTestId('inbox-account-sign-in-outlook-me#teams')).toBeNull();
    fireEvent.click(screen.getByTestId('inbox-account-sign-in-outlook-me'));
    await waitFor(() => expect(request).toHaveBeenCalledWith('inboxReconnect', { accountId: 'outlook-me' }));
    expect(hooks.message.loading).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'update.inbox.signInMicrosoft:me@outlook.com' })
    );

    // Adding: the button waits for a real address, then adds it (work Outlook by default) and clears the field.
    const submit = screen.getByTestId('inbox-add-submit');
    const field = screen.getByTestId('inbox-add-email') as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'not an address' } });
    expect(submit.hasAttribute('disabled')).toBe(true);
    fireEvent.change(field, { target: { value: ' it@example.com ' } });
    await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
    fireEvent.click(submit);
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith('inboxAddAccount', { kind: 'outlook-work', email: 'it@example.com' })
    );
    await waitFor(() => expect(hooks.message.success).toHaveBeenCalledWith('update.inbox.added:it@example.com'));
    await waitFor(() => expect(field.value).toBe(''));
  });

  it('tells the user to connect a mailbox when none is connected', async () => {
    renderWith(<InboxPage />, {
      accounts: [],
      messages: [],
      newCount: 0,
      unreadCount: 0,
      seenAt: null,
      checking: false,
    });
    await waitFor(() => expect(screen.getByTestId('inbox-no-accounts')).toBeTruthy());
  });

  it('lets the user drag the assistant column wider or narrower, remembers it and uses it for an open message', async () => {
    const WIDTH_KEY = 'workbarn.inbox.assistantWidth';
    localStorage.removeItem(WIDTH_KEY);
    renderWith(<InboxPage />);
    await waitFor(() => expect(screen.getAllByTestId('inbox-row')).toHaveLength(2));
    const side = (): HTMLElement => screen.getByTestId('inbox-side-column');
    const width = (): string => (side().parentElement as HTMLElement).style.getPropertyValue('--inbox-side-width');
    expect(width()).toBe('680px');
    // The handle sits at the assistant's left edge: dragging it 120px to the left widens the assistant.
    const handle = side().firstElementChild as HTMLElement;
    expect(handle.className).toContain('cursor-col-resize');
    fireEvent.pointerDown(handle, { clientX: 800, button: 0, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 680 });
    await waitFor(() => expect(width()).toBe('800px'));
    expect(localStorage.getItem(WIDTH_KEY)).toBe('800');
    // Dragging right makes it narrower, but never below the minimum.
    fireEvent.pointerDown(side().firstElementChild as HTMLElement, { clientX: 500, button: 0, pointerId: 1 });
    fireEvent.pointerUp(window, { clientX: 1500 });
    await waitFor(() => expect(width()).toBe('360px'));
    // An open message uses the same width, with its own handle.
    fireEvent.click(screen.getAllByTestId('inbox-row')[1]);
    await screen.findByTestId('fake-ai');
    expect(width()).toBe('360px');
    expect((side().firstElementChild as HTMLElement).className).toContain('cursor-col-resize');
    localStorage.removeItem(WIDTH_KEY);
  });

  it('keeps the built-in browser ready, opens it when an agent uses it, and lets the user toggle it', async () => {
    renderWith(<InboxPage />);
    const browser = await screen.findByTestId('fake-browser');
    // Mounted but hidden, so the agent's first browser call has a page to control.
    expect(browser.dataset.open).toBe('false');
    act(() => hooks.browserActivity.current?.());
    expect(screen.getByTestId('fake-browser').dataset.open).toBe('true');
    fireEvent.click(screen.getByTestId('fake-browser-close'));
    expect(screen.getByTestId('fake-browser').dataset.open).toBe('false');
    fireEvent.click(screen.getByTestId('inbox-browser-toggle'));
    expect(screen.getByTestId('fake-browser').dataset.open).toBe('true');
  });

  it('uses Workbarn’s own browser when it is on: no hidden page, the assistant’s tab group, opens once for its own agent', async () => {
    let browserEvents: ((event: unknown) => void) | null = null;
    const request = vi.fn(
      async (action: string): Promise<unknown> => (action === 'browser' ? { engine: 'native' } : state())
    );
    window.workbarnAPI = {
      request,
      onBrowserEvent: (listener) => {
        browserEvents = listener;
        return () => {
          browserEvents = null;
        };
      },
    };
    resetBrowserEngine();
    resetBrowserReveal();
    await loadBrowserEngine();
    const work = (groupId: string, id: string): void =>
      act(() => browserEvents?.({ type: 'activity', entry: { id, groupId, actor: 'agent', status: 'running' } }));
    const forget = noteViewedConversation('assistant-conversation');
    try {
      render(
        <MemoryRouter>
          <SWRConfig value={{ provider: () => new Map() }}>
            <InboxPage />
          </SWRConfig>
        </MemoryRouter>
      );
      await screen.findByTestId('inbox-browser-toggle');
      // Closed means absent: the pages live in the main process, nothing has to stay mounted off-screen.
      expect(screen.queryByTestId('fake-browser')).toBeNull();
      expect(screen.queryByTestId('fake-native-browser')).toBeNull();

      // Agents of other conversations use the browser all day: that never opens it here (2026-12-21).
      act(() => hooks.browserActivity.current?.());
      work('other-conversation', 'a0');
      expect(screen.queryByTestId('fake-native-browser')).toBeNull();

      work('assistant-conversation', 'a1');
      expect(screen.getByTestId('fake-native-browser').dataset.group).toBe('assistant-conversation');
      fireEvent.click(screen.getByTestId('fake-native-browser-close'));
      // Closed by the user: the agent's next operations do not bring it back.
      work('assistant-conversation', 'a2');
      expect(screen.queryByTestId('fake-native-browser')).toBeNull();

      // An agent waiting for the user on a page brings the browser up as well, once per request.
      const ask = (id: string): void =>
        act(() =>
          browserEvents?.({
            type: 'tabs',
            groupId: 'assistant-conversation',
            tabs: [{ id: 't1', attention: { id, prompt: 'Sign in', kind: 'login' } }],
          })
        );
      ask('q1');
      expect(screen.getByTestId('fake-native-browser')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('fake-native-browser-close'));
      ask('q1');
      expect(screen.queryByTestId('fake-native-browser')).toBeNull();
      ask('q2');
      expect(screen.getByTestId('fake-native-browser')).toBeInTheDocument();
    } finally {
      forget();
      delete window.workbarnAPI;
      resetBrowserEngine();
    }
  });

  it('lets the user drag Workbarn’s own browser narrower or wider at its left edge and remembers it', async () => {
    const WIDTH_KEY = 'workbarn.inbox.browserWidth';
    localStorage.removeItem(WIDTH_KEY);
    window.workbarnAPI = {
      request: vi.fn(
        async (action: string): Promise<unknown> => (action === 'browser' ? { engine: 'native' } : state())
      ),
      onBrowserEvent: () => () => {},
    };
    resetBrowserEngine();
    await loadBrowserEngine();
    try {
      render(
        <MemoryRouter>
          <SWRConfig value={{ provider: () => new Map() }}>
            <InboxPage />
          </SWRConfig>
        </MemoryRouter>
      );
      fireEvent.click(await screen.findByTestId('inbox-browser-toggle'));
      const column = (): HTMLElement => screen.getByTestId('inbox-browser-column');
      const width = (): string => column().style.getPropertyValue('--inbox-browser-width');
      expect(width()).toBe('820px');
      expect(column()).toContainElement(screen.getByTestId('fake-native-browser'));
      // The handle sits at the browser's left edge: dragging it 300px right leaves more room for the assistant.
      const handle = column().firstElementChild as HTMLElement;
      expect(handle.className).toContain('cursor-col-resize');
      fireEvent.pointerDown(handle, { clientX: 1000, button: 0, pointerId: 1 });
      fireEvent.pointerUp(window, { clientX: 1300 });
      await waitFor(() => expect(width()).toBe('520px'));
      expect(localStorage.getItem(WIDTH_KEY)).toBe('520');
      // Dragging left widens it again; double-click goes back to the default.
      fireEvent.pointerDown(column().firstElementChild as HTMLElement, { clientX: 1000, button: 0, pointerId: 1 });
      fireEvent.pointerUp(window, { clientX: 600 });
      await waitFor(() => expect(width()).toBe('920px'));
      fireEvent.doubleClick(column().firstElementChild as HTMLElement);
      await waitFor(() => expect(width()).toBe('820px'));
    } finally {
      localStorage.removeItem(WIDTH_KEY);
      delete window.workbarnAPI;
      resetBrowserEngine();
    }
  });
});

const entry = (isActive: boolean) => (
  <SiderInboxEntry isMobile={false} isActive={isActive} collapsed={false} siderTooltipProps={{}} onClick={() => {}} />
);

describe('sidebar Messages entry', () => {
  afterEach(() => cleanup());

  it('shows the number of unread messages that are not ads', async () => {
    // The fixture has one unread message, one unread ad and one read message.
    renderWith(entry(false));
    await waitFor(() => expect(screen.getByTestId('desktop-inbox-badge').textContent).toBe('1'));
  });

  it('shows no number when everything is read, even if new messages arrived (only unread ads left)', async () => {
    const next = state();
    next.messages = next.messages.map((row) => (row.isAd ? row : { ...row, unread: false }));
    next.unreadCount = 0;
    next.newCount = 6;
    const request = renderWith(entry(false), next);
    await waitFor(() => expect(request).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId('desktop-inbox-badge')).toBeNull();
  });
});
