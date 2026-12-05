import React, { useCallback, useEffect, useRef } from 'react';
import { Alert, Button, Spin } from '@arco-design/web-react';
import { Inbox, Left, LinkOne, ListView, ShoppingBag } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import useSWR from 'swr';
import { shell } from '@/common/adapter/ipcBridge';
import type { InboxMessage, InboxMessageDetail } from '@/common/platformTypes';
import { useResizableSplit } from '@/renderer/hooks/ui/useResizableSplit';
import MailAiChat from './MailAiChat';
import MailBody from './MailBody';
import styles from './Inbox.module.css';

/** How close to the bottom (px) still counts as "reading the newest message" in a chat. */
const FOLLOW_SLACK = 80;

/** Width of the assistant column on the Messages page, in px (the list or message beside it keeps at least 360). */
export const ASSISTANT_PANE_WIDTH = { default: 680, min: 360, max: 1200 };

/**
 * The assistant column's width on the Messages page: dragged at its left edge (double-click resets it), shared by
 * the message list and an open message, and remembered on this computer.
 */
export function useAssistantPaneWidth(): { gridStyle: React.CSSProperties; handle: React.ReactElement } {
  const { splitRatio, createDragHandle } = useResizableSplit({
    unit: 'px',
    defaultWidth: ASSISTANT_PANE_WIDTH.default,
    minWidth: ASSISTANT_PANE_WIDTH.min,
    maxWidth: ASSISTANT_PANE_WIDTH.max,
    storageKey: 'workbarn.inbox.assistantWidth',
  });
  return {
    gridStyle: { '--inbox-side-width': `${splitRatio}px` } as React.CSSProperties,
    // Dragging left widens the column on the right, so the drag runs in reverse.
    handle: createDragHandle({ reverse: true, linePlacement: 'end', className: styles.sideHandle }),
  };
}

/** Width of the built-in browser beside the Messages page, in px (the page keeps room for the assistant, see CSS). */
export const BROWSER_PANE_WIDTH = { default: 820, min: 420, max: 1800 };

/**
 * The built-in browser's width on the Messages page: dragged at its left edge (double-click resets it) and remembered
 * on this computer. The page inside follows the frame every animation frame, so it resizes along with the drag.
 */
export function useBrowserPaneWidth(): { columnStyle: React.CSSProperties; handle: React.ReactElement } {
  const { splitRatio, createDragHandle } = useResizableSplit({
    unit: 'px',
    defaultWidth: BROWSER_PANE_WIDTH.default,
    minWidth: BROWSER_PANE_WIDTH.min,
    maxWidth: BROWSER_PANE_WIDTH.max,
    storageKey: 'workbarn.inbox.browserWidth',
  });
  return {
    columnStyle: { '--inbox-browser-width': `${splitRatio}px` } as React.CSSProperties,
    // Dragging left widens the browser on the right, so the drag runs in reverse.
    handle: createDragHandle({ reverse: true, linePlacement: 'end', className: styles.browserHandle }),
  };
}

/**
 * One message in full. Left: header and the body as the sender formatted it (the column scrolls). Right, always in
 * view: the mail assistant, one conversation for summaries, drafts and sending. Opening it also files the message in
 * shared memory (main process).
 */
