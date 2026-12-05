import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';
import type { DeskOpenTarget } from '@/common/platformTypes';

const hooks = vi.hoisted(() => ({
  navigate: vi.fn(),
  deskListener: null as null | ((target: unknown) => void),
  clickListener: null as null | ((payload: unknown) => void),
}));

vi.mock('react-router-dom', () => ({ useNavigate: () => hooks.navigate }));
vi.mock('@/common', () => ({
  ipcBridge: {
    notification: {
      clicked: {
        on: (listener: (payload: unknown) => void) => {
          hooks.clickListener = listener;
          return () => {
            hooks.clickListener = null;
          };
        },
      },
    },
    deskAssistant: {
      navigate: {
        on: (listener: (target: unknown) => void) => {
          hooks.deskListener = listener;
          return () => {
            hooks.deskListener = null;
          };
        },
      },
    },
  },
}));

import { deskTargetRoute, useNotificationClick } from '@renderer/hooks/system/notification/useNotificationClick';

describe('where the main window goes for a desk assistant item', () => {
  it('opens a conversation on its own route (which finds the page it lives on)', () => {
    expect(deskTargetRoute({ kind: 'conversation', conversationId: 'c1' })).toEqual({ path: '/conversation/c1' });
  });

  it('opens a message on the Messages page with that message asked for', () => {
    expect(deskTargetRoute({ kind: 'message', key: 'gmail-me:42' })).toEqual({
      path: '/inbox',
      state: { inboxMail: 'gmail-me:42' },
    });
  });

  it('opens the Messages page, and stays where it is for "home"', () => {
    expect([deskTargetRoute({ kind: 'inbox' }), deskTargetRoute({ kind: 'home' })]).toEqual([{ path: '/inbox' }, null]);
  });

  it('goes nowhere for a target without its id', () => {
    expect(deskTargetRoute({ kind: 'conversation', conversationId: '' })).toBeNull();
  });

  it('opens a scheduled task on its detail page', () => {
    expect(deskTargetRoute({ kind: 'cron', jobId: 'cron_01a2' })).toEqual({ path: '/scheduled/cron_01a2' });
  });

  it('opens an application on the application library, which shows the one it is asked for', () => {
    expect(deskTargetRoute({ kind: 'app', appId: 'shop' })).toEqual({ path: '/apps', state: { appId: 'shop' } });
  });

  it('goes nowhere for a scheduled task or an application without its id', () => {
    expect([deskTargetRoute({ kind: 'cron', jobId: '' }), deskTargetRoute({ kind: 'app', appId: '' })]).toEqual([
      null,
      null,
    ]);
  });
});

describe('the main window following the desk assistant', () => {
  const send = (target: DeskOpenTarget): void => hooks.deskListener?.(target);

  beforeEach(() => {
    hooks.navigate.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('goes to the conversation of a double-clicked task', () => {
    renderHook(() => useNotificationClick());
    send({ kind: 'conversation', conversationId: 'c9' });
    expect(hooks.navigate).toHaveBeenCalledWith('/conversation/c9', undefined);
  });

  it('opens the message of a double-clicked reminder, which the plain notification route could not carry', () => {
    renderHook(() => useNotificationClick());
    send({ kind: 'message', key: 'outlook-me:7' });
    expect(hooks.navigate).toHaveBeenCalledWith('/inbox', { state: { inboxMail: 'outlook-me:7' } });
  });

  it('opens the application a double-clicked application row names', () => {
    renderHook(() => useNotificationClick());
    send({ kind: 'app', appId: 'shop' });
    expect(hooks.navigate).toHaveBeenCalledWith('/apps', { state: { appId: 'shop' } });
  });

  it('opens the detail page of a double-clicked scheduled task', () => {
    renderHook(() => useNotificationClick());
    send({ kind: 'cron', jobId: 'j1' });
    expect(hooks.navigate).toHaveBeenCalledWith('/scheduled/j1', undefined);
  });

  it('stays on the current page when only the window was asked for', () => {
    renderHook(() => useNotificationClick());
    send({ kind: 'home' });
    expect(hooks.navigate).not.toHaveBeenCalled();
  });

  it('goes to the start page for 「新对话」 pressed in the desk assistant’s conversation window', () => {
    expect(deskTargetRoute({ kind: 'newConversation' })).toEqual({ path: '/guid' });
    renderHook(() => useNotificationClick());
    send({ kind: 'newConversation' });
    expect(hooks.navigate).toHaveBeenCalledWith('/guid', undefined);
  });

  it('still opens the conversation of a clicked notification', () => {
    renderHook(() => useNotificationClick());
    hooks.clickListener?.({ conversation_id: 'c3' });
    expect(hooks.navigate).toHaveBeenCalledWith('/conversation/c3');
  });

  it('stops listening when the layout goes away', () => {
    const { unmount } = renderHook(() => useNotificationClick());
    unmount();
    expect(hooks.deskListener).toBeNull();
  });
});
