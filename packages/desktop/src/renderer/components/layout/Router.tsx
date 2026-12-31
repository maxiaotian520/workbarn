import React, { Suspense } from 'react';
import NativeBootstrap from '@renderer/pages/settings/Workbarn/NativeBootstrap';
import { HashRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import AppLoader from '@renderer/components/layout/AppLoader';
import DocumentTitle from '@renderer/components/layout/Navigation/DocumentTitle';
import { TabRoutesContext } from '@renderer/components/layout/Navigation/AppTabsContext';
import { useCrossSessionRateLimitNotice } from '@/renderer/hooks/system/useCrossSessionRateLimitNotice';
import { useAuth } from '@renderer/hooks/context/AuthContext';
import { TEAM_MODE_ENABLED } from '@/common/config/constants';
import { SCREEN_ASK_ANSWER_ROUTE, SCREEN_ASK_SELECT_ROUTE } from '@/common/types/screenAsk';
const WorkbarnModules = React.lazy(() => import('@renderer/pages/settings/Workbarn'));
const InboxPage = React.lazy(() => import('@renderer/pages/inbox'));
const IntelligencePage = React.lazy(() => import('@renderer/pages/intelligence'));
const Conversation = React.lazy(() => import('@renderer/pages/conversation'));
const Guid = React.lazy(() => import('@renderer/pages/guid'));
const AgentSettings = React.lazy(() => import('@renderer/pages/settings/AgentSettings'));
const AgentRepairPage = React.lazy(() => import('@renderer/pages/settings/AgentSettings/AgentRepairPage'));
const AssistantSettings = React.lazy(() => import('@renderer/pages/settings/AssistantSettings'));
const SkillsSettings = React.lazy(() => import('@renderer/pages/settings/SkillsSettings/SkillsHubSettings'));
const SkillDetailPage = React.lazy(() => import('@renderer/pages/settings/SkillsSettings/SkillDetailPage'));
const ToolsSettings = React.lazy(() => import('@renderer/pages/settings/ToolsSettings'));
const LibrarySettings = React.lazy(() => import('@renderer/pages/settings/LibrarySettings'));
const AppearanceSettings = React.lazy(() => import('@renderer/pages/settings/AppearanceSettings'));
const ModeSettings = React.lazy(() => import('@renderer/pages/settings/ModeSettings'));
const SystemSettings = React.lazy(() => import('@renderer/pages/settings/SystemSettings'));
const WebuiSettings = React.lazy(() => import('@renderer/pages/settings/WebuiSettings'));
const ArchivedSettings = React.lazy(() => import('@renderer/pages/settings/ArchivedSettings'));
const ExtensionSettingsPage = React.lazy(() => import('@renderer/pages/settings/ExtensionSettingsPage'));
const UsageSettings = React.lazy(() => import('@renderer/pages/settings/Workbarn/UpdateCenter/UsageSettings'));
const BrowserVaultSettings = React.lazy(
  () => import('@renderer/pages/settings/Workbarn/UpdateCenter/BrowserVaultSettings')
);
const LoginPage = React.lazy(() => import('@renderer/pages/login'));
const ComponentsShowcase = React.lazy(() => import('@renderer/pages/TestShowcase'));
const ScheduledTasksPage = React.lazy(() => import('@renderer/pages/cron/ScheduledTasksPage'));
const TaskDetailPage = React.lazy(() => import('@renderer/pages/cron/ScheduledTasksPage/TaskDetailPage'));
const TeamIndex = React.lazy(() => import('@renderer/pages/team'));
const BrowserWindowPage = React.lazy(
  () => import('@renderer/pages/conversation/Preview/browser/native/BrowserWindowPage')
);
const DeskAssistantPage = React.lazy(() => import('@renderer/pages/deskAssistant'));
const DeskConversationPage = React.lazy(() => import('@renderer/pages/deskAssistant/conversation'));
const ScreenAskSelectPage = React.lazy(() => import('@renderer/pages/screenAsk/SelectPage'));
const ScreenAskAnswerPage = React.lazy(() => import('@renderer/pages/screenAsk/AnswerPage'));

const withRouteFallback = (Component: React.LazyExoticComponent<React.ComponentType>) => (
  <Suspense fallback={<AppLoader />}>
    <Component />
  </Suspense>
);

/**
 * Legacy `/settings/capabilities?tab=tools` deep links now map to the standalone
 * Tools page; everything else (skills tab or no tab) lands on the Skills page.
 */
const CapabilitiesRedirect: React.FC = () => {
  const { search } = useLocation();
  const tab = new URLSearchParams(search).get('tab');
  return <Navigate to={tab === 'tools' ? '/settings/tools' : '/settings/skills'} replace />;
};

/**
 * `/code` used to be a separate Code start page. Code projects and ordinary projects are one list now, so old links
 * and saved tabs open the ordinary start page with the same navigation state.
 */
const CodeRedirect: React.FC = () => {
  const { state } = useLocation();
  return <Navigate to='/guid' replace state={state} />;
};

const ProtectedLayout: React.FC<{ layout: React.ReactElement }> = ({ layout }) => {
  const { status, user } = useAuth();
  // Mounted once for every authenticated route: the loop warning has to reach
  // the user even when they are looking at a THIRD conversation, which is the
  // whole reason it is a broadcast rather than an in-conversation banner.
  useCrossSessionRateLimitNotice(user?.id);

  if (status === 'checking') {
    return <AppLoader />;
  }

  if (status !== 'authenticated') {
    return <Navigate to='/login' replace />;
  }

  return (
    <>
      <NativeBootstrap />
      {React.cloneElement(layout)}
    </>
  );
};

const PanelRoute: React.FC<{ layout: React.ReactElement }> = ({ layout }) => {
  const { status } = useAuth();

  // Authenticated pages; the layout renders this table once per open tab (see TabbedOutlet).
  const appRoutes = (
    <>
      <Route index element={<Navigate to='/guid' replace />} />
      <Route path='/guid' element={withRouteFallback(Guid)} />
      <Route path='/code' element={<CodeRedirect />} />
      <Route path='/apps' element={withRouteFallback(WorkbarnModules)} />
      <Route path='/apps/:appId' element={withRouteFallback(WorkbarnModules)} />
      <Route path='/updates' element={withRouteFallback(WorkbarnModules)} />
      <Route path='/improvements' element={withRouteFallback(WorkbarnModules)} />
      <Route path='/workspace' element={withRouteFallback(WorkbarnModules)} />
      <Route path='/fleet' element={withRouteFallback(WorkbarnModules)} />
      <Route path='/inbox' element={withRouteFallback(InboxPage)} />
      <Route path='/intelligence' element={withRouteFallback(IntelligencePage)} />
      <Route path='/conversation/:id' element={withRouteFallback(Conversation)} />
      <Route
        path='/team/:id'
        element={TEAM_MODE_ENABLED ? withRouteFallback(TeamIndex) : <Navigate to='/guid' replace />}
      />
      <Route path='/settings/usage' element={withRouteFallback(UsageSettings)} />
      <Route path='/settings/vault' element={withRouteFallback(BrowserVaultSettings)} />
      <Route path='/settings/model' element={withRouteFallback(ModeSettings)} />
      <Route path='/assistants' element={withRouteFallback(AssistantSettings)} />
      {/* Assistants moved out of Settings to a top-level entry; keep a redirect
          so old deep links / back-nav still land on the new page. */}
      <Route path='/settings/assistants' element={<Navigate to='/assistants' replace />} />
      <Route path='/settings/agent' element={withRouteFallback(AgentSettings)} />
      <Route path='/settings/agent/:id/repair' element={withRouteFallback(AgentRepairPage)} />
      {/* Skills and Tools are top-level settings entries. */}
      <Route path='/settings/skills' element={withRouteFallback(SkillsSettings)} />
      <Route path='/settings/skills/import-history' element={withRouteFallback(SkillsSettings)} />
      <Route path='/settings/skills/detail/:skillName' element={withRouteFallback(SkillDetailPage)} />
      <Route path='/settings/tools' element={withRouteFallback(ToolsSettings)} />
      <Route path='/settings/library' element={withRouteFallback(LibrarySettings)} />
      {/* Legacy routes — the previous combined "Capabilities" page is now two pages. */}
      <Route path='/settings/capabilities' element={<CapabilitiesRedirect />} />
      <Route
        path='/settings/capabilities/skills/import-history'
        element={<Navigate to='/settings/skills/import-history' replace />}
      />
      <Route path='/settings/skills-hub' element={<Navigate to='/settings/skills' replace />} />
      <Route path='/settings/appearance' element={withRouteFallback(AppearanceSettings)} />
      <Route path='/settings/display' element={<Navigate to='/settings/appearance' replace />} />
      <Route path='/settings/webui' element={withRouteFallback(WebuiSettings)} />
      <Route path='/settings/archived' element={withRouteFallback(ArchivedSettings)} />
      <Route path='/settings/system' element={withRouteFallback(SystemSettings)} />
      <Route path='/settings/about' element={withRouteFallback(SystemSettings)} />
      <Route path='/settings/ext/:tabId' element={withRouteFallback(ExtensionSettingsPage)} />
      <Route path='/settings' element={<Navigate to='/settings/agent' replace />} />
      <Route path='/test/components' element={withRouteFallback(ComponentsShowcase)} />
      <Route path='/scheduled' element={withRouteFallback(ScheduledTasksPage)} />
      <Route path='/scheduled/:job_id' element={withRouteFallback(TaskDetailPage)} />
      <Route path='*' element={<Navigate to='/guid' replace />} />
    </>
  );

  return (
    <HashRouter>
      <DocumentTitle />
      <TabRoutesContext.Provider value={appRoutes}>
        <Routes>
          <Route
            path='/login'
            element={status === 'authenticated' ? <Navigate to='/guid' replace /> : withRouteFallback(LoginPage)}
          />
          {/* A standalone browser window: only the browser frame, without the app layout. */}
          <Route
            path='/browser-window'
            element={status === 'authenticated' ? withRouteFallback(BrowserWindowPage) : <AppLoader />}
          />
          {/* The desk assistant's own small window: the ball and its panels, without the app layout. */}
          <Route
            path='/desk-assistant'
            element={
              status === 'authenticated' ? (
                <Suspense fallback={null}>
                  <DeskAssistantPage />
                </Suspense>
              ) : null
            }
          />
          {/* The desk assistant's conversation window: one conversation in the normal chat, without the app layout. */}
          <Route
            path='/desk-conversation/:id?'
            element={
              status === 'authenticated' ? (
                <Suspense fallback={null}>
                  <DeskConversationPage />
                </Suspense>
              ) : null
            }
          />
          {/* 截图问 AI: the selection overlay of one display, and the answer bubble beside the marked spot. */}
          <Route
            path={SCREEN_ASK_SELECT_ROUTE}
            element={
              status === 'authenticated' ? (
                <Suspense fallback={null}>
                  <ScreenAskSelectPage />
                </Suspense>
              ) : null
            }
          />
          <Route
            path={SCREEN_ASK_ANSWER_ROUTE}
            element={
              status === 'authenticated' ? (
                <Suspense fallback={null}>
                  <ScreenAskAnswerPage />
                </Suspense>
              ) : null
            }
          />
          <Route path='*' element={<ProtectedLayout layout={layout} />} />
        </Routes>
      </TabRoutesContext.Provider>
    </HashRouter>
  );
};

export default PanelRoute;
