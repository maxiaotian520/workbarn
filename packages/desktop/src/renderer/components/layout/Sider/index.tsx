import classNames from 'classnames';
import { Button } from '@arco-design/web-react';
import { Application, Monitor, Toolkit } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { usePreviewContext } from '@renderer/pages/conversation/Preview/context/PreviewContext';
import { cleanupSiderTooltips, getSiderTooltipProps } from '@renderer/utils/ui/siderTooltip';
import { useAuth } from '@renderer/hooks/context/AuthContext';
import { useLayoutContext } from '@renderer/hooks/context/LayoutContext';
import { blurActiveElement } from '@renderer/utils/ui/focus';
import { useThemeContext } from '@renderer/hooks/context/ThemeContext';
import {
  SiderToolbar,
  SiderSearchEntry,
  SiderScheduledEntry,
  SiderInboxEntry,
  SiderIntelligenceEntry,
} from './SiderNav';
import SiderFooter from './SiderFooter';
import TeamSiderSection from './TeamSiderSection';
import siderStyles from './Sider.module.css';
import { isSettingsPath } from '../Navigation/settingsRoutes';

const WorkspaceGroupedHistory = React.lazy(() => import('@renderer/pages/conversation/GroupedHistory'));
const SettingsSider = React.lazy(() => import('@renderer/pages/settings/components/SettingsSider'));

interface SiderProps {
  onSessionClick?: () => void;
  collapsed?: boolean;
}

