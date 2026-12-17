import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  MemoryRouter,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
  type Location,
} from 'react-router-dom';
import { SWRConfig } from 'swr';
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/renderer/pages/conversation/utils/conversationCache', () => ({
  getConversationOrNull: vi.fn(async (id: string) => ({ id, name: 'Chat ' + id })),
}));
vi.mock('@/common', () => ({ ipcBridge: { team: { get: { invoke: vi.fn(async () => ({ name: 'Team' })) } } } }));
import TabbedOutlet from '@/renderer/components/layout/Navigation/TabbedOutlet';
import { TabRoutesContext, useAppTab } from '@/renderer/components/layout/Navigation/AppTabsContext';
import {
  appIdOfPath,
  appTabPath,
  MAX_APP_TABS,
  removeTab,
  replaceTabState,
  TAB_SWITCH_STATE,
  tabKeyForPath,
  upsertTab,
} from '@/renderer/components/layout/Navigation/tabModel';

const loc = (pathname: string, state: unknown = null, key = pathname): Location => ({
  pathname,
  search: '',
  hash: '',
  state,
  key,
});

describe('tab model', () => {
  it('gives each page its own tab, groups settings and skips redirect-only paths', () => {
    expect(tabKeyForPath('/conversation/a')).toBe('/conversation/a');
    expect(tabKeyForPath('/guid')).toBe('/guid');
    expect(tabKeyForPath('/updates')).toBe('/updates');
    expect(tabKeyForPath('/scheduled/job-1')).toBe('/scheduled/job-1');
    expect(tabKeyForPath('/settings/agent')).toBe('settings');
    expect(tabKeyForPath('/settings/tools')).toBe('settings');
    for (const path of ['/', '/settings', '/settings/display', '/settings/capabilities', '/conversation/', '/unknown'])
      expect(tabKeyForPath(path)).toBeNull();
  });
  it('activates an existing tab and keeps its location on a plain tab switch', () => {
    let tabs = upsertTab([], loc('/conversation/a', { scrollTo: 1 }), 1);
    tabs = upsertTab(tabs, loc('/guid'), 2);
    tabs = upsertTab(tabs, loc('/conversation/a', TAB_SWITCH_STATE, 'switch'), 3);
    expect(tabs.map((tab) => tab.key)).toEqual(['/conversation/a', '/guid']);
    expect(tabs[0]).toMatchObject({ usedAt: 3, location: { key: '/conversation/a', state: { scrollTo: 1 } } });
    tabs = upsertTab(tabs, loc('/guid', { resetAssistant: true }, 'fresh'), 4);
    expect(tabs[1].location.state).toEqual({ resetAssistant: true });
    tabs = upsertTab(tabs, loc('/settings/agent'), 5);
    tabs = upsertTab(tabs, loc('/settings/tools'), 6);
    expect(tabs.filter((tab) => tab.key === 'settings')).toHaveLength(1);
    expect(tabs.find((tab) => tab.key === 'settings')?.location.pathname).toBe('/settings/tools');
  });
  it('closes the least recently used tab beyond the limit and never the active one', () => {
    let tabs = upsertTab([], loc('/conversation/0'), 1);
    for (let index = 1; index < MAX_APP_TABS; index++) tabs = upsertTab(tabs, loc('/conversation/' + index), index + 1);
    tabs = upsertTab(tabs, loc('/conversation/0', TAB_SWITCH_STATE), 50);
    tabs = upsertTab(tabs, loc('/updates'), 51);
    expect(tabs).toHaveLength(MAX_APP_TABS);
    expect(tabs.some((tab) => tab.key === '/conversation/1')).toBe(false);
    expect(tabs.some((tab) => tab.key === '/conversation/0')).toBe(true);
    expect(tabs.at(-1)?.key).toBe('/updates');
  });
  it('lets a page take over another tab in place instead of opening a second one', () => {
    let tabs = upsertTab([], loc('/conversation/a'), 1);
    tabs = upsertTab(tabs, loc('/guid'), 2);
    tabs = upsertTab(tabs, loc('/team/team-view', replaceTabState('/conversation/a')), 3);
    expect(tabs.map((tab) => tab.key)).toEqual(['/team/team-view', '/guid']);
    expect(tabs[0]).toMatchObject({ usedAt: 3, location: { pathname: '/team/team-view', state: null } });
  });
  it.each([
    ['/conversation/a', '/guid', '/team/team-view', '/updates'],
    ['/team/team-view', '/conversation/a', '/guid', '/updates'],
  ])('moves an existing team into the source position for tab order %j', (...paths) => {
    const tabs = paths.reduce(
      (opened, path, index) => upsertTab(opened, loc(path), index),
      upsertTab([], loc('/apps'), 0)
    );
    const next = upsertTab(tabs, loc('/team/team-view', replaceTabState('/conversation/a')), 10);
    expect(next.map((tab) => tab.key)).toEqual(['/apps', '/team/team-view', '/guid', '/updates']);
    expect(next[1]).toMatchObject({ usedAt: 10, location: { pathname: '/team/team-view', state: null } });
  });
  it('hands the rest of the navigation state to the page that takes over the tab', () => {
    let tabs = upsertTab([], loc('/apps'), 1);
    tabs = upsertTab(tabs, loc('/conversation/lab'), 2);
    const state = { ...replaceTabState('/conversation/lab'), appId: 'app_lab', appConversation: 'lab' };
    const next = upsertTab(tabs, loc('/apps', state), 3);
    expect(next.map((tab) => tab.key)).toEqual(['/apps']);
    expect(next[0].location.state).toEqual({ appId: 'app_lab', appConversation: 'lab' });
  });
  it('opens a new team when the source tab was already closed and consumes the replacement state', () => {
    const tabs = upsertTab([], loc('/guid'), 1);
    const next = upsertTab(tabs, loc('/team/team-view', replaceTabState('/conversation/gone')), 2);
    expect(next.map((tab) => tab.key)).toEqual(['/guid', '/team/team-view']);
    expect(next[1]).toMatchObject({ usedAt: 2, location: { state: null } });
  });
  it('activates an existing team in place when the source was closed and preserves other navigation state', () => {
    let tabs = upsertTab([], loc('/team/team-view'), 1);
    tabs = upsertTab(tabs, loc('/guid'), 2);
    const next = upsertTab(tabs, loc('/team/team-view', { ...replaceTabState('/conversation/gone'), scrollTo: 1 }), 3);
    expect(next.map((tab) => tab.key)).toEqual(['/team/team-view', '/guid']);
    expect(next[0]).toMatchObject({ usedAt: 3, location: { state: { scrollTo: 1 } } });
  });
  it('keeps a team that replaces itself and consumes the replacement state', () => {
    const tabs = upsertTab([], loc('/team/team-view'), 1);
    const next = upsertTab(tabs, loc('/team/team-view', replaceTabState('/team/team-view')), 2);
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ key: '/team/team-view', usedAt: 2, location: { state: null } });
  });
  it('opens every installed app in its own tab, beside the app list', () => {
    let tabs = upsertTab([], loc('/apps'), 1);
    tabs = upsertTab(tabs, loc(appTabPath('app_cad')), 2);
    tabs = upsertTab(tabs, loc(appTabPath('app_lab')), 3);
    tabs = upsertTab(tabs, loc(appTabPath('app_cad'), TAB_SWITCH_STATE), 4);
    expect(tabs.map((tab) => tab.key)).toEqual(['/apps', '/apps/app_cad', '/apps/app_lab']);
    expect(tabs[1].usedAt).toBe(4);
  });
  it('reads the app back from its route, and nothing from other pages', () => {
    expect(appIdOfPath(appTabPath('a b/c'))).toBe('a b/c');
    expect(appIdOfPath('/apps/app_cad')).toBe('app_cad');
    for (const path of ['/apps', '/apps/', '/conversation/x', '/apps/%E0%A4%A']) expect(appIdOfPath(path)).toBeNull();
  });
  it('picks the most recently used tab after closing one', () => {
    const tabs = [
      { key: '/a', location: loc('/a'), usedAt: 3 },
      { key: '/b', location: loc('/b'), usedAt: 5 },
      { key: '/c', location: loc('/c'), usedAt: 4 },
    ];
    expect(removeTab(tabs, '/b')).toEqual({ tabs: [tabs[0], tabs[2]], next: tabs[2] });
    expect(removeTab([tabs[0]], '/a').next).toBeNull();
  });
});

