import React from 'react';
import { Tag } from '@arco-design/web-react';
import { useTranslation } from 'react-i18next';
import type { IntelCategory, IntelMailState, IntelStatus } from '@/common/types/intelligence';
import { useIntelFormat } from '../useIntelFormat';
import { IMPORTANT } from '../useIntelligence';

const STATUS_COLOR: Record<IntelStatus, string> = {
  verified: 'green',
  single: 'gray',
  pending: 'orange',
  corrected: 'red',
};
const MAIL_COLOR: Record<IntelMailState, string> = {
  queued: 'gray',
  sending: 'blue',
  sent: 'green',
  failed: 'red',
  held: 'orange',
};

export const CategoryTag: React.FC<{ category: IntelCategory }> = ({ category }) => {
  const { t } = useTranslation();
  return <Tag size='small'>{t(`intelligence.category.${category}`)}</Tag>;
};

export const StatusTag: React.FC<{ status: IntelStatus }> = ({ status }) => {
  const { t } = useTranslation();
  return (
    <Tag size='small' color={STATUS_COLOR[status]}>
      {t(`intelligence.status.${status}`)}
    </Tag>
  );
};

export const ImportanceTag: React.FC<{ importance: number }> = ({ importance }) => {
  const { t } = useTranslation();
  return (
    <Tag size='small' color={importance >= IMPORTANT ? 'orangered' : undefined}>
      {t('intelligence.importance', { value: importance })}
    </Tag>
  );
};

/** Shown only when the content came in late (computer asleep or offline). */
export const DelayTag: React.FC<{ minutes: number }> = ({ minutes }) => {
  const { t } = useTranslation();
  const format = useIntelFormat();
  if (minutes <= 0) return null;
  return (
    <Tag size='small' color='gold' title={t('intelligence.delayedHint')} data-testid='intel-delayed'>
      {t('intelligence.delayed', { duration: format.minutes(minutes) })}
    </Tag>
  );
};

export const MailTag: React.FC<{ state: IntelMailState }> = ({ state }) => {
  const { t } = useTranslation();
  return (
    <Tag size='small' color={MAIL_COLOR[state]}>
      {t(`intelligence.mail.${state}`)}
    </Tag>
  );
};
