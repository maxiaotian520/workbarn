import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Tooltip } from '@arco-design/web-react';
import { Check, Copy, LinkOut } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import MarkdownView from '@/renderer/components/Markdown';
import { openDeskTarget } from '@renderer/pages/deskAssistant/deskApi';
import { screenAskAnswerWindow } from './screenAskApi';
import { useScreenAnswer } from './useScreenAnswer';
import styles from './ScreenAsk.module.css';

/** Room around the card in its window (its shadow), on each side. */
const WINDOW_MARGIN = 8;
/** How long 「已复制」 shows after copying. */
const COPIED_MS = 1500;

/** Keeps a click on a control from reaching the card (which closes the bubble). */
const keep = (event: { stopPropagation: () => void }): void => event.stopPropagation();

/**
 * The answer bubble of a screen ask (`#/screen-ask/answer?ask=<askId>`): a translucent card beside the marked spot
 * that asks the question and shows the answer as it is written. A click anywhere on it closes it (the conversation
 * stays in Workbarn); its two small buttons copy the answer or open the conversation in Workbarn.
 */
const AnswerPage: React.FC = () => {
  const { t } = useTranslation();
  const [query] = useSearchParams();
  const askId = query.get('ask') ?? '';
  const answer = useScreenAnswer(askId);
  const card = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const readySent = useRef(false);

  const close = useCallback(() => {
    void screenAskAnswerWindow({ askId, op: 'close' }).catch((error: unknown) =>
      console.warn('[ScreenAsk] could not close the answer:', error)
    );
  }, [askId]);

  const open = useCallback(() => {
    if (answer.conversationId)
      void openDeskTarget({ kind: 'conversation', conversationId: answer.conversationId })
        .catch((error: unknown) => console.warn('[ScreenAsk] could not open Workbarn:', error))
        .finally(close);
  }, [answer.conversationId, close]);

  const copy = useCallback(() => {
    if (!answer.text) return;
    void navigator.clipboard
      ?.writeText(answer.text)
      .then(() => setCopied(true))
      .catch((error: unknown) => console.warn('[ScreenAsk] could not copy:', error));
  }, [answer.text]);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  // The window takes the card's size (plus room for its shadow) whenever the card changes size.
  useLayoutEffect(() => {
    const element = card.current;
    if (!element || !askId) return undefined;
    const report = (): void => {
      const { width, height } = element.getBoundingClientRect();
      if (width <= 0 || height <= 0) return;
      void screenAskAnswerWindow({
        askId,
        op: 'resize',
        width: Math.ceil(width) + WINDOW_MARGIN * 2,
        height: Math.ceil(height) + WINDOW_MARGIN * 2,
      }).catch((): null => null);
    };
    report();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(report);
    observer.observe(element);
    return () => observer.disconnect();
  }, [askId]);

  // Shown once the question is on the card (or it is clear it cannot be asked).
  const drawn = Boolean(answer.ticket) || answer.phase === 'failed';
  useEffect(() => {
    if (!drawn || readySent.current || !askId) return;
    readySent.current = true;
    void screenAskAnswerWindow({ askId, op: 'ready' }).catch((): null => null);
  }, [askId, drawn]);

  const waiting = answer.phase === 'starting' || answer.phase === 'waiting';
  return (
    <div className={styles.bubbleRoot}>
      <div
        ref={card}
        className={styles.bubble}
        onClick={close}
        role='dialog'
        aria-label={t('screenAsk.answer.closeHint')}
        title={t('screenAsk.answer.closeHint')}
        data-testid='screen-ask-answer'
        data-phase={answer.phase}
      >
        <div className={styles.bubbleHead}>
          <span className={styles.question} data-testid='screen-ask-answer-question'>
            {answer.ticket?.question ?? ''}
          </span>
          <Tooltip content={copied ? t('screenAsk.answer.copied') : t('screenAsk.answer.copy')} mini>
            <Button
              size='mini'
              type='text'
              icon={copied ? <Check theme='outline' size='14' /> : <Copy theme='outline' size='14' />}
              aria-label={t('screenAsk.answer.copy')}
              disabled={!answer.text}
              onClick={(event) => {
                keep(event);
                copy();
              }}
              data-testid='screen-ask-copy'
            />
          </Tooltip>
          <Tooltip content={t('screenAsk.answer.open')} mini>
            <Button
              size='mini'
              type='text'
              icon={<LinkOut theme='outline' size='14' />}
              aria-label={t('screenAsk.answer.open')}
              disabled={!answer.conversationId}
              onClick={(event) => {
                keep(event);
                open();
              }}
              data-testid='screen-ask-open'
            />
          </Tooltip>
        </div>
        <div className={styles.answer} data-testid='screen-ask-answer-body'>
          {answer.text ? <MarkdownView>{answer.text}</MarkdownView> : null}
          {!answer.text && waiting && (
            <div className={styles.waiting} data-testid='screen-ask-waiting'>
              <span className={styles.dots} aria-hidden='true'>
                <span />
                <span />
                <span />
              </span>
              {t('screenAsk.answer.looking')}
            </div>
          )}
          {answer.phase === 'permission' && (
            <Button
              type='text'
              size='small'
              className='!px-0'
              onClick={(event) => {
                keep(event);
                open();
              }}
              data-testid='screen-ask-permission'
            >
              {t('screenAsk.answer.permission')}
            </Button>
          )}
          {answer.phase === 'timeout' && !answer.text && (
            <Button
              type='text'
              size='small'
              className='!px-0'
              disabled={!answer.conversationId}
              onClick={(event) => {
                keep(event);
                open();
              }}
              data-testid='screen-ask-timeout'
            >
              {t('screenAsk.answer.noAnswer')}
            </Button>
          )}
          {answer.phase === 'failed' && (
            <div className={styles.notice} data-testid='screen-ask-failed'>
              {t('screenAsk.answer.failed', { reason: answer.error })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default AnswerPage;
