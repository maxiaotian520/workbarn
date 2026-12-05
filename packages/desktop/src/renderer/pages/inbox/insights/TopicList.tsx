import React from 'react';
import { Empty } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { InboxTopicSummary } from '@/common/platformTypes';
import { isoDay, pressable } from './helpers';
import styles from './Insights.module.css';

/** The topics the mail has been filed under, newest first (the order the main process gives); a row opens its record. */
export default function TopicList({
  topics,
  onOpen,
}: {
  topics: InboxTopicSummary[];
  onOpen: (topic: InboxTopicSummary) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  if (topics.length === 0)
    return <Empty description={t('update.inbox.topicsEmpty')} data-testid='inbox-topics-empty' />;
  return (
    <div className={styles.rows}>
      {topics.map((topic) => (
        <div key={topic.id} className={styles.row} data-testid='inbox-topic' {...pressable(() => onOpen(topic))}>
          <div className={styles.rowMain}>
            <div className={styles.rowTitle}>{topic.title || t('update.inbox.noSubject')}</div>
            {/* Taken from the mail: plain text only. */}
            {topic.status && <div className={styles.rowLine}>{topic.status}</div>}
            <div className={styles.rowMeta}>
              <span>{t('update.inbox.topicMailCount', { n: topic.mailCount })}</span>
              <span>{t('update.inbox.topicLast', { date: isoDay(topic.lastAt) })}</span>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