let navigateTo: (path: string, state?: unknown) => void = () => undefined;
function Navigator(): null {
  const navigate = useNavigate();
  navigateTo = (path, state) => navigate(path, { state });
  return null;
}
function Counter({ name }: { name: string }): React.ReactElement {
  const [count, setCount] = useState(0);
  const location = useLocation();
  const { active } = useAppTab();
  return (
    <div data-testid={'page-' + name}>
      <span data-testid={'count-' + name}>{count}</span>
      <span data-testid={'path-' + name}>{location.pathname}</span>
      <span data-testid={'active-' + name}>{String(active)}</span>
      <span role='presentation' data-testid={'inc-' + name} onClick={() => setCount((value) => value + 1)} />
    </div>
  );
}
function AppPage(): React.ReactElement {
  const { appId } = useParams();
  const { active } = useAppTab();
  return <span data-testid={'app-' + appId}>{String(active)}</span>;
}
const routes = (
  <>
    <Route index element={<Navigate to='/guid' replace />} />
    <Route path='/guid' element={<Counter name='guid' />} />
    <Route path='/updates' element={<Counter name='updates' />} />
    <Route path='/conversation/:id' element={<Counter name='chat' />} />
    <Route path='/team/:id' element={<Counter name='team' />} />
    <Route path='/apps' element={<Counter name='apps' />} />
    <Route path='/apps/:appId' element={<AppPage />} />
  </>
);
const renderTabs = (initial = '/'): ReturnType<typeof render> =>
  render(
    <MemoryRouter initialEntries={[initial]}>
      <SWRConfig value={{ provider: () => new Map() }}>
        <TabRoutesContext.Provider value={routes}>
          <Navigator />
          {/* Mirrors Router.tsx: the layout sits on a splat route and hosts the per-tab tables. */}
          <Routes>
            <Route path='*' element={<TabbedOutlet />} />
          </Routes>
        </TabRoutesContext.Provider>
      </SWRConfig>
    </MemoryRouter>
  );

