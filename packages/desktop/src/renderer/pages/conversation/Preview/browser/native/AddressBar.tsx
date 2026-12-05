import React, { useEffect, useRef, useState } from 'react';
import { Button, Input, Tooltip } from '@arco-design/web-react';
import { Close, Left, Refresh, Right } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { BROWSER_BLANK_URL, resolveAddressBarInput } from '../constants';
import styles from './BrowserPanel.module.css';
import type { BrowserNavigation, BrowserTab } from './types';

type AddressBarProps = {
  /** The tab the frame shows; without one, an address opens a new tab. */
  tab: BrowserTab | undefined;
  onNavigate: (tabId: string, action: BrowserNavigation, url?: string) => void;
  onOpen: (url: string) => void;
  /** Buttons at the end of the bar (separate window / put back). */
  trailing?: React.ReactNode;
};

const shownAddress = (tab: BrowserTab | undefined): string => (!tab || tab.url === BROWSER_BLANK_URL ? '' : tab.url);

/** Back, forward, reload or stop, and the address (a URL, a bare host, or words to search for). */
const AddressBar: React.FC<AddressBarProps> = ({ tab, onNavigate, onOpen, trailing }) => {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(shownAddress(tab));
  const editing = useRef(false);
  const address = shownAddress(tab);
  // The page's address follows the page, except while the user is typing one.
  useEffect(() => {
    if (!editing.current) setDraft(address);
  }, [address, tab?.id]);

  const go = (): void => {
    const url = resolveAddressBarInput(draft);
    if (!url) return;
    editing.current = false;
    if (tab) onNavigate(tab.id, 'url', url);
    else onOpen(url);
  };
  const button = (
    action: Exclude<BrowserNavigation, 'url'>,
    icon: React.ReactNode,
    enabled: boolean
  ): React.ReactElement => (
    <Tooltip content={t(`preview.nativeBrowser.${action}`)} position='top'>
      <Button
        type='text'
        size='small'
        icon={icon}
        disabled={!enabled}
        aria-label={t(`preview.nativeBrowser.${action}`)}
        data-testid={`browser-${action}`}
        onClick={() => tab && onNavigate(tab.id, action)}
      />
    </Tooltip>
  );

  return (
    <div className={styles.address}>
      {button('back', <Left size='16' />, Boolean(tab?.canGoBack))}
      {button('forward', <Right size='16' />, Boolean(tab?.canGoForward))}
      {tab?.loading ? button('stop', <Close size='16' />, true) : button('reload', <Refresh size='16' />, Boolean(tab))}
      <Input
        className={styles.addressInput}
        size='small'
        value={draft}
        placeholder={t('preview.nativeBrowser.addressPlaceholder')}
        data-testid='browser-address'
        onChange={(value) => {
          editing.current = true;
          setDraft(value);
        }}
        onFocus={(event) => event.target.select()}
        onBlur={() => {
          editing.current = false;
          setDraft(address);
        }}
        onPressEnter={go}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          editing.current = false;
          setDraft(address);
        }}
      />
      {trailing}
    </div>
  );
};

export default AddressBar;
