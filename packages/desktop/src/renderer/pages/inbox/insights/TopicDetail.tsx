import React from 'react';
import { Alert, Button, Spin } from '@arco-design/web-react';
import { Left, Mail } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import type { InboxMessage, InboxTopicDetail, InboxTopicSummary } from '@/common/platformTypes';
import { dateTime, isoDay, pressable } from './helpers';
import styles from './Insights.module.css';

const time = (iso: string): number => Date.parse(iso) || 0;

/**
 * The record of one topic: who took part, what happened in order of time, what is still open, and the mails of the
 * topic that are still in the list. Everything in it retells mail, so it is shown as plain text only: no HTML, no
 * Markdown, no links made from it.
 */
export default function TopicDetail({
  id,
  summary,
  rows,
  senderName,
  onBack,
  onBackToMail,
  onOpenMessage,
}: {
  id: string;
  /** The list's entry for this topic, shown until the record has loaded. */
  summary?: InboxTopicSummary;
  /** The rows of the Messages list. */
  rows: InboxMessage[];
  /** The display name in a "Name <address>" sender. */
  senderName: (from: string) => string;
  onBack: () => void;
  /** Present when the record was opened from a message. */
  onBackToMail?: () => void;
  onOpenMessage: (row: InboxMessage) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const { data, error, isLoading } = useSWR(
    ['inbox.topic', id],
    async () => (await window.workbarnAPI?.request('inboxTopic', { id })) as InboxTopicDetail | undefined,
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );
  const head = data ?? summary;
  // Oldest first, whatever order the record arrives in.
  const timeline = data ? data.timeline.toSorted((a, b) => time(a.at) - time(b.at)) : [];
  const keys = new Set(head?.messageKeys ?? []);
  const mails = rows.filter((row) => keys.has(row.key));

  return (
    <div className={styles.detail} data-testid='inbox-topic-detail'>
      <div className={styles.detailBar}>
        <Button type='secondary' icon={<Left />} onClick={onBack} data-testid='inbox-topic-back'>
          {t('update.inbox.topicBack')}
        </Button>
        {onBackToMail && (
          <Button icon={<Mail />} onClick={onBackToMail} data-testid='inbox-topic-back-mail'>
            {t('update.inbox.topicBackToMail')}
          </Button>
        )}
      </div>
      <div className={styles.detailCard}>
        {head && (
          <>
            <div className={styles.detailTitle} data-testid='inbox-topic-title'>
              {head.title || t('update.inbox.noSubject')}
            </div>
            <div className={styles.detailMeta}>
              <span data-testid='inbox-topic-period'>
                {t('update.inbox.topicPeriod', { from: isoDay(head.firstAt), to: isoDay(head.lastAt) })}
              </span>
              <span>{t('update.inbox.topicMailCount', { n: head.mailCount })}</span>
            </div>
          </>
        )}
        {isLoading && <Spin className='w-full py-24px' data-testid='inbox-topic-loading' />}
        {Boolean(error) && (
          <div data-testid='inbox-topic-error'>
            <Alert
              type='error'
              content={t('update.inbox.topicFailed', {
                reason: error instanceof Error ? error.message : String(error),
              })}
            />
          </div>
        )}
        {data && (
          <>
            {data.status && (
              <section className={styles.section}>
                <div className={styles.sectionTitle}>{t('update.inbox.topicStatus')}</div>
                <div className={styles.text} data-testid='inbox-topic-status'>
                  {data.status}
                </div>
              </section>
            )}
            {data.people.length > 0 && (
              <section className={styles.section}>
                <div className={styles.sectionTitle}>{t('update.inbox.topicPeople')}</div>
                <div className={styles.text} data-testid='inbox-topic-people'>
                  {data.people.join(', ')}
                </div>
              </section>
            )}
            <section className={styles.section}>
              <div className={styles.sectionTitle}>{t('update.inbox.topicTimeline')}</div>
              {timeline.length === 0 && <div className={styles.muted}>{t('update.inbox.topicTimelineEmpty')}</div>}
              <ol className={styles.timeline}>
                {timeline.map((event, index) => (
                  <li key={`${event.sourceId}:${index}`} className={styles.event} data-testid='inbox-topic-event'>
                    <div className={styles.eventHead}>
                      <span className={styles.eventAt}>{dateTime(event.at)}</span>
                      <span className={styles.eventWho}>{event.who}</span>
                    </div>
                    <div className={styles.text}>{event.what}</div>
                  </li>
                ))}
              </ol>
            </section>
            {data.openItems.length > 0 && (
              <section className={styles.section}>
                <div className={styles.sectionTitle}>{t('update.inbox.topicOpenItems')}</div>
                <ul className={styles.openItems}>
                  {data.openItems.map((item, index) => (
                    <li key={index} className={styles.text} data-testid='inbox-topic-open-item'>
                      {item}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
        {mails.length > 0 && (
          <section className={styles.section}>
            <div className={styles.sectionTitle}>{t('update.inbox.topicMails')}</div>
            <div className={styles.rows}>
              {mails.map((row) => (
                <div
                  key={row.key}
                  className={styles.mailLink}
                  data-testid='inbox-topic-mail'
                  {...pressable(() => onOpenMessage(row))}
                >
                  <Mail theme='outline' size='14' className='shrink-0' />
                  <span className={styles.mailLinkSubject}>{row.subject || t('update.inbox.noSubject')}</span>
                  <span className={styles.mailLinkFrom}>{senderName(row.from)}</span>
                  <span className={styles.mailLinkDate}>{isoDay(row.receivedAt)}</span>
                </div>
              ))}
            </div>
          </section>
        )}
        {data && (
          <div className={styles.expires} data-testid='inbox-topic-expires'>
            {t('update.inbox.topicExpires', { date: isoDay(data.expiresAt) })}
          </div>
        )}
      </div>
    </div>
  );
}
