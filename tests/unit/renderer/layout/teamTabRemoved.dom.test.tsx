import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { SWRConfig } from 'swr';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: vi.fn(async () => null),
}));
vi.mock('@renderer/hooks/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));

const bus = vi.hoisted(() => {
  const subscribe =
    <T,>(listeners: Set<(event: T) => void>) =>
    (listener: (event: T) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
  return {
    existing: new Set<string>(),
    removed: new Set<(event: { team_id: string }) => void>(),
    reconnected: new Set<() => void>(),
    subscribe,
  };
});

vi.mock('@/common', async () => {
  const { BackendHttpError } = await import('@/common/adapter/httpBridge');
  return {
    ipcBridge: {
      team: {
        get: {
          invoke: vi.fn(async ({ id }: { id: string }) => {
            if (!bus.existing.has(id))
              throw new BackendHttpError({ method: 'GET', path: '/api/teams/' + id, status: 404, body: '' });
            return { id, name: 'Team ' + id, assistants: [] };
          }),
        },
        list: { invoke: vi.fn(async () => [...bus.existing].map((id) => ({ id, name: id, assistants: [] }))) },
        remove: { invoke: vi.fn(async ({ id }: { id: string }) => void bus.existing.delete(id)) },
        removed: { on: bus.subscribe(bus.removed) },
        listChanged: { on: () => () => undefined },
        created: { on: () => () => undefined },
        renamed: { on: () => () => undefined },
      },
      realtime: { reconnected: { on: bus.subscribe(bus.reconnected) } },
    },
  };
});
vi.mock('@/renderer/pages/team/TeamPage', () => ({
  default: ({ team }: { team: { id: string } }) => <div data-testid={'team-page-' + team.id} />,
}));

import TabbedOutlet from '@/renderer/components/layout/Navigation/TabbedOutlet';
import { TabRoutesContext } from '@/renderer/components/layout/Navigation/AppTabsContext';
import TeamIndex from '@/renderer/pages/team';
import { useTeamList } from '@/renderer/pages/team/hooks/useTeamList';
import { notifyTeamRemoved } from '@/renderer/pages/team/utils/teamRemovedSignal';

let navigateTo: (path: string) => void = () => undefined;
function Navigator(): React.ReactElement {
  const navigate = useNavigate();
  navigateTo = (path) => navigate(path);
  return <span data-testid='path'>{useLocation().pathname}</span>;
}

const routes = (
  <>
    <Route path='/guid' element={<div data-testid='page-guid' />} />
    <Route path='/updates' element={<div data-testid='page-updates' />} />
    <Route path='/team/:id' element={<TeamIndex />} />
  </>
);

/** Real tab host, mirroring Router.tsx: the layout sits on a splat route and hosts the per-tab tables. */
const renderTabs = (initial: string) =>
  render(
    <MemoryRouter initialEntries={[initial]}>
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <TabRoutesContext.Provider value={routes}>
          <Navigator />
          <Routes>
            <Route path='*' element={<TabbedOutlet />} />
          </Routes>
        </TabRoutesContext.Provider>
      </SWRConfig>
    </MemoryRouter>
  );

const openTabPaths = (): Array<string | null> =>
  Array.from(document.querySelectorAll('[data-app-tab]'), (element) => element.getAttribute('data-app-tab'));

const broadcastRemoved = (teamId: string) =>
  act(() => {
    for (const listener of bus.removed) listener({ team_id: teamId });
  });

/** Open /updates, then /guid, then the team, so /guid is the most recently used other tab. */
const openTeamAfterOthers = async (teamId: string) => {
  bus.existing.add(teamId);
  renderTabs('/updates');
  act(() => navigateTo('/guid'));
  act(() => navigateTo('/team/' + teamId));
  await screen.findByTestId('team-page-' + teamId);
};

afterEach(() => {
  cleanup();
  bus.existing.clear();
  bus.removed.clear();
  bus.reconnected.clear();
});

describe('deleting a team that is open in a tab', () => {
  it('closes the visible team tab once, even when both the local delete and the broadcast report it', async () => {
    await openTeamAfterOthers('t1');
    act(() => notifyTeamRemoved('t1'));
    broadcastRemoved('t1');
    expect(openTabPaths()).toEqual(['/updates', '/guid']);
    // One close only: it lands on the last used tab and does not go on to close that one too.
    expect(screen.getByTestId('path').textContent).toBe('/guid');
  });

  it('closes a background team tab without moving away from the visible page', async () => {
    await openTeamAfterOthers('t1');
    act(() => navigateTo('/updates'));
    act(() => notifyTeamRemoved('t1'));
    expect(openTabPaths()).toEqual(['/updates', '/guid']);
    expect(screen.getByTestId('path').textContent).toBe('/updates');
  });

  it('keeps the tab when a different team is deleted', async () => {
    await openTeamAfterOthers('t1');
    act(() => notifyTeamRemoved('t2'));
    broadcastRemoved('t2');
    expect(openTabPaths()).toEqual(['/updates', '/guid', '/team/t1']);
  });

  it('closes the tab after reconnecting when the removal broadcast was missed', async () => {
    await openTeamAfterOthers('t1');
    // Deleted by another client while this window's socket was down: no event arrives here.
    bus.existing.delete('t1');
    act(() => {
      for (const listener of bus.reconnected) listener();
    });
    await waitFor(() => expect(openTabPaths()).toEqual(['/updates', '/guid']));
  });
});

describe('deleting the open team outside the tab host', () => {
  it('leaves the deleted team page for the new conversation page', async () => {
    bus.existing.add('t1');
    render(
      <MemoryRouter initialEntries={['/team/t1']}>
        <SWRConfig value={{ provider: () => new Map() }}>
          <Navigator />
          <Routes>{routes}</Routes>
        </SWRConfig>
      </MemoryRouter>
    );
    await screen.findByTestId('team-page-t1');
    act(() => notifyTeamRemoved('t1'));
    expect(screen.getByTestId('path').textContent).toBe('/guid');
  });
});

describe('useTeamList.removeTeam', () => {
  it('signals open team pages as soon as the delete succeeds, without waiting for the broadcast', async () => {
    bus.existing.add('t1');
    const heard = vi.fn();
    const { onTeamRemoved } = await import('@/renderer/pages/team/utils/teamRemovedSignal');
    const unsubscribe = onTeamRemoved(heard);
    const { result } = renderHook(() => useTeamList(), {
      wrapper: ({ children }) => <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>,
    });
    await waitFor(() => expect(result.current.teams).toHaveLength(1));
    await act(() => result.current.removeTeam('t1'));
    expect(heard).toHaveBeenCalledWith('t1');
    unsubscribe();
  });
});
