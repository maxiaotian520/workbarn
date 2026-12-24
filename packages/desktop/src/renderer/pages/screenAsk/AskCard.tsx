import React, { forwardRef, useEffect, useRef } from 'react';
import { Button, Input } from '@arco-design/web-react';
import type { RefTextAreaType } from '@arco-design/web-react/es/Input';
import { Download, Send } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import AgentSwitch from '@/renderer/components/agentThread/AgentSwitch';
import styles from './ScreenAsk.module.css';

/** The marked part on its way to the clipboard. */
export type CopyState = 'copying' | 'copied' | 'failed';

const COPY_TEXT = {
  copying: 'screenAsk.select.copying',
  copied: 'screenAsk.select.copied',
  failed: 'screenAsk.select.copyFailed',
} as const;

/**
 * The small card beside the marked part: what to ask about it, which agent answers (Auto first, as in the chat's
 * agent switcher) and 发送. Enter sends, Shift+Enter starts a new line. The top row says that the marked part is on
 * the clipboard already; 完成, or Enter while no question is typed, closes with that. 保存到下载 needs no question: it keeps the
 * marked part as a picture in the Downloads folder.
 */
const AskCard = forwardRef<
  HTMLDivElement,
  {
    position: { x: number; y: number };
    question: string;
    onQuestion: (value: string) => void;
    agents: Assistant[];
    agent: string;
    onAgent: (value: string) => void;
    sending: boolean;
    onSend: () => void;
    saving: boolean;
    onSave: () => void;
    copyState: CopyState;
    onDone: () => void;
  }
>(
  (
    { position, question, onQuestion, agents, agent, onAgent, sending, onSend, saving, onSave, copyState, onDone },
    ref
  ) => {
    const { t } = useTranslation();
    const input = useRef<RefTextAreaType>(null);
    // The keyboard goes to the question as soon as the card appears.
    useEffect(() => {
      input.current?.focus();
    }, []);
    const empty = !question.trim();
    return (
      <div
        ref={ref}
        className={styles.card}
        style={{ left: position.x, top: position.y }}
        role='dialog'
        aria-label={t('screenAsk.select.dialog')}
        data-testid='screen-ask-card'
      >
        <div className={styles.copyRow}>
          <span
            className={copyState === 'failed' ? styles.copyFailed : undefined}
            role='status'
            data-state={copyState}
            data-testid='screen-ask-copy-state'
          >
            {t(COPY_TEXT[copyState])}
          </span>
          <Button size='mini' type='text' disabled={sending || saving} onClick={onDone} data-testid='screen-ask-done'>
            {t('screenAsk.select.done')}
          </Button>
        </div>
        <Input.TextArea
          ref={input}
          value={question}
          onChange={onQuestion}
          autoFocus
          autoSize={{ minRows: 2, maxRows: 6 }}
          placeholder={t('screenAsk.select.placeholder')}
          onPressEnter={(event) => {
            if (event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (sending || saving) return;
            if (empty) onDone();
            else onSend();
          }}
          data-testid='screen-ask-question'
        />
        <div className={styles.cardRow}>
          <AgentSwitch
            agents={agents}
            value={agent}
            onChange={onAgent}
            tooltip={t('screenAsk.select.agentTooltip')}
            className='flex-1 min-w-0'
            testId='screen-ask-agent'
          />
          {/* A plain title: an open tooltip would take Escape (see `popupOpen`). */}
          <Button
            size='small'
            className='flex-none'
            icon={<Download theme='outline' size='12' />}
            loading={saving}
            disabled={sending}
            onClick={onSave}
            title={t('screenAsk.select.saveTooltip')}
            data-testid='screen-ask-save'
          >
            {t('screenAsk.select.save')}
          </Button>
          <Button
            type='primary'
            size='small'
            className='flex-none'
            icon={<Send theme='outline' size='12' />}
            loading={sending}
            disabled={empty || saving}
            onClick={onSend}
            data-testid='screen-ask-send'
          >
            {t('screenAsk.select.send')}
          </Button>
        </div>
      </div>
    );
  }
);

AskCard.displayName = 'AskCard';

export default AskCard;
