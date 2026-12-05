import React, { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { Outlet, Routes, useLocation, useNavigate, type Location } from 'react-router-dom';
import AppErrorBoundary from './AppErrorBoundary';
import { AppTabContext, TabRoutesContext, type AppTabHandle } from './AppTabsContext';
import TabBar from './TabBar';
import { removeTab, tabKeyForPath, TAB_SWITCH_STATE, upsertTab, type AppTab } from './tabModel';

const pathOf = (location: Location): string => location.pathname + location.search + location.hash;

/**
 * Keeps every opened page mounted in its own tab. Each tab renders the shared route table
 * against its own frozen location, so hidden pages keep their state and never see the
 * active tab's URL. Redirect-only paths render transiently without becoming a tab.
 */
export default function TabbedOutlet(): React.ReactElement {
  const routes = useContext(TabRoutesContext);
  const location = useLocation();
  const navigate = useNavigate();
  const [tabs, setTabs] = useState<AppTab[]>([]);
  const [seen, setSeen] = useState<Location | null>(null);
  const clock = useRef(0);
  let current = tabs;
  // Derive the tab list from the location during render so the new tab paints in the same frame.
  if (routes && seen !== location) {
    current = upsertTab(tabs, location, ++clock.current);
    setSeen(location);
    setTabs(current);
  }
  const tabsRef = useRef(current);
  tabsRef.current = current;
  const activeKey = tabKeyForPath(location.pathname);

  const select = useCallback(
    (tab: AppTab) => {
      if (tab.key !== activeKey) navigate(pathOf(tab.location), { state: TAB_SWITCH_STATE });
    },
    [activeKey, navigate]
  );
  const close = useCallback(
    (key: string) => {
      const { tabs: rest, next } = removeTab(tabsRef.current, key);
      setTabs(rest);
      if (key !== activeKey) return;
      if (next) navigate(pathOf(next.location), { state: TAB_SWITCH_STATE });
      else navigate('/guid');
    },
    [activeKey, navigate]
  );
  const handles = useMemo(() => {
    const result = new Map<string, AppTabHandle>();
    for (const tab of current) result.set(tab.key, { active: tab.key === activeKey, close: () => close(tab.key) });
    return result;
  }, [current, activeKey, close]);

  if (!routes) return <Outlet />;
  return (
    <>
      <TabBar tabs={current} activeKey={activeKey} onSelect={select} onClose={close} />
      <div className='flex flex-col flex-1 min-h-0'>
        {current.map((tab) => (
          <div
            key={tab.key}
            data-app-tab={tab.key}
            className='flex-col flex-1 min-h-0'
            style={{ display: tab.key === activeKey ? 'flex' : 'none' }}
          >
            <AppTabContext.Provider value={handles.get(tab.key)!}>
              <AppErrorBoundary place={tab.key}>
                <Routes location={tab.location}>{routes}</Routes>
              </AppErrorBoundary>
            </AppTabContext.Provider>
          </div>
        ))}
        {!activeKey && <Routes>{routes}</Routes>}
      </div>
    </>
  );
}
