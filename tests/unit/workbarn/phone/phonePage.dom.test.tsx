import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PhoneConversationView } from '@/common/types/phoneRemote';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));
vi.mock('@renderer/phone/phoneI18n', () => ({ setPhoneLanguage: vi.fn(async () => {}) }));

import PhoneApp from '@renderer/phone/PhoneApp';
import { mergeMessages } from '@renderer/phone/ConversationView';
import { withoutInteractive } from '@renderer/phone/phoneFormat';

const view: PhoneConversationView = {
  id: 'c1',
  title: 'Report',
  project: 'Sales',
  state: 'idle',
  updatedAt: 1,
  agent: 'Claude',
  messages: [
    { id: 'm1', role: 'user', text: 'Hello', createdAt: 1 },
    {
      id: 'm2',
      role: 'assistant',
      text: 'See [site](https://a.example) and ![pic](https://b.example/x.png)',
      createdAt: 2,
    },
  ],
  older: '',
  approvals: [],
  ask: [],
  activity: '',
  background: 0,
  canSend: true,
};

let paired: boolean;
let current: PhoneConversationView;
let posts: Array<{ path: string; body: unknown }>;

beforeEach(() => {
  paired = true;
  current = view;
  posts = [];
  window.history.replaceState(null, '', '/');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init?: RequestInit) => {
      const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
      if (init?.method === 'POST') {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        if (path === '/api/pair') paired = true;
        if (path === '/api/unpair') paired = false;
        return reply(200, {});
      }
      if (!paired) return reply(401, { error: 'unauthorized' });
      if (path === '/api/session') return reply(200, { device: 'iPhone', language: 'en-US' });
      if (path === '/api/conversations') return reply(200, [current]);
      return reply(200, current);
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const openChat = async (): Promise<void> => {
  render(<PhoneApp />);
  fireEvent.click(await screen.findByTestId('phone-conversation'));
  await screen.findByText('Hello');
};

describe('phone page', () => {
  it('trades the code in the address for access and removes it from the address', async () => {
    paired = false;
    window.location.hash = '#pair=one-time';
    render(<PhoneApp />);
    expect(await screen.findByTestId('phone-conversation')).toBeTruthy();
    expect(posts).toEqual([{ path: '/api/pair', body: { code: 'one-time' } }]);
    expect(window.location.hash).toBe('');
  });

  it('explains how to pair when the computer refuses the phone', async () => {
    paired = false;
    render(<PhoneApp />);
    expect(await screen.findByTestId('phone-unpaired')).toBeTruthy();
  });

  it('shows messages and sends one; pictures of other sites are not loaded', async () => {
    await openChat();
    expect(document.querySelector('img')).toBeNull();
    expect(screen.getByText('site').getAttribute('href')).toBe('https://a.example');
    fireEvent.change(screen.getByLabelText('phone.placeholder'), { target: { value: ' go on ' } });
    fireEvent.click(screen.getByLabelText('phone.send'));
    await waitFor(() => expect(posts).toEqual([{ path: '/api/conversations/c1/messages', body: { text: 'go on' } }]));
    await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>('phone.placeholder').value).toBe(''));
  });

  it('approves a request and stops the agent', async () => {
    current = {
      ...view,
      state: 'approval',
      approvals: [{ id: 'a1', title: 'Run', detail: 'dir', options: [{ value: 'proceed_once', label: 'Allow' }] }],
    };
    await openChat();
    fireEvent.click(screen.getByText('Allow'));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      path: '/api/conversations/c1/approve',
      body: { approval: 'a1', value: 'proceed_once' },
    });
    await waitFor(() => expect(screen.getByLabelText<HTMLButtonElement>('phone.stop').disabled).toBe(false));
    fireEvent.click(screen.getByLabelText('phone.stop'));
    await waitFor(() => expect(posts[1]?.path).toBe('/api/conversations/c1/stop'));
  });

  it('answers the questions a reply ends with as a message', async () => {
    current = {
      ...view,
      state: 'waiting',
      ask: [{ question: 'Which?', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] as never,
    };
    await openChat();
    fireEvent.click(screen.getByText('B'));
    fireEvent.click(screen.getByText('phone.submit'));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.stringify(posts[0].body)).toMatch(/phone\.answerHeading.*Which\?.*B/);
  });
});

describe('helpers', () => {
  const row = (id: string, at: number) => ({ id, role: 'user' as const, text: id, createdAt: at });
  it('keeps older messages while the page still connects to them', () => {
    const old = [row('a', 1), row('b', 2)];
    expect(mergeMessages(old, [row('b', 2), row('c', 3)]).rows.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(mergeMessages(old, [row('x', 9)])).toEqual({ rows: [row('x', 9)], joined: false });
  });
  it('replaces interactive views by a note, also while one is still being written', () => {
    expect(withoutInteractive('a\n```openui-lang\nroot = X\n```\nb', 'note')).toBe('a\n*note*\nb');
    expect(withoutInteractive('a\n```openui-lang\nroot', 'note')).toBe('a\n*note*');
    expect(withoutInteractive('```ts\nx\n```', 'note')).toBe('```ts\nx\n```');
  });
});
