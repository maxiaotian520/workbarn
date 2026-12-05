import React, { useEffect, useState } from 'react';
import { Button, Card, Empty, Message, Space, Typography } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import styles from './DesktopModules.module.css';

type HistoryRow = { id: string; name: string; updatedAt: string; provider: string };
export default function ProjectHistory({ scope }: { scope: string }): React.ReactElement {
  const { t } = useTranslation();
  const [rows, setRows] = useState<HistoryRow[]>([]);
  const [record, setRecord] = useState<unknown>(null);
  useEffect(() => {
    let active = true;
    void window.workbarnAPI
      ?.request('memoryRecords', { scope })
      .then((result) => {
        if (active) setRows(result as HistoryRow[]);
      })
      .catch((error: Error) => Message.error(error.message));
    return () => {
      active = false;
    };
  }, [scope]);
  return (
    <div className='flex flex-col gap-12px' data-testid='project-history'>
      {!rows.length && <Empty description={t('update.workbarn.noArchivedHistory')} />}
      {rows.map((row) => (
        <Card
          key={row.id}
          title={row.name}
          extra={
            <Button
              onClick={() =>
                void window.workbarnAPI
                  ?.request('memoryRecord', { scope, id: row.id })
                  .then(setRecord)
                  .catch((error: Error) => Message.error(error.message))
              }
            >
              {t('update.workbarn.viewHistory')}
            </Button>
          }
        >
          <Space wrap>
            <Typography.Text type='secondary'>{row.provider}</Typography.Text>
            <Typography.Text type='secondary'>{row.updatedAt}</Typography.Text>
          </Space>
        </Card>
      ))}
      {record !== null && (
        <Card title={t('update.workbarn.historyPortable')}>
          <pre className={styles.code}>{JSON.stringify(record, null, 2)}</pre>
        </Card>
      )}
    </div>
  );
}
