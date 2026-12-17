import React from 'react';
import { useLocation } from 'react-router-dom';
import UpdateCenter from './UpdateCenter';
import SelfImprovementPage, { AppsPage } from './SelfImprovementPage';
import WorkspacePanel from './WorkspacePanel';
import FleetPage from './Fleet';

/** Top-level desktop modules retain the existing conversation and settings routes. */
export default function WorkbarnModules(): React.ReactElement {
  const location = useLocation();
  if (location.pathname === '/apps' || location.pathname.startsWith('/apps/')) return <AppsPage />;
  if (location.pathname === '/fleet') return <FleetPage />;
  if (location.pathname === '/improvements') return <SelfImprovementPage />;
  return location.pathname === '/workspace' ? <WorkspacePanel /> : <UpdateCenter />;
}