export default function MailReader({
  row,
  sourceLabel,
  onBack,
  isAd,
  onSetAd,
  topicId,
  onOpenTopic,
}: {
  row: InboxMessage;
  sourceLabel: string;
  onBack: () => void;
  /** Whether the message is currently filed as an ad. */
  isAd: boolean;
  /** Files mail from this sender as ads (true) or in the inbox (false) from now on. */
  onSetAd: (ad: boolean) => void;
  /** The topic this mail is filed under, if any. */
  topicId?: string;
  /** Shows the record of that topic. */
  onOpenTopic?: (topicId: string) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const pane = useAssistantPaneWidth();
  /** A Teams or WhatsApp chat: members instead of sender/recipients, no ad correction, the assistant talks about a chat. */
  const teams = row.provider === 'teams' || row.provider === 'whatsapp';
  const { data, error, isLoading } = useSWR(
    ['inbox.read', row.key],
    async () => (await window.workbarnAPI.request('inboxRead', { key: row.key })) as InboxMessageDetail,
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );

  // A chat reads oldest to newest, so it opens at the newest message (the bottom) and stays there as the transcript
  // grows (e.g. after sending), unless the user has scrolled up to read earlier messages.
  const column = useRef<HTMLDivElement>(null);
  const followEnd = useRef(true);
  useEffect(() => {
    followEnd.current = true;
  }, [row.key]);
  const onColumnScroll = (): void => {
    const element = column.current;
    if (!element) return;
    followEnd.current = element.scrollHeight - element.scrollTop - element.clientHeight < FOLLOW_SLACK;
  };
  const keepAtEnd = useCallback(() => {
    const element = column.current;
    if (!teams || !element || !followEnd.current) return;
    element.scrollTop = element.scrollHeight;
  }, [teams]);

  // Esc goes back to the list (not while typing).
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const typing =
        event.target instanceof Element && event.target.closest('textarea, input, [contenteditable="true"]');
      if (event.key !== 'Escape' || typing) return;
      onBack();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack]);

  return (
    <div className={styles.reader} data-testid='inbox-reader'>
      <div className={styles.readerBar}>
        <Button type='secondary' icon={<Left />} onClick={onBack} data-testid='inbox-back'>
          {t('update.inbox.back')}
        </Button>
        <span className={styles.spacer} />
        {!teams && (
          <Button
            size='small'
            icon={isAd ? <Inbox theme='outline' size='12' /> : <ShoppingBag theme='outline' size='12' />}
            onClick={() => onSetAd(!isAd)}
            data-testid='inbox-ad-toggle'
          >
            {t(isAd ? 'update.inbox.notAd' : 'update.inbox.markAd')}
          </Button>
        )}
        {row.link && (
          <Button
            size='small'
            type='outline'
            icon={<LinkOne theme='outline' size='12' />}
            onClick={() => void shell.openExternal.invoke(row.link as string)}
            data-testid='inbox-open'
          >
            {t(row.provider === 'teams' ? 'update.inbox.openTeams' : 'update.inbox.open')}
          </Button>
        )}
      </div>
      <div className={styles.readerGrid} style={pane.gridStyle}>
        <div className={styles.mailCard} ref={column} onScroll={onColumnScroll} data-testid='inbox-mail-column'>
          <div className={styles.mailSubjectRow}>
            <div className={styles.mailSubject}>{data?.subject || row.subject || t('update.inbox.noSubject')}</div>
            {topicId && onOpenTopic && (
              <Button
                size='small'
                type='outline'
                className='shrink-0'
                icon={<ListView theme='outline' size='12' />}
                onClick={() => onOpenTopic(topicId)}
                data-testid='inbox-view-topic'
              >
                {t('update.inbox.topicView')}
              </Button>
            )}
          </div>
          <div className={teams ? styles.chatMeta : styles.mailMeta}>
            {!teams && (
              <span>
                {t('update.inbox.from')}: {data?.from || row.from}
              </span>
            )}
            {/* A chat's members only add something in a group; a one-to-one chat is already named after the person. */}
            {data && data.to.length > (teams ? 2 : 0) && (
              <span>
                {t(teams ? 'update.inbox.members' : 'update.inbox.to')}: {data.to.join(', ')}
              </span>
            )}
            {data && data.cc.length > 0 && (
              <span>
                {t('update.inbox.cc')}: {data.cc.join(', ')}
              </span>
            )}
            <span>
              {teams
                ? sourceLabel
                : `${sourceLabel} · ${new Date(data?.receivedAt || row.receivedAt).toLocaleString()}`}
            </span>
          </div>
          {isLoading && <Spin className='w-full py-24px' />}
          {error && (
            <Alert
              type='error'
              content={t('update.inbox.readFailed', {
                reason: error instanceof Error ? error.message : String(error),
              })}
            />
          )}
          {data && (
            <>
              <MailBody detail={data} onResize={keepAtEnd} chat={teams} />
              {data.truncated && <div className={styles.adsNote}>{t('update.inbox.truncated')}</div>}
            </>
          )}
        </div>
        {data && (
          <div className={styles.sideColumn} data-testid='inbox-side-column'>
            {pane.handle}
            <div className={styles.aiPane}>
              <div className={styles.paneTitle}>
                {t(teams ? 'update.inbox.assistantTitle' : 'update.inbox.aiTitle')}
              </div>
              <MailAiChat
                detail={data}
                kind={row.provider === 'teams' || row.provider === 'whatsapp' ? row.provider : 'email'}
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
