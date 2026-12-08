import { useConversationRuntimeView } from '@/renderer/pages/conversation/runtime/useConversationRuntimeView';
import { emitter } from '@/renderer/utils/emitter';
import { Message } from '@arco-design/web-react';
import React, { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  composeAskAnswer,
  dismissAskCard,
  isAskCardDismissed,
  sendThroughSendBox,
  type AskCard,
  type QuestionDraft,
} from './askCard';
import QuestionCard from './QuestionCard';

type AskBlockCardProps = {
  /** The reply and its questions (see `findAskCard`). */
  card: AskCard;
  /** The conversation that wrote the reply; no card while it is writing. */
  sourceConversationId: string;
  /** The conversation whose send box sends the answer: the one the user is typing to in this chat. */
  conversationId: string;
  /** Classes of the row around the card (the list's own row width and spacing). */
  className?: string;
};

/**
 * The question card of a reply's ask block (see `parseAskBlock`), shown under that reply while it waits for the
 * user. Submitting sends an ordinary message through the chat's send box, so memory, Auto, team and group handling
 * and the task follow-up treat it like a typed answer; the card then goes away with the next message in the chat.
 * Typing or dictating in the send box instead works just the same and removes the card too.
 */
const AskBlockCard: React.FC<AskBlockCardProps> = ({ card, sourceConversationId, conversationId, className }) => {
  const { t } = useTranslation();
  const { isProcessing } = useConversationRuntimeView(sourceConversationId);
  const rowRef = useRef<HTMLDivElement>(null);
  const [dismissed, setDismissed] = useState(() => isAskCardDismissed(card.messageId));
  const [sending, setSending] = useState(false);
  const [answered, setAnswered] = useState(false);

  const handleSubmit = useCallback(
    (drafts: QuestionDraft[]) => {
      const input = composeAskAnswer(card.questions, drafts, {
        heading: t('messages.askAnswerHeading'),
        unanswered: t('messages.askAnswerUnanswered'),
        labelSeparator: t('messages.askAnswerLabelSeparator'),
        textSeparator: t('messages.askAnswerTextSeparator'),
      });
      setSending(true);
      void sendThroughSendBox(conversationId, input, rowRef.current).then((outcome) => {
        setSending(false);
        // A refused send was already explained by the send box (the agent is busy, a group round is running…).
        if (outcome === 'sent') setAnswered(true);
        else if (outcome === 'unavailable') Message.warning(t('messages.askSendUnavailable'));
      });
    },
    [card.questions, conversationId, t]
  );

  const handleDismiss = useCallback(() => {
    dismissAskCard(card.messageId);
    setDismissed(true);
    emitter.emit('sendbox.focus', { conversation_id: conversationId, origin: rowRef.current });
  }, [card.messageId, conversationId]);

  if (dismissed || isProcessing) return null;

  return (
    <div ref={rowRef} className={className} data-testid='ask-block-card'>
      <QuestionCard
        questions={card.questions}
        require='any'
        status={answered ? 'answered' : null}
        busy={sending}
        dismissLabel={t('messages.askSelfAnswer')}
        onSubmit={handleSubmit}
        onDismiss={handleDismiss}
      />
    </div>
  );
};

export default AskBlockCard;
