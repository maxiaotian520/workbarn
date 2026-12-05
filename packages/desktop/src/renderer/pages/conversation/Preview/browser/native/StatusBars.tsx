import React, { useState } from 'react';
import { Button, Spin, Tooltip } from '@arco-design/web-react';
import { Attention, CheckOne, Close, CloseOne, Down, Up } from '@icon-park/react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import styles from './BrowserPanel.module.css';
import type { BrowserNotice } from './useBrowserGroup';
import type { BrowserActivity, BrowserTab } from './types';

/** How many recent steps the opened activity bar lists. */
const STEPS_SHOWN = 12;

/** An agent handed the page to the user (sign in, solve a check, confirm) and waits for "done" or "cancel". */
export const AttentionBar: React.FC<{
  tab: BrowserTab;
  /** The waiting tab is not the one on screen: clicking the bar shows it. */
  onShow?: () => void;
  onAnswer: (outcome: 'done' | 'cancelled') => void;
}> = ({ tab, onShow, onAnswer }) => {
  const { t } = useTranslation();
  if (!tab.attention) return null;
  return (
    <div className={classNames(styles.bar, styles.attentionBar)} role='alert' data-testid='browser-attention'>
      <Attention size='16' className={styles.attention} />
      <span className={styles.barText} onClick={onShow}>
        <span className={styles.attentionKind}>{t(`preview.nativeBrowser.attention.${tab.attention.kind}`)}</span>
        {tab.attention.prompt}
      </span>
      <Button size='mini' type='primary' data-testid='browser-attention-done' onClick={() => onAnswer('done')}>
        {t(
          tab.attention.kind === 'certificate'
            ? 'preview.nativeBrowser.attention.trust'
            : 'preview.nativeBrowser.attention.done'
        )}
      </Button>
      <Button size='mini' data-testid='browser-attention-cancel' onClick={() => onAnswer('cancelled')}>
        {t('preview.nativeBrowser.attention.cancel')}
      </Button>
    </div>
  );
};

/** One sentence that goes away by itself: a saved sign-in, a finished download, a request that failed. */
export const NoticeBar: React.FC<{ notice: BrowserNotice | null; onClose: () => void }> = ({ notice, onClose }) => {
  const { t, i18n } = useTranslation();
  if (!notice) return null;
  const key = `preview.nativeBrowser.notice.${notice.code}`;
  // A code this version has no sentence for is not shown.
  const text = notice.failure
    ? t('preview.nativeBrowser.requestFailed', { reason: notice.failure })
    : notice.code && i18n.exists(key)
      ? t(key, { site: '', account: '', file: '', ...notice.params })
      : '';
  if (!text) return null;
  return (
    <div
      className={classNames(styles.bar, styles.noticeBar, notice.level === 'warn' && styles.noticeWarn)}
      role='status'
      data-testid='browser-notice'
    >
      <span className={styles.barText}>{text}</span>
      <Button
        type='text'
        size='mini'
        icon={<Close size='12' />}
        aria-label={t('common.close')}
        data-testid='browser-notice-close'
        onClick={onClose}
      />
    </div>
  );
};

const Step: React.FC<{ entry: BrowserActivity }> = ({ entry }) => {
  const { t } = useTranslation();
  const state = t(`preview.nativeBrowser.activity.${entry.status}`);
  return (
    <div className={styles.entry} data-testid='browser-activity-entry' data-status={entry.status}>
      <Tooltip content={entry.status === 'failed' && entry.error ? entry.error : state} position='top'>
        <span className={styles.tabIcon} aria-label={state}>
          {entry.status === 'running' ? (
            <Spin size={12} />
          ) : entry.status === 'ok' ? (
            <CheckOne size='14' className={styles.ok} />
          ) : (
            <CloseOne size='14' className={styles.failed} />
          )}
        </span>
      </Tooltip>
      <span className={styles.entryActor}>
        {t(
          entry.actor === 'agent'
            ? 'preview.nativeBrowser.activity.actorAgent'
            : 'preview.nativeBrowser.activity.actorUser'
        )}
      </span>
      <span className={styles.entrySummary} title={entry.summary}>
        {entry.summary || entry.tool}
      </span>
      <span className={classNames(styles.entryMeta, entry.status === 'failed' && styles.failed)}>
        {entry.status === 'failed'
          ? state
          : entry.ms !== undefined
            ? t('preview.nativeBrowser.activity.seconds', { seconds: (entry.ms / 1000).toFixed(1) })
            : ''}
      </span>
    </div>
  );
};

/**
 * What was done on the pages of this group, by the AI and by the user: the newest step on one line, the recent ones
 * on request. It is how the user checks that the AI is doing the right thing.
 */
export const ActivityBar: React.FC<{ entries: BrowserActivity[] }> = ({ entries }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const latest = entries[entries.length - 1];
  const toggle = t(open ? 'preview.nativeBrowser.activity.collapse' : 'preview.nativeBrowser.activity.expand');
  return (
    <div className={styles.activity} data-testid='browser-activity'>
      <div className={styles.activityHead}>
        <span className={styles.activityLabel}>{t('preview.nativeBrowser.activity.title')}</span>
        {latest ? (
          <Step entry={latest} />
        ) : (
          <span className={classNames(styles.entry, styles.muted)}>{t('preview.nativeBrowser.activity.empty')}</span>
        )}
        {entries.length > 1 && (
          <Tooltip content={toggle} position='top'>
            <Button
              type='text'
              size='mini'
              icon={open ? <Down size='14' /> : <Up size='14' />}
              aria-label={toggle}
              aria-expanded={open}
              data-testid='browser-activity-toggle'
              onClick={() => setOpen((value) => !value)}
            />
          </Tooltip>
        )}
      </div>
      {open && entries.length > 1 && (
        <div className={styles.activityList} data-testid='browser-activity-list'>
          {entries
            .slice(-STEPS_SHOWN - 1, -1)
            .reverse()
            .map((entry) => (
              <Step key={entry.id} entry={entry} />
            ))}
        </div>
      )}
    </div>
  );
};
