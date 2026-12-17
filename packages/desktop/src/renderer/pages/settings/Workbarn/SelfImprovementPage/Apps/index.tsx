import { mutate } from 'swr';
import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Empty,
  Message,
  Popconfirm,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from '@arco-design/web-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Communication } from '@icon-park/react';
import type { InstalledApp } from '@/common/platformTypes';
import { useResizableSplit } from '@/renderer/hooks/ui/useResizableSplit';
import { useIsActiveTab } from '@/renderer/components/layout/Navigation/AppTabsContext';
import { appIdOfPath, APPS_LIST_KEY, appTabPath } from '@/renderer/components/layout/Navigation/tabModel';
import SettingsPageHeader from '../../../components/SettingsPageHeader';
import InstallApp from './InstallApp';
import AppChatDock from './AppChatDock';
import AppSurface from './AppSurface';
import { extensionApps } from './extensions';
import { useAppDock } from './useAppDock';
import styles from './Apps.module.css';

/** Width of the 「项目对话」 dock: resizable, the same for every app. */
const DOCK_WIDTH = { default: 440, min: 340, max: 960 };

export default function AppsPage(): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const [apps, setApps] = useState<InstalledApp[]>([]);
  const [loaded, setLoaded] = useState(false);
  // Every app opens in its own tab (`/apps/<id>`), so several stay open side by side; `/apps` is the list.
  const selected = appIdOfPath(location.pathname);
  const openApp = useCallback((id: string): void => void navigate(appTabPath(id)), [navigate]);
  const [installing, setInstalling] = useState(false);
  const [editing, setEditing] = useState<InstalledApp | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [health, setHealth] = useState<Record<string, boolean>>({});
  const current = apps.find((app) => app.id === selected);
  const extension = extensionApps.find((app) => app.id === selected);
  const dock = useAppDock(current?.id);
  // Asked to show one of the app's dock conversations (e.g. opened from a notification): also when the app is
  // already open in its tab. An older link to the list naming an app (`/apps` + `appId`) opens the app's own tab.
  const request = location.state as { appId?: string; appConversation?: string } | null;
  const { reveal } = dock;
  useEffect(() => {
    if (!selected && request?.appId) {
      void navigate(appTabPath(request.appId), {
        state: request.appConversation ? { appConversation: request.appConversation } : null,
      });
      return;
    }
    if (selected && request?.appConversation) reveal(selected, request.appConversation);
  }, [location.key, selected, request?.appId, request?.appConversation, reveal, navigate]);
  const { splitRatio: dockWidth, createDragHandle: createDockHandle } = useResizableSplit({
    unit: 'px',
    defaultWidth: DOCK_WIDTH.default,
    minWidth: DOCK_WIDTH.min,
    maxWidth: DOCK_WIDTH.max,
    storageKey: 'workbarn.appDock.width',
  });
  const reload = useCallback(async (): Promise<void> => {
    const rows = (await window.workbarnAPI?.request('appsList')) as InstalledApp[];
    setApps(rows || []);
    setLoaded(true);
    await mutate(APPS_LIST_KEY, rows || [], { revalidate: false });
    await mutate('workbarn.projects');
    const results = await Promise.all(
      (rows || []).map(
        async (app) =>
          [
            app.id,
            ((await window.workbarnAPI?.request('appHealth', { id: app.id })) as { online: boolean } | undefined)
              ?.online === true,
          ] as const
      )
    );
    setHealth(Object.fromEntries(results));
  }, []);
  // The page stays mounted in its tab, so re-read the registry whenever the tab is shown again, and on window focus
  // while the app list is shown: apps registered elsewhere (another conversation, a script) then appear without
  // reopening the tab. Focus is not followed inside an open app, where it moves between the app and the page often.
  const active = useIsActiveTab();
  const listing = !selected;
  useEffect(() => {
    if (!active) return undefined;
    void reload().catch((cause: Error) => setError(cause.message));
  }, [reload, active]);
  useEffect(() => {
    if (!active || !listing) return undefined;
    const refresh = (): void => void reload().catch((cause: Error) => setError(cause.message));
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [reload, active, listing]);
  const act = async (work: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const improve = (app?: InstalledApp): void => {
    if (app)
      void navigate('/guid', {
        state: {
          workspace: app.workspace,
          prefillPrompt: t('update.apps.improveAppRequest', { name: app.name, workspace: app.workspace, url: app.url }),
        },
      });
    else void navigate('/improvements', { state: { request: t('update.apps.createAppRequest') } });
  };
  const openProject = (app: InstalledApp, tab?: string): void =>
    void navigate('/workspace', { state: { root: app.workspace, tab } });
  return (
    <div className={styles.page} data-testid='workbarn-apps'>
      <div className={styles.header}>
        <SettingsPageHeader
          sticky={false}
          title={current?.name || extension?.name || t('update.apps.title')}
          description={current ? current.url : t('update.apps.description')}
          actions={
            <Space>
              {selected && (
                <Button onClick={() => void navigate('/apps')} data-testid='apps-back'>
                  {t('update.apps.allApps')}
                </Button>
              )}
              {!selected && <Button onClick={() => improve()}>{t('update.apps.create')}</Button>}
              {!selected && (
                <Button
                  type='primary'
                  onClick={() => {
                    setEditing(undefined);
                    setInstalling(true);
                  }}
                  data-testid='apps-install'
                >
                  {t('update.apps.install')}
                </Button>
              )}
            </Space>
          }
        />
        {error && <Alert type='error' closable onClose={() => setError('')} content={error} />}
        {current && (
          <div className={styles.toolbar}>
            <Button onClick={() => void window.workbarnAPI?.request('appReload', { id: current.id })}>
              {t('update.apps.refresh')}
            </Button>
            <Button onClick={() => void window.workbarnAPI?.request('appExternal', { id: current.id })}>
              {t('update.apps.browser')}
            </Button>
            <Button onClick={() => openProject(current)}>{t('update.apps.project')}</Button>
            <Button onClick={() => openProject(current, 'memory')}>{t('update.apps.memory')}</Button>
            <Button onClick={() => improve(current)}>{t('update.apps.improve')}</Button>
            <span className='flex-1' />
            <Tooltip content={t('update.apps.chat.dockHint')}>
              <Button
                type={dock.open ? 'primary' : 'secondary'}
                icon={<Communication theme='outline' size='14' />}
                onClick={dock.toggle}
                data-testid='app-dock-toggle'
              >
                {t('update.apps.chat.dock')}
              </Button>
            </Tooltip>
          </div>
        )}
      </div>
      {current ? (
        <div className={styles.body}>
          <AppSurface app={current} layoutKey={dock.open ? dockWidth : 0} />
          {dock.open && (
            <AppChatDock
              app={current}
              width={dockWidth}
              dragHandle={createDockHandle({ className: 'absolute start-0 top-0 bottom-0', reverse: true })}
              conversationId={dock.conversation}
              onOpen={dock.show}
              onClose={dock.close}
            />
          )}
        </div>
      ) : extension ? (
        <extension.Component />
      ) : selected ? (
        // An app tab whose app is still being looked up, or was removed from the library meanwhile.
        loaded ? (
          <Empty className='m-24px' description={t('update.apps.missing')} data-testid='app-missing' />
        ) : (
          <Spin className='m-24px' />
        )
      ) : (
        <div className={styles.grid}>
          {!apps.length && !extensionApps.length && <Empty description={t('update.apps.empty')} />}
          {extensionApps.map((app) => (
            <Card key={app.id} title={app.name}>
              <Button onClick={() => openApp(app.id)}>{t('update.apps.open')}</Button>
            </Card>
          ))}
          {apps.map((app) => (
            <Card
              key={app.id}
              className={styles.card}
              title={app.name}
              extra={
                <Tag color={health[app.id] ? 'green' : undefined}>
                  {t(health[app.id] ? 'update.apps.online' : 'update.apps.offline')}
                </Tag>
              }
            >
              <Typography.Paragraph type='secondary'>{app.url}</Typography.Paragraph>
              <Typography.Paragraph className={styles.path}>{app.workspace}</Typography.Paragraph>
              <div className={styles.toolbar}>
                <Button type='primary' data-testid={'app-open-' + app.id} onClick={() => openApp(app.id)}>
                  {t('update.apps.open')}
                </Button>
                <Button onClick={() => openProject(app)}>{t('update.apps.project')}</Button>
                <Button onClick={() => openProject(app, 'memory')}>{t('update.apps.memory')}</Button>
                <Button onClick={() => improve(app)}>{t('update.apps.improve')}</Button>
                <Button
                  loading={busy}
                  onClick={() =>
                    void act(async () => {
                      const value = (await window.workbarnAPI?.request('appImportMemory', { id: app.id })) as {
                        sources: unknown[];
                        skipped: string[];
                      };
                      Message.success(t('update.apps.imported', { count: value.sources.length }));
                      if (value.skipped.length) setError(value.skipped.join('\n'));
                    })
                  }
                  data-testid={'app-memory-' + app.id}
                >
                  {t('update.apps.importMemory')}
                </Button>
                {!health[app.id] && (
                  <Button
                    onClick={() =>
                      void act(async () => {
                        await window.workbarnAPI?.request('appStart', { id: app.id });
                        await reload();
                      })
                    }
                  >
                    {t('update.apps.start')}
                  </Button>
                )}
                <Button
                  onClick={() => {
                    setEditing(app);
                    setInstalling(true);
                  }}
                >
                  {t('update.apps.edit')}
                </Button>
                <Popconfirm
                  title={t('update.apps.removeHint')}
                  onOk={() =>
                    void act(async () => {
                      await window.workbarnAPI?.request('appRemove', { id: app.id });
                      await reload();
                    })
                  }
                >
                  <Button type='text'>{t('update.apps.remove')}</Button>
                </Popconfirm>
              </div>
            </Card>
          ))}
          <Alert type='info' content={t('update.apps.historyHint')} />
        </div>
      )}
      {installing && (
        <InstallApp
          app={editing}
          onClose={() => setInstalling(false)}
          onInstalled={() => {
            setInstalling(false);
            void reload();
          }}
        />
      )}
    </div>
  );
}
