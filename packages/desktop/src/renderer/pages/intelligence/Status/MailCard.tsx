import React from 'react';
import { Tag } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelMail, IntelMailPermission } from '@/common/types/intelligence';
import { MailTag } from '../components/Tags';
import { mailReason } from '../mailReason';
import { useIntelFormat } from '../useIntelFormat';
import styles from '../Intelligence.module.css';
import FactGrid from './FactGrid';

type Props = { permission: IntelMailPermission | null; mails: IntelMail[] };

/** The user's permission to send mail without asking, and the last mails with the reason of each failure. */
const MailCard: React.FC<Props> = ({ permission, mails }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  return (
    <section className={styles.card} data-testid='intel-mail-card'>
      <div className={styles.cardHead}>
        <h3 className={styles.sectionTitle}>{t('intelligence.permission.title')}</h3>
        <Tag color={permission?.active ? 'green' : 'orange'}>
          {t(permission?.active ? 'intelligence.permission.active' : 'intelligence.permission.inactive')}
        </Tag>
      </div>
      {!permission?.active && <p className={styles.muted}>{t('intelligence.permission.inactiveHint')}</p>}
      {permission && (
        <FactGrid
          rows={[
            [t('intelligence.permission.account'), permission.account],
            [t('intelligence.permission.expires'), format.time(permission.expires) || permission.expires],
            [t('intelligence.permission.dailyLimit'), format.number(permission.dailyLimit)],
            [t('intelligence.permission.sentToday'), format.number(permission.sentToday)],
            [t('intelligence.permission.flashLeft'), format.number(permission.flashLeft)],
          ]}
        />
      )}
      <h3 className={styles.sectionTitle}>{t('intelligence.mail.recent')}</h3>
      {mails.length === 0 && <p className={styles.muted}>{t('intelligence.mail.noneYet')}</p>}
      <div className={styles.rows}>
        {mails.map((mail) => (
          <div key={mail.key} className={styles.source}>
            <div className={styles.tags}>
              <MailTag state={mail.state} />
              <Tag size='small'>{t(`intelligence.mail.kind.${mail.kind}`)}</Tag>
              <span className={styles.muted}>{format.time(mail.sentAt ?? mail.createdAt)}</span>
            </div>
            <div className={styles.wrapText}>{mail.subject}</div>
            {mail.error && mail.state !== 'sent' && (
              <div className={styles.errorText}>
                {t('intelligence.mail.reason', { reason: mailReason(t, mail.error) })}
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
};

export default MailCard;
