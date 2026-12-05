import React from 'react';
import { Button, Spin, Tooltip } from '@arco-design/web-react';
import { Attention, Close, Earth, Plus, Robot, Sleep } from '@icon-park/react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { browserTabLabelFromUrl, BROWSER_BLANK_URL } from '../constants';
import styles from './BrowserPanel.module.css';
import type { BrowserTab } from './types';

type TabStripProps = {
  tabs: BrowserTab[];
  activeId: string | undefined;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  /** Right click: the native tab menu (separate window, copy address, reload, close). */
  onMenu: (tabId: string) => void;
  onNew: () => void;
  /** Buttons at the end of the strip (other groups, close the panel). */
  trailing?: React.ReactNode;
};

/** What a tab is doing, most important first: waiting for the user, driven by the AI, loading, asleep. */
const TabMark: React.FC<{ tab: BrowserTab }> = ({ tab }) => {
  const { t } = useTranslation();
  if (tab.attention)
    return (
      <Tooltip content={t('preview.nativeBrowser.needsYou')}>
        <span className={classNames(styles.tabIcon, styles.attention)} data-testid='browser-tab-attention'>
          <Attention size='14' />
        </span>
      </Tooltip>
    );
  if (tab.busy?.actor === 'agent')
    return (
      <Tooltip content={tab.busy.label || t('preview.nativeBrowser.busyAgent')}>
        <span className={classNames(styles.tabIcon, styles.busy)} data-testid='browser-tab-busy'>
          <Robot size='14' />
        </span>
      </Tooltip>
    );
  if (tab.loading)
    return (
      <span
        className={styles.tabIcon}
        data-testid='browser-tab-loading'
        aria-label={t('preview.nativeBrowser.loading')}
      >
        <Spin size={12} />
      </span>
    );
  if (tab.asleep)
    return (
      <Tooltip content={t('preview.nativeBrowser.asleep')}>
        <span className={classNames(styles.tabIcon, styles.muted)} data-testid='browser-tab-asleep'>
          <Sleep size='14' />
        </span>
      </Tooltip>
    );
  return (
    <span className={classNames(styles.tabIcon, styles.muted)}>
      {tab.favicon ? <img src={tab.favicon} alt='' /> : <Earth size='14' />}
    </span>
  );
};

/** The tabs of one group. The pages are not here: the strip only says which one the frame shows. */
const TabStrip: React.FC<TabStripProps> = ({ tabs, activeId, onActivate, onClose, onMenu, onNew, trailing }) => {
  const { t } = useTranslation();
  return (
    <div className={styles.strip}>
      <div className={styles.tabs} role='tablist'>
        {tabs.map((tab) => {
          const title =
            tab.title ||
            (tab.url && tab.url !== BROWSER_BLANK_URL
              ? browserTabLabelFromUrl(tab.url)
              : t('preview.nativeBrowser.newTab'));
          return (
            <div
              key={tab.id}
              role='tab'
              tabIndex={0}
              aria-selected={tab.id === activeId}
              className={classNames(styles.tab, tab.id === activeId && styles.tabActive)}
              title={title}
              data-testid={`browser-tab-${tab.id}`}
              onClick={() => onActivate(tab.id)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') onActivate(tab.id);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                onMenu(tab.id);
              }}
              onAuxClick={(event) => {
                if (event.button === 1) onClose(tab.id);
              }}
            >
              <TabMark tab={tab} />
              <span className={styles.tabTitle}>{title}</span>
              <Button
                type='text'
                size='mini'
                icon={<Close size='12' />}
                aria-label={t('preview.nativeBrowser.closeTab')}
                data-testid={`browser-tab-close-${tab.id}`}
                onClick={(event) => {
                  event.stopPropagation();
                  onClose(tab.id);
                }}
              />
            </div>
          );
        })}
        <Tooltip content={t('preview.nativeBrowser.newTab')}>
          <Button
            type='text'
            size='mini'
            className='self-center'
            icon={<Plus size='14' />}
            aria-label={t('preview.nativeBrowser.newTab')}
            data-testid='browser-new-tab'
            onClick={onNew}
          />
        </Tooltip>
      </div>
      {trailing}
    </div>
  );
};

export default TabStrip;
