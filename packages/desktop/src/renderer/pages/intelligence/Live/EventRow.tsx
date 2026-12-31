import React from 'react';
import classNames from 'classnames';
import { Tag } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelEventRow } from '@/common/types/intelligence';
import { pressable } from '../components/pressable';
import { CategoryTag, DelayTag, ImportanceTag, StatusTag } from '../components/Tags';
import { useIntelFormat } from '../useIntelFormat';
import styles from '../Intelligence.module.css';

type Props = { event: IntelEventRow; selected: boolean; onSelect: (id: string) => void };

const EventRow: React.FC<Props> = ({ event, selected, onSelect }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  return (
    <div
      className={classNames(styles.row, selected && styles.rowSelected)}
      {...pressable(() => onSelect(event.id))}
      aria-current={selected}
      data-testid={`intel-event-${event.id}`}
    >
      <div className={styles.rowTitle}>{event.title}</div>
      {event.summary && <div className={styles.rowSummary}>{event.summary}</div>}
      <div className={styles.tags}>
        <CategoryTag category={event.category} />
        <ImportanceTag importance={event.importance} />
        <StatusTag status={event.status} />
        {event.direct && (
          <Tag size='small' color='arcoblue'>
            {t('intelligence.live.direct')}
          </Tag>
        )}
        <DelayTag minutes={event.delayedMinutes} />
        {event.mailedAt && (
          <Tag size='small' color='green' title={format.time(event.mailedAt)} data-testid='intel-mailed'>
            {t('intelligence.live.mailed')}
          </Tag>
        )}
      </div>
      <div className={styles.rowMeta}>
        <span title={event.publishers.join(', ')}>
          {t('intelligence.live.sources', { n: format.number(event.sourceCount) })}
        </span>
        <span title={format.time(event.updatedAt)}>
          {t('intelligence.live.updated', { time: format.relative(event.updatedAt) })}
        </span>
      </div>
    </div>
  );
};

export default EventRow;