const Sider: React.FC<SiderProps> = ({ onSessionClick, collapsed = false }) => {
  const { t } = useTranslation();
  const layout = useLayoutContext();
  const isMobile = layout?.isMobile ?? false;
  const location = useLocation();
  const { pathname, search, hash } = location;

  const navigate = useNavigate();
  const { closePreview, clearPreviewForScope } = usePreviewContext();
  const { logout, status } = useAuth();
  const { theme, setTheme } = useThemeContext();
  const [isBatchMode, setIsBatchMode] = useState(false);
  const isSettings = isSettingsPath(pathname);
  const lastNonSettingsPathRef = useRef('/guid');
  const showLogout =
    typeof window !== 'undefined' && !(window as { electronAPI?: unknown }).electronAPI && status === 'authenticated';

  useEffect(() => {
    if (!isSettingsPath(pathname)) {
      lastNonSettingsPathRef.current = `${pathname}${search}${hash}`;
    }
  }, [pathname, search, hash]);

  const handleNewChat = () => {
    cleanupSiderTooltips();
    blurActiveElement();
    closePreview();
    setIsBatchMode(false);
    Promise.resolve(navigate('/guid', { state: { resetAssistant: true } })).catch((error) => {
      console.error('Navigation failed:', error);
    });
    if (onSessionClick) {
      onSessionClick();
    }
  };

  const handleSettingsClick = () => {
    cleanupSiderTooltips();
    blurActiveElement();
    if (isSettings) {
      const target = lastNonSettingsPathRef.current || '/guid';
      Promise.resolve(navigate(target)).catch((error) => {
        console.error('Navigation failed:', error);
      });
    } else {
      Promise.resolve(navigate('/settings/agent')).catch((error) => {
        console.error('Navigation failed:', error);
      });
    }
    if (onSessionClick) {
      onSessionClick();
    }
  };

  const handleConversationSelect = () => {
    cleanupSiderTooltips();
    blurActiveElement();
    // Do NOT call closePreview() here. conversation/index.tsx calls
    // closePreviewIfScopeChanged() once the conversation data loads, which
    // keeps the preview open when switching between conversations of the same
    // scope and closes it only when the scope (today = workspace) actually changes.
    setIsBatchMode(false);
  };

  const handleInboxClick = () => {
    cleanupSiderTooltips();
    blurActiveElement();
    closePreview();
    setIsBatchMode(false);
    Promise.resolve(navigate('/inbox')).catch((error) => {
      console.error('Navigation failed:', error);
    });
    if (onSessionClick) {
      onSessionClick();
    }
  };

  const handleIntelligenceClick = () => {
    cleanupSiderTooltips();
    blurActiveElement();
    closePreview();
    setIsBatchMode(false);
    Promise.resolve(navigate('/intelligence')).catch((error) => {
      console.error('Navigation failed:', error);
    });
    if (onSessionClick) {
      onSessionClick();
    }
  };

  const handleScheduledClick = () => {
    cleanupSiderTooltips();
    blurActiveElement();
    closePreview();
    setIsBatchMode(false);
    Promise.resolve(navigate('/scheduled')).catch((error) => {
      console.error('Navigation failed:', error);
    });
    if (onSessionClick) {
      onSessionClick();
    }
  };

  const handleQuickThemeToggle = () => {
    void setTheme(theme === 'dark' ? 'light' : 'dark');
  };

  const handleLogout = useCallback(async () => {
    cleanupSiderTooltips();
    blurActiveElement();
    // Hide the panel now so the UI responds immediately; the tabs themselves are
    // discarded after logout resolves, below.
    closePreview();
    try {
      await logout();
    } catch (error) {
      console.error('Logout failed:', error);
      return; // logout 失败时不执行后续操作
    }
    // Discard this account's tabs from memory.
    //
    // `clearAuthCache` (inside logout) already deletes the stored `preview-ui:`
    // keys, but PreviewProvider is mounted at the app root and does not unmount on
    // logout, so its state survives. The persist effect depends on [tabs,
    // activeTabId, isOpen] and is still live — so the next change of any of those
    // would write this account's tabs straight back to disk, undoing the very
    // cleanup that ran moments earlier and showing them to whoever logs in next.
    //
    // Done after `await logout()` rather than before: discarding first would throw
    // the tabs away even on a path that left the user signed in. `logout()` handles
    // its own request failure and clears auth in a `finally`, so reaching this line
    // means the account really is signed out.
    clearPreviewForScope();
    if (onSessionClick) {
      onSessionClick();
    }
  }, [closePreview, clearPreviewForScope, logout, onSessionClick]);

  useEffect(() => {
    if (!showLogout) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'l') {
        event.preventDefault();
        handleLogout();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [handleLogout, showLogout]);

  const tooltipEnabled = collapsed && !isMobile;
  const siderTooltipProps = getSiderTooltipProps(tooltipEnabled);

  const workspaceHistoryProps = {
    collapsed,
    tooltipEnabled,
    onSessionClick,
    batchMode: isBatchMode,
    onBatchModeChange: setIsBatchMode,
  };

  return (
    <div className='size-full flex flex-col'>
      {/* Main content area */}
      <div className='flex-1 min-h-0 overflow-hidden'>
        {isSettings ? (
          <Suspense fallback={<div className='size-full' />}>
            <SettingsSider collapsed={collapsed} tooltipEnabled={tooltipEnabled} />
          </Suspense>
        ) : (
          <div className='size-full flex flex-col gap-2px'>
            <div className={siderStyles.navigationEntries}>
              <SiderToolbar
                isMobile={isMobile}
                isBatchMode={isBatchMode}
                collapsed={collapsed}
                siderTooltipProps={siderTooltipProps}
                onNewChat={handleNewChat}
                onToggleBatchMode={() => setIsBatchMode((prev) => !prev)}
              />
              {/* Search entry — desktop moves this into the titlebar toolbar;
                mobile keeps it here in the sidebar. */}
              {isMobile && (
                <SiderSearchEntry
                  isMobile={isMobile}
                  collapsed={collapsed}
                  siderTooltipProps={siderTooltipProps}
                  onConversationSelect={handleConversationSelect}
                  onSessionClick={onSessionClick}
                />
              )}
              {/* Scheduled tasks nav entry - fixed above scroll */}
              <SiderScheduledEntry
                isMobile={isMobile}
                isActive={pathname === '/scheduled'}
                collapsed={collapsed}
                siderTooltipProps={siderTooltipProps}
                onClick={handleScheduledClick}
              />
              <SiderInboxEntry
                isMobile={isMobile}
                isActive={pathname === '/inbox'}
                collapsed={collapsed}
                siderTooltipProps={siderTooltipProps}
                onClick={handleInboxClick}
              />
              <SiderIntelligenceEntry
                isMobile={isMobile}
                isActive={pathname === '/intelligence'}
                collapsed={collapsed}
                siderTooltipProps={siderTooltipProps}
                onClick={handleIntelligenceClick}
              />
              <Button
                type='text'
                className={classNames(
                  siderStyles.platformEntry,
                  collapsed && siderStyles.platformEntryCollapsed,
                  (pathname === '/apps' || pathname.startsWith('/apps/')) && siderStyles.platformEntryActive
                )}
                icon={
                  <span className={siderStyles.platformEntryIcon}>
                    <Application
                      theme='outline'
                      size={collapsed ? 20 : 16}
                      fill='currentColor'
                      className='block leading-none'
                    />
                  </span>
                }
                onClick={() => void navigate('/apps')}
                aria-label={t('update.apps.title')}
                data-testid='desktop-apps-entry'
              >
                {!collapsed && <span className={siderStyles.platformEntryLabel}>{t('update.apps.title')}</span>}
              </Button>
              <Button
                type='text'
                className={classNames(
                  siderStyles.platformEntry,
                  collapsed && siderStyles.platformEntryCollapsed,
                  pathname === '/fleet' && siderStyles.platformEntryActive
                )}
                icon={
                  <span className={siderStyles.platformEntryIcon}>
                    <Monitor
                      theme='outline'
                      size={collapsed ? 20 : 16}
                      fill='currentColor'
                      className='block leading-none'
                    />
                  </span>
                }
                onClick={() => void navigate('/fleet')}
                aria-label={t('fleet.title')}
                data-testid='desktop-fleet-entry'
              >
                {!collapsed && <span className={siderStyles.platformEntryLabel}>{t('fleet.title')}</span>}
              </Button>
              <Button
                type='text'
                className={classNames(
                  siderStyles.platformEntry,
                  collapsed && siderStyles.platformEntryCollapsed,
                  pathname === '/improvements' && siderStyles.platformEntryActive
                )}
                icon={
                  <span className={siderStyles.platformEntryIcon}>
                    <Toolkit
                      theme='outline'
                      size={collapsed ? 20 : 16}
                      fill='currentColor'
                      className='block leading-none'
                    />
                  </span>
                }
                onClick={() => void navigate('/improvements')}
                aria-label={t('update.workbarn.selfImprovement')}
                data-testid='desktop-improvements-entry'
              >
                {!collapsed && (
                  <span className={siderStyles.platformEntryLabel}>{t('update.workbarn.selfImprovement')}</span>
                )}
              </Button>
            </div>
            {/* Divider between fixed top nav and scrollable content area */}
            <div
              className={classNames(
                'shrink-0 mt-6px mb-2px h-1px bg-[var(--color-border-2)]',
                collapsed ? 'mx-6px' : 'mx-10px'
              )}
            />
            {/* Scrollable content: pinned → team (slot) → projects → conversations */}
            <div className={classNames('flex-1 min-h-0 overflow-y-auto', siderStyles.scrollArea)}>
              <Suspense fallback={<div className='min-h-200px' />}>
                <WorkspaceGroupedHistory
                  {...workspaceHistoryProps}
                  afterPinnedContent={
                    // On the desktop, teams live inside their project (picked as project members).
                    window.workbarnAPI ? undefined : (
                      <TeamSiderSection
                        collapsed={collapsed}
                        pathname={pathname}
                        siderTooltipProps={siderTooltipProps}
                        onSessionClick={onSessionClick}
                      />
                    )
                  }
                />
              </Suspense>
            </div>
          </div>
        )}
      </div>
      {/* Footer */}
      <SiderFooter
        isMobile={isMobile}
        isSettings={isSettings}
        collapsed={collapsed}
        theme={theme}
        siderTooltipProps={siderTooltipProps}
        onSettingsClick={handleSettingsClick}
        onThemeToggle={handleQuickThemeToggle}
        showLogout={showLogout}
        onLogoutClick={handleLogout}
      />
    </div>
  );
};

export default Sider;
