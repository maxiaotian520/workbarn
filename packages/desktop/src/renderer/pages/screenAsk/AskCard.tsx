import React, { forwardRef, useEffect, useRef } from 'react';
import { Button, Input } from '@arco-design/web-react';
import type { RefTextAreaType } from '@arco-design/web-react/es/Input';
import { Send } from '@icon-park/react';
import { useTranslation } from 'react-i18next';
import type { Assistant } from '@/common/types/agent/assistantTypes';
import AgentSwitch from '@/renderer/components/agentThread/AgentSwitch';
import styles from './ScreenAsk.module.css';

/**
 * The small card beside the marked part: what to ask about it, which agent answers (Auto first, as in the chat's
 * agent switcher) and 发送. Enter sends, Shift+Enter starts a new line.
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
  }
>(({ position, question, onQuestion, agents, agent, onAgent, sending, onSend }, ref) => {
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
          if (!empty && !sending) onSend();
        }}
        data-testid='screen-ask-question'
      />
      <div className={styles.cardRow}>
        <AgentSwitch
          agents={agents}
          value={agent}
          onChange={onAgent}
          tooltip={t('screenAsk.select.agentTooltip')}
          className='w-160px flex-none'
          testId='screen-ask-agent'
        />
        <span className='flex-1' />
        <Button
          type='primary'
          size='small'
          icon={<Send theme='outline' size='12' />}
          loading={sending}
          disabled={empty}
          onClick={onSend}
          data-testid='screen-ask-send'
        >
          {t('screenAsk.select.send')}
        </Button>
      </div>
    </div>
  );
});

AskCard.displayName = 'AskCard';

export default AskCard;
