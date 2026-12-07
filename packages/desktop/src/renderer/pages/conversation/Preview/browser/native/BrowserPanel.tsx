import React, { useEffect, useState } from 'react';
import { Button, Tooltip } from '@arco-design/web-react';
import { Back, Close, EfferentFour, ListView, Lock } from '@icon-park/react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { globalNavigate } from '@renderer/utils/navigation';
import AddressBar from './AddressBar';
import styles from './BrowserPanel.module.css';
import { ActivityBar, AttentionBar, NoticeBar } from './StatusBars';
import TabStrip from './TabStrip';
import { browserRequest, takeBrowserOpens } from './browserApi';
import { useBrowserGroup } from './useBrowserGroup';
import { useNativeSurface } from './useNativeSurface';

export type BrowserPanelProps = {
  /** The tab group this frame shows: a conversation id, or the user's own group. */
  groupId: string;
  /** `window`: the frame fills a standalone browser window. */
  mode?: 'embedded' | 'window';
  /** This frame serves "open this address in the browser" requests of the interface (see `requestBrowserOpen`). */
  takesOpenRequests?: boolean;
  /** Shows a close button (the pages keep running for agents). */
  onClose?: () => void;
  className?: string;
};

/**
 * The frame around the pages of one tab group: tab strip, address bar, what the AI is doing, and the place where the
 * page goes. The pages are native views of the main process laid over that place — this component never loads a
 * page, so closing it, or moving the group into its own window, leaves them running.
 */
const BrowserPanel: React.FC<BrowserPanelProps> = ({
  groupId,
  mode = 'embedded',
  takesOpenRequests,
  onClose,
  className,
}) => {
  const { t } = useTranslation();
  // Another group the user chose to look at (another agent's tabs, or their own).
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => setPicked(null), [groupId]);
  const shownGroup = picked ?? groupId;
  const group = useBrowserGroup(shownGroup);
  const { activeTab, tabs, ready } = group;
  const embedded = mode === 'embedded';
  const surface = useNativeSurface(activeTab?.id, !embedded || !group.poppedOut, group.frameChanges);
  const outside = embedded && (group.poppedOut || surface.refused);
  const waiting = activeTab?.attention ? activeTab : tabs.find((tab) => tab.attention);

  // "Open the browser" without an address only needs a tab when the group has none.
  const [blankAsked, setBlankAsked] = useState(false);
  const { open } = group;
  useEffect(() => {
    if (!takesOpenRequests) return undefined;
    return takeBrowserOpens((request) => {
      setPicked(null);
      if (request.url)
        void browserRequest('tabs.open', { groupId, url: request.url }).catch((): undefined => undefined);
      else setBlankAsked(true);
    });
  }, [takesOpenRequests, groupId]);
  useEffect(() => {
    if (!blankAsked || !ready || picked) return;
    setBlankAsked(false);
    if (tabs.length === 0) open();
  }, [blankAsked, ready, picked, tabs.length, open]);

  const pickGroup = (): void =>
    void browserRequest<{ groupId: string | null }>('group.menu', { groupId: shownGroup })
      .then((answer) => {
        if (answer?.groupId) setPicked(answer.groupId === groupId ? null : answer.groupId);
      })
      .catch((): undefined => undefined);

  const iconButton = (
    label: string,
    icon: React.ReactNode,
    testId: string,
    onClick: () => void
  ): React.ReactElement => (
    <Tooltip content={label} position='top'>
      <Button type='text' size='small' icon={icon} aria-label={label} data-testid={testId} onClick={onClick} />
    </Tooltip>
  );

  return (
    <div className={classNames(styles.panel, className)} data-testid='browser-panel' data-group={shownGroup}>
      <TabStrip
        tabs={tabs}
        activeId={activeTab?.id}
        onActivate={group.activate}
        onClose={group.close}
        onMenu={group.tabMenu}
        onNew={() => group.open()}
        trailing={
          <>
            {(group.otherGroups > 0 || picked) &&
              iconButton(
                t('preview.nativeBrowser.otherGroups', { count: group.otherGroups }),
                <ListView size='16' />,
                'browser-groups',
                pickGroup
              )}
            {embedded &&
              iconButton(t('preview.nativeBrowser.vault'), <Lock size='16' />, 'browser-vault', () =>
                globalNavigate('/settings/vault')
              )}
            {onClose &&
              iconButton(t('preview.nativeBrowser.closePanel'), <Close size='16' />, 'browser-close', onClose)}
          </>
        }
      />
      <AddressBar
        tab={activeTab}
        onNavigate={group.navigate}
        onMute={group.setMuted}
        onOpen={group.open}
        trailing={
          embedded
            ? activeTab &&
              !outside &&
              iconButton(t('preview.nativeBrowser.popOut'), <EfferentFour size='16' />, 'browser-pop-out', () =>
                group.popOut(activeTab.id)
              )
            : iconButton(t('preview.nativeBrowser.popIn'), <Back size='16' />, 'browser-pop-in', group.popIn)
        }
      />
      {picked && (
        <div className={classNames(styles.bar, styles.noticeBar)} data-testid='browser-other-group'>
          <span className={styles.barText}>{t('preview.nativeBrowser.otherGroupNotice')}</span>
          <Button size='mini' data-testid='browser-back-to-current' onClick={() => setPicked(null)}>
            {t('preview.nativeBrowser.backToCurrent')}
          </Button>
        </div>
      )}
      {waiting && (
        <AttentionBar
          tab={waiting}
          onShow={waiting.id === activeTab?.id ? undefined : () => group.activate(waiting.id)}
          onAnswer={(outcome) => group.answer(waiting, outcome)}
        />
      )}
      <NoticeBar notice={group.notice} onClose={group.dismissNotice} />
      <div ref={surface.ref} className={styles.surface} data-testid='browser-surface'>
        {outside ? (
          <div className={styles.placeholder} data-testid='browser-popped-out'>
            <div className={styles.placeholderTitle}>{t('preview.nativeBrowser.poppedOutTitle')}</div>
            <div className={styles.placeholderHint}>{t('preview.nativeBrowser.poppedOutHint')}</div>
            <Button type='primary' size='small' data-testid='browser-put-back' onClick={group.popIn}>
              {t('preview.nativeBrowser.popIn')}
            </Button>
          </div>
        ) : ready && tabs.length === 0 ? (
          <div className={styles.placeholder} data-testid='browser-empty'>
            <div className={styles.placeholderTitle}>{t('preview.nativeBrowser.emptyTitle')}</div>
            <div className={styles.placeholderHint}>{t('preview.nativeBrowser.emptyHint')}</div>
            <Button type='primary' size='small' data-testid='browser-empty-new' onClick={() => group.open()}>
              {t('preview.nativeBrowser.newTab')}
            </Button>
          </div>
        ) : activeTab?.asleep ? (
          <div className={styles.placeholder} data-testid='browser-asleep'>
            <div className={styles.placeholderHint}>{t('preview.nativeBrowser.asleep')}</div>
            <Button size='small' onClick={() => group.navigate(activeTab.id, 'reload')}>
              {t('preview.nativeBrowser.reload')}
            </Button>
          </div>
        ) : null}
      </div>
      <ActivityBar entries={group.activity} />
    </div>
  );
};

export default BrowserPanel;