const openTabPaths = (): Array<string | null> =>
  Array.from(document.querySelectorAll('[data-app-tab]'), (element) => element.getAttribute('data-app-tab'));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TabbedOutlet', () => {
  it('keeps earlier pages mounted with their own state and location', async () => {
    const warn = vi.spyOn(console, 'warn');
    renderTabs();
    expect(screen.getByTestId('path-guid').textContent).toBe('/guid');
    fireEvent.click(screen.getByTestId('inc-guid'));
    fireEvent.click(screen.getByTestId('inc-guid'));
    act(() => navigateTo('/updates'));
    expect(screen.getByTestId('active-guid').textContent).toBe('false');
    expect(screen.getByTestId('path-guid').textContent).toBe('/guid');
    expect(screen.getByTestId('active-updates').textContent).toBe('true');
    fireEvent.click(screen.getByText('conversation.welcome.newConversation'));
    expect(screen.getByTestId('count-guid').textContent).toBe('2');
    expect(screen.getByTestId('active-guid').textContent).toBe('true');
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(warn.mock.calls.filter((call) => String(call[0]).includes('Routes'))).toEqual([]);
  });
  it('shows conversation names and closes the active tab onto the last used one', async () => {
    renderTabs('/updates');
    act(() => navigateTo('/conversation/x'));
    expect(await screen.findByText('Chat x')).toBeTruthy();
    const closeIcons = document.querySelectorAll('.arco-tabs-close-icon');
    expect(closeIcons).toHaveLength(2);
    fireEvent.click(closeIcons[1]);
    expect(screen.queryByTestId('page-chat')).toBeNull();
    expect(screen.getByTestId('active-updates').textContent).toBe('true');
  });
  it.each([false, true])(
    'replaces the conversation in place and activates the team (already open: %s)',
    (alreadyOpen) => {
      renderTabs('/conversation/x');
      act(() => navigateTo('/updates'));
      if (alreadyOpen) act(() => navigateTo('/team/t1'));
      act(() => navigateTo('/team/t1', replaceTabState('/conversation/x')));
      expect(openTabPaths()).toEqual(['/team/t1', '/updates']);
      expect(screen.getByTestId('active-team').textContent).toBe('true');
      expect(screen.queryByTestId('page-chat')).toBeNull();
    }
  );
  it('reopens the converted team after closing its tab', () => {
    renderTabs('/conversation/x');
    act(() => navigateTo('/updates'));
    act(() => navigateTo('/team/t1', replaceTabState('/conversation/x')));
    fireEvent.click(document.querySelectorAll('.arco-tabs-close-icon')[0]);
    expect(screen.queryByTestId('page-team')).toBeNull();
    act(() => navigateTo('/team/t1'));
    expect(openTabPaths()).toEqual(['/updates', '/team/t1']);
    expect(screen.getByTestId('active-team').textContent).toBe('true');
  });
  it('opens the converted team directly after the tab host is remounted', () => {
    const view = renderTabs('/conversation/x');
    act(() => navigateTo('/team/t1', replaceTabState('/conversation/x')));
    view.unmount();
    renderTabs('/team/t1');
    expect(openTabPaths()).toEqual(['/team/t1']);
    expect(screen.getByTestId('active-team').textContent).toBe('true');
    expect(screen.queryByTestId('page-chat')).toBeNull();
  });
  it('keeps several apps open at once, each in a tab named after it', async () => {
    const request = vi.fn(async () => [
      { id: 'app_cad', name: 'CAD' },
      { id: 'app_lab', name: 'Lab' },
    ]);
    Object.assign(window, { workbarnAPI: { request } });
    renderTabs('/apps');
    act(() => navigateTo('/apps/app_cad'));
    act(() => navigateTo('/apps/app_lab'));
    expect(openTabPaths()).toEqual(['/apps', '/apps/app_cad', '/apps/app_lab']);
    // The app in the background tab stays mounted (its view is parked, not closed).
    expect(screen.getByTestId('app-app_cad').textContent).toBe('false');
    expect(screen.getByTestId('app-app_lab').textContent).toBe('true');
    expect(await screen.findByText('CAD')).toBeTruthy();
    expect(await screen.findByText('Lab')).toBeTruthy();
    fireEvent.click(screen.getByText('CAD'));
    expect(screen.getByTestId('app-app_cad').textContent).toBe('true');
    expect(screen.getByTestId('app-app_lab').textContent).toBe('false');
    Reflect.deleteProperty(window, 'workbarnAPI');
  });
  it('falls back to a plain outlet outside the tabbed router', () => {
    render(
      <MemoryRouter initialEntries={['/guid']}>
        <TabbedOutlet />
      </MemoryRouter>
    );
    expect(screen.queryByTestId('app-tabs')).toBeNull();
  });
});
