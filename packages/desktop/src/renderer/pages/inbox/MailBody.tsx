import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Message, Radio } from '@arco-design/web-react';
import { PictureOne } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { shell } from '@/common/adapter/ipcBridge';
import type { InboxMessageDetail } from '@/common/platformTypes';
import { openableLink, prepareMailHtml, whatsappFileOf } from './mailHtml';
import styles from './Inbox.module.css';

/** Upper bound for very long messages; normally the frame is exactly as tall as the message and its column scrolls. */
const MAX_FRAME = 30000;

/**
 * The message body as the sender formatted it (sanitised HTML in a sandbox without scripts), or as plain text.
 * Links open in the browser; remote images load only after the user allows them.
 */
export default function MailBody({
  detail,
  onResize,
  chat = false,
}: {
  detail: InboxMessageDetail;
  /** A Teams or WhatsApp chat: always shown as its bubbles, without the format switch or a frame border. */
  chat?: boolean;
  /** Called after the body is shown or changes height, so the reader can keep a chat at its newest message. */
  onResize?: () => void;
}): React.ReactElement {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'html' | 'text'>(detail.html ? 'html' : 'text');
  const [allowRemote, setAllowRemote] = useState(false);
  const [height, setHeight] = useState(240);
  const frame = useRef<HTMLIFrameElement>(null);
  const prepared = useMemo(
    () => (detail.html ? prepareMailHtml(detail.html, allowRemote) : null),
    [detail.html, allowRemote]
  );

  /**
   * The content's real height. The frame is collapsed for the reading, since a document never reports less than its
   * frame (and some mail sets `body { height: 100% }`), so the height also shrinks when the column gets wider.
   */
  const measure = (): void => {
    const element = frame.current;
    const root = element?.contentDocument?.documentElement;
    if (!element || !root) return;
    // Collapsing the frame shortens the scrolling column around it, which clamps its scroll position (to the top when
    // the frame is most of the content); keep where the reader was, e.g. a chat kept at its newest message.
    const scrolled: Array<[Element, number]> = [];
    for (let node = element.parentElement; node; node = node.parentElement) {
      if (node.scrollTop > 0) scrolled.push([node, node.scrollTop]);
    }
    const previous = element.style.height;
    element.style.height = '1px';
    const content = root.scrollHeight;
    element.style.height = previous;
    for (const [node, top] of scrolled) node.scrollTop = top;
    setHeight(Math.min(MAX_FRAME, Math.max(120, content + 2)));
  };

  useEffect(() => {
    const element = frame.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      measure();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [mode, prepared]);

  const onResizeRef = useRef(onResize);
  onResizeRef.current = onResize;
  useEffect(() => {
    onResizeRef.current?.();
  }, [height, mode, detail]);

  /** A file sent on WhatsApp: Workbarn saves it when needed, then opens it (or shows it in its folder). */
  const openWhatsAppFile = async (messageId: string): Promise<void> => {
    const close = Message.loading({ content: t('update.inbox.fileOpening'), duration: 0 });
    try {
      await window.workbarnAPI.request('inboxWhatsAppFile', { key: detail.key, messageId });
    } catch (error) {
      Message.error(
        t('update.inbox.fileOpenFailed', { reason: error instanceof Error ? error.message : String(error) })
      );
    } finally {
      close();
    }
  };

  const onLoad = (): void => {
    const document = frame.current?.contentDocument;
    if (!document) return;
    // Same-origin without scripts: only this page's code runs in the frame, and it routes clicks to the browser.
    document.addEventListener('click', (event) => {
      const anchor = (event.target as Element | null)?.closest?.('a');
      if (!anchor) return;
      event.preventDefault();
      const messageId = whatsappFileOf(anchor.getAttribute('href'));
      if (messageId) {
        void openWhatsAppFile(messageId);
        return;
      }
      const href = openableLink(anchor.getAttribute('href'));
      if (href) void shell.openExternal.invoke(href);
    });
    for (const image of document.images) image.addEventListener('load', measure);
    measure();
  };

  return (
    <div data-testid='inbox-body-wrap'>
      {detail.html && !chat && (
        <div className={styles.bodyBar}>
          <Radio.Group type='button' size='mini' value={mode} onChange={setMode} data-testid='inbox-body-mode'>
            <Radio value='html'>{t('update.inbox.formatted')}</Radio>
            <Radio value='text'>{t('update.inbox.plainText')}</Radio>
          </Radio.Group>
          <span className={styles.spacer} />
          {mode === 'html' && prepared && prepared.blockedImages > 0 && !allowRemote && (
            <>
              <span className={styles.bodyNote} title={t('update.inbox.imagesBlocked')}>
                {t('update.inbox.imagesBlocked')}
              </span>
              <Button
                size='mini'
                icon={<PictureOne theme='outline' size='12' />}
                onClick={() => setAllowRemote(true)}
                data-testid='inbox-show-images'
              >
                {t('update.inbox.showImages')}
              </Button>
            </>
          )}
        </div>
      )}
      {mode === 'html' && prepared ? (
        <iframe
          ref={frame}
          key={allowRemote ? 'remote' : 'local'}
          title={detail.subject}
          className={chat ? styles.chatFrame : styles.mailFrame}
          // No scripts, forms, popups or navigation; same origin only so this page can size it and route its links.
          sandbox='allow-same-origin'
          referrerPolicy='no-referrer'
          srcDoc={prepared.document}
          style={{ height }}
          onLoad={onLoad}
          data-testid='inbox-body-frame'
        />
      ) : (
        <div className={styles.mailBody} data-testid='inbox-body'>
          {detail.body || t('update.inbox.noBody')}
        </div>
      )}
    </div>
  );
}
