import React, { useMemo, useState } from 'react';
import { Checkbox, Table, Tag, type TableColumnProps } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelSourceRow, IntelSourceState } from '@/common/types/intelligence';
import ExternalLink from '../components/ExternalLink';
import { useIntelFormat } from '../useIntelFormat';
import styles from '../Intelligence.module.css';

const STATE_COLOR: Record<IntelSourceState, string> = { ok: 'green', failing: 'red', waiting: 'gray', off: 'gray' };
/** What needs attention comes first. */
const STATE_ORDER: Record<IntelSourceState, number> = { failing: 0, waiting: 1, ok: 2, off: 3 };
const ROWS_PER_PAGE = 50;

const SourcesTable: React.FC<{ sources: IntelSourceRow[] }> = ({ sources }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  const [failingOnly, setFailingOnly] = useState(false);

  const rows = useMemo(
    () =>
      sources
        .filter((source) => !failingOnly || source.state === 'failing')
        .toSorted((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state] || a.name.localeCompare(b.name)),
    [sources, failingOnly]
  );
  const failing = sources.filter((source) => source.state === 'failing').length;

  const columns: TableColumnProps<IntelSourceRow>[] = [
    {
      title: t('intelligence.sources.name'),
      dataIndex: 'name',
      render: (_, source) => (
        <>
          <ExternalLink url={source.url}>
            <bdi>{source.name}</bdi>
          </ExternalLink>
          <div className={styles.tags}>
            {source.official && (
              <Tag size='small' color='green'>
                {t('intelligence.official')}
              </Tag>
            )}
            <span className={styles.muted}>
              {t(`intelligence.category.${source.category}`)} · {t(`intelligence.sources.via.${source.via}`)}
            </span>
          </div>
        </>
      ),
    },
    {
      title: t('intelligence.sources.state'),
      dataIndex: 'state',
      width: 110,
      render: (_, source) => (
        <Tag size='small' color={STATE_COLOR[source.state]}>
          {t(`intelligence.sources.states.${source.state}`)}
        </Tag>
      ),
    },
    {
      title: t('intelligence.sources.lastOk'),
      dataIndex: 'lastOkAt',
      width: 190,
      render: (_, source) => format.time(source.lastOkAt) || t('intelligence.run.notYet'),
    },
    {
      title: t('intelligence.sources.articles'),
      dataIndex: 'articles',
      width: 100,
      render: (_, source) => format.number(source.articles),
    },
    {
      title: t('intelligence.sources.error'),
      dataIndex: 'error',
      render: (_, source) =>
        source.error && (
          <span className={styles.errorText}>
            {source.error}
            {source.fails > 1 && ` (${t('intelligence.sources.fails', { n: format.number(source.fails) })})`}
          </span>
        ),
    },
  ];

  return (
    <section className={styles.card} data-testid='intel-sources-table'>
      <div className={styles.cardHead}>
        <h3 className={styles.sectionTitle}>{t('intelligence.sources.title', { n: format.number(sources.length) })}</h3>
        <Checkbox checked={failingOnly} onChange={setFailingOnly} data-testid='intel-failing-only'>
          {t('intelligence.sources.failingOnly', { n: format.number(failing) })}
        </Checkbox>
      </div>
      <Table<IntelSourceRow>
        rowKey='id'
        size='small'
        border={false}
        columns={columns}
        data={rows}
        scroll={{ x: 760 }}
        pagination={rows.length > ROWS_PER_PAGE ? { pageSize: ROWS_PER_PAGE } : false}
        noDataElement={t(failingOnly ? 'intelligence.sources.noneFailing' : 'intelligence.sources.empty')}
      />
    </section>
  );
};

export default SourcesTable;
