import React, { useState } from 'react';
import { Button, Space } from '@arco-design/web-react';
import { Down, Right } from '@icon-park/react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import SettingsPageHeader from '../../components/SettingsPageHeader';
import LegacyTasks from './LegacyTasks';
import Workbench from './Workbench';
import styles from '../DesktopModules.module.css';

/** 「改进 Workbarn」: the improvement workbench, with the earlier task list kept below. */
export default function SelfImprovementPage(): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const handed = location.state as { request?: string; category?: string; improvementConversation?: string } | null;
  const [legacyOpen, setLegacyOpen] = useState(false);
  return (
    <div className={styles.page} data-testid='workbarn-improvements'>
      <div className={styles.wideContent}>
        <SettingsPageHeader
          sticky={false}
          title={t('update.workbarn.selfImprovement')}
          description={t('update.workbench.description')}
        />
        <Workbench
          request={handed?.request}
          requestCategory={handed?.category ?? (handed?.request ? 'apps' : undefined)}
          openConversation={
            handed?.improvementConversation ? { id: handed.improvementConversation, at: location.key } : undefined
          }
        />
        <Space size={8}>
          <Button
            size='small'
            type='text'
            icon={legacyOpen ? <Down theme='outline' size='12' /> : <Right theme='outline' size='12' />}
            onClick={() => setLegacyOpen((open) => !open)}
            data-testid='improvement-legacy-toggle'
          >
            {t('update.workbench.legacyTasks')}
          </Button>
          <Button size='small' type='text' onClick={() => void navigate('/updates')}>
            {t('update.workbench.updateCenter')}
          </Button>
        </Space>
        {legacyOpen && <LegacyTasks />}
      </div>
    </div>
  );
}

export { default as AppsPage } from './Apps';
