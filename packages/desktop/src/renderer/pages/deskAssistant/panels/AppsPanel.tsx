import React from 'react';
import { useTranslation } from 'react-i18next';
import type { DeskOpenTarget } from '@/common/platformTypes';
import { appStartOp, type DeskApps } from '../hooks/useDeskApps';
import DeskRow from './DeskRow';
import { Empty, LoadError, PanelButton, Skeleton, Summary } from './parts';
import { appLine } from './statusText';
import styles from '../DeskAssistant.module.css';

/**
 * The applications panel: the applications of the library, each with whether its service is running. A stopped one
 * that has a start program offers 「启动」; a running one 「打开」, which shows it in the main window. The names are
 * listed at once; each row says "checking" until its own service has answered.
 */
const AppsPanel: React.FC<{ apps: DeskApps; onOpen: (target: DeskOpenTarget) => void }> = ({ apps, onOpen }) => {
  const { t } = useTranslation();
  const rows = apps.apps;
  return (
    <>
      {apps.error ? <LoadError id='apps' reason={apps.error} onRetry={() => void apps.reload()} /> : null}
      {apps.loading && !rows.length && !apps.error ? <Skeleton /> : null}
      {rows.length ? (
        <Summary
          left={t('desk.summary.apps', { running: rows.filter((app) => app.online).length, total: rows.length })}
        />
      ) : null}
      <div role='list'>
        {rows.map((app) => {
          const line = appLine(app, apps.ops[appStartOp(app.id)], t);
          const open = (): void => onOpen({ kind: 'app', appId: app.id });
          return (
            <DeskRow
              key={app.id}
              testId={`desk-app-${app.id}`}
              title={app.name}
              dot={line.dot}
              sub={line.text}
              onOpen={open}
              headActions={
                line.action === 'start' ? (
                  <PanelButton onClick={() => void apps.start(app.id)} data-testid={`desk-app-start-${app.id}`}>
                    {t('desk.apps.start')}
                  </PanelButton>
                ) : line.action === 'starting' ? (
                  <PanelButton disabled className={styles.btnPending} data-testid={`desk-app-starting-${app.id}`}>
                    {t('desk.apps.startingShort')}
                  </PanelButton>
                ) : (
                  <PanelButton
                    variant={app.online ? 'main' : 'default'}
                    onClick={open}
                    data-testid={`desk-app-open-${app.id}`}
                  >
                    {t('desk.apps.open')}
                  </PanelButton>
                )
              }
            />
          );
        })}
      </div>
      {!rows.length && !apps.loading && !apps.error ? <Empty text={t('desk.empty.apps')} /> : null}
    </>
  );
};

export default AppsPanel;
