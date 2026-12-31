import React from 'react';
import { Table, Tag, type TableColumnProps } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelRun } from '@/common/types/intelligence';
import { useIntelFormat } from '../useIntelFormat';
import styles from '../Intelligence.module.css';

/** The last rounds of the collector, with the time it was silent before each. */
const RunsTable: React.FC<{ runs: IntelRun[] }> = ({ runs }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  const columns: TableColumnProps<IntelRun>[] = [
    {
      title: t('intelligence.runs.started'),
      dataIndex: 'startedAt',
      width: 190,
      render: (_, run) => format.time(run.startedAt),
    },
    {
      title: t('intelligence.runs.finished'),
      dataIndex: 'finishedAt',
      width: 190,
      render: (_, run) => format.time(run.finishedAt) || t('intelligence.runs.unfinished'),
    },
    { title: t('intelligence.runs.fetched'), dataIndex: 'fetched', render: (_, run) => format.number(run.fetched) },
    { title: t('intelligence.runs.fresh'), dataIndex: 'fresh', render: (_, run) => format.number(run.fresh) },
    { title: t('intelligence.runs.events'), dataIndex: 'events', render: (_, run) => format.number(run.events) },
    {
      title: t('intelligence.runs.gap'),
      dataIndex: 'gapMinutes',
      render: (_, run) =>
        run.gapMinutes > 0 ? (
          <Tag size='small' color='orange'>
            {format.minutes(run.gapMinutes)}
          </Tag>
        ) : (
          t('intelligence.runs.noGap')
        ),
    },
    {
      title: t('intelligence.runs.error'),
      dataIndex: 'error',
      render: (_, run) => run.error && <span className={styles.errorText}>{run.error}</span>,
    },
  ];
  return (
    <section className={styles.card} data-testid='intel-runs'>
      <h3 className={styles.sectionTitle}>{t('intelligence.runs.title')}</h3>
      <Table<IntelRun>
        rowKey='startedAt'
        size='small'
        border={false}
        columns={columns}
        data={runs}
        scroll={{ x: 900 }}
        pagination={false}
        noDataElement={t('intelligence.runs.empty')}
      />
    </section>
  );
};

export default RunsTable;
