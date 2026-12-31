import React from 'react';
import { Alert, Button } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelStatusView } from '@/common/types/intelligence';
import { mailReason } from '../mailReason';
import { useIntelFormat } from '../useIntelFormat';

/** From this many failing sources on, the page says so at the top; one or two are normal and stay in the list. */
const MANY_FAILING = 3;

type Notice = { id: string; type: 'error' | 'warning' | 'info'; text: string };

/** What the user has to know at a glance, whichever tab is open. */
const Notices: React.FC<{ status: IntelStatusView; onDetails?: () => void }> = ({ status, onDetails }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  const notices: Notice[] = [];

  if (status.collector === 'stopped') {
    const time = format.time(status.heartbeatAt ?? status.lastRunAt);
    notices.push({
      id: 'stopped',
      type: 'error',
      text: time ? t('intelligence.notice.stoppedSince', { time }) : t('intelligence.notice.stopped'),
    });
  } else if (status.collector === 'never') {
    notices.push({ id: 'never', type: 'warning', text: t('intelligence.notice.never') });
  } else if (status.collector === 'paused') {
    notices.push({ id: 'paused', type: 'info', text: t('intelligence.notice.paused') });
  } else if (status.offline) {
    notices.push({ id: 'offline', type: 'warning', text: t('intelligence.notice.offline') });
  }

  const failedMails = status.mails
    .filter((mail) => mail.state === 'failed')
    .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (failedMails.length > 0) {
    const reason = mailReason(t, failedMails[0].error) || t('intelligence.notice.unknownReason');
    notices.push({
      id: 'mail',
      type: 'error',
      text: t('intelligence.notice.mailFailed', { n: format.number(failedMails.length), reason }),
    });
  }

  const failingSources = status.sources.filter((source) => source.state === 'failing').length;
  if (failingSources >= MANY_FAILING) {
    notices.push({
      id: 'sources',
      type: 'warning',
      text: t('intelligence.notice.sourcesFailing', { n: format.number(failingSources) }),
    });
  }

  return (
    <>
      {notices.map((notice) => (
        <Alert
          key={notice.id}
          type={notice.type}
          className='mt-8px'
          content={notice.text}
          action={
            onDetails && (
              <Button size='mini' onClick={onDetails}>
                {t('intelligence.notice.details')}
              </Button>
            )
          }
          data-testid={`intel-notice-${notice.id}`}
        />
      ))}
    </>
  );
};

export default Notices;
