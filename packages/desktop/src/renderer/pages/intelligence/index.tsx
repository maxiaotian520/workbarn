import React, { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import SettingsPageHeader from '@renderer/pages/settings/components/SettingsPageHeader';
import { hasIntelApi } from './api';
import Notices from './components/Notices';
import { EmptyState, ErrorState, LoadingState, StaleNotice } from './components/StateBlock';
import LivePanel from './Live';
import ReportsPanel from './Reports';
import StatusPanel from './Status';
import { useIntelStatus } from './useIntelligence';
import styles from './Intelligence.module.css';

const TABS = ['live', 'reports', 'status'] as const;
type TabKey = (typeof TABS)[number];

const Workspace: React.FC = () => {
  const { t } = useTranslation();
  const [tab, setTab] = useState<TabKey>('live');
  // A panel is built when first opened and then kept, so it does not lose its filters, choice and scroll position.
  const [opened, setOpened] = useState<ReadonlySet<TabKey>>(new Set<TabKey>(['live']));
  const [eventId, setEventId] = useState<string | null>(null);
  const status = useIntelStatus();
  const retryStatus = useCallback((): void => void status.mutate(), [status.mutate]);

  const openTab = useCallback((next: TabKey) => {
    setTab(next);
    setOpened((current) => (current.has(next) ? current : new Set([...current, next])));
  }, []);
  const openEvent = useCallback(
    (id: string) => {
      setEventId(id);
      openTab('live');
    },
    [openTab]
  );

  const renderPanel = (key: TabKey): React.ReactNode => {
    if (key === 'live') {
      return <LivePanel selectedId={eventId} onSelect={setEventId} noEvents={status.data?.events === 0} />;
    }
    if (key === 'reports') return <ReportsPanel nextReportAt={status.data?.nextReportAt} onOpenEvent={openEvent} />;
    if (status.data) return <StatusPanel status={status.data} onChanged={retryStatus} />;
    return status.error ? <ErrorState error={status.error} onRetry={retryStatus} /> : <LoadingState />;
  };

  return (
    <>
      <div className={styles.header}>
        <SettingsPageHeader
          sticky={false}
          title={t('intelligence.title')}
          description={t('intelligence.description')}
          tabs={TABS.map((key) => ({ key, label: t(`intelligence.tab.${key}`) }))}
          activeTab={tab}
          onTabChange={(key) => openTab(key as TabKey)}
        />
        {status.data && (
          <Notices status={status.data} onDetails={tab === 'status' ? undefined : () => openTab('status')} />
        )}
        {status.data && status.error && tab === 'status' && (
          <div className='mt-8px'>
            <StaleNotice onRetry={retryStatus} />
          </div>
        )}
      </div>
      <div className={styles.body}>
        {TABS.filter((key) => opened.has(key)).map((key) => (
          <div
            key={key}
            className={styles.panel}
            style={{ display: key === tab ? undefined : 'none' }}
            data-testid={`intel-panel-${key}`}
          >
            {renderPanel(key)}
          </div>
        ))}
      </div>
    </>
  );
};

/** Intelligence: what the resident collector found, its daily reports, and whether it works. */
const IntelligencePage: React.FC = () => {
  const { t } = useTranslation();
  return (
    <div className={styles.page} data-testid='workbarn-intelligence'>
      {hasIntelApi() ? (
        <Workspace />
      ) : (
        <div className={styles.header}>
          <SettingsPageHeader sticky={false} title={t('intelligence.title')} />
          <EmptyState
            title={t('intelligence.desktopOnly')}
            hint={t('intelligence.desktopOnlyHint')}
            data-testid='intel-desktop-only'
          />
        </div>
      )}
    </div>
  );
};

export default IntelligencePage;
