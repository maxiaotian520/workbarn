/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * Modified by The Workbarn Authors.
 * SPDX-License-Identifier: Apache-2.0
 */

import { conversation } from '@/common/adapter/ipcBridge';
import type { IAskQuestion, IMessageAsk } from '@/common/chat/chatLib';
import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { emptyQuestionDraft, type QuestionDraft } from './askCard';
import QuestionCard from './QuestionCard';

type MessageQuestionProps = {
  message: IMessageAsk;
};

/**
 * Structured question card (`ask` frame — claude AskUserQuestion).
 *
 * One submit answers EVERY question at once: claude silently DROPS unanswered
 * questions on an allow (it does not re-ask — live 2.1.178), so per-question
 * submission would be silent data loss. Submit stays disabled until every
 * question has an answer; dismiss sends an explicit decline (a deny on the
 * wire), never an empty allow.
 *
 * The card itself (options, the field to type or dictate into) is the shared
 * QuestionCard; this component only owns the native answer channel.
 */
const MessageQuestion: React.FC<MessageQuestionProps> = React.memo(({ message }) => {
  const { t } = useTranslation();
  const content = message.content || ({} as IMessageAsk['content']);
  const questions = useMemo<IAskQuestion[]>(
    () => (Array.isArray(content.questions) ? content.questions : []),
    [content.questions]
  );
  const [submitted, setSubmitted] = useState<'answered' | 'declined' | null>(null);

  const requestId = content.request_id || message.id;

  const handleSubmit = useCallback(
    async (drafts: QuestionDraft[]) => {
      // claude keys its answers map by the question TEXT; a multi-select answer
      // is an array of labels (claude joins with ", "). The user's own words ride
      // as one more plain label — claude accepts arbitrary answer strings. Sent
      // over the DEDICATED ask channel, not the permission confirm endpoint.
      const answers = questions.map((q, i) => {
        const d = drafts[i] ?? emptyQuestionDraft();
        const labels = [...d.labels];
        if (d.text.trim()) labels.push(d.text.trim());
        return { question: q.question, labels };
      });
      await conversation.answerAsk.invoke({ conversation_id: message.conversation_id, request_id: requestId, answers });
      setSubmitted('answered');
    },
    [questions, message.conversation_id, requestId]
  );

  const handleDecline = useCallback(async () => {
    await conversation.answerAsk.invoke({
      conversation_id: message.conversation_id,
      request_id: requestId,
      decline: true,
    });
    setSubmitted('declined');
  }, [message.conversation_id, requestId]);

  return (
    <QuestionCard
      questions={questions}
      require='all'
      status={submitted}
      dismissLabel={t('messages.askDecline')}
      onSubmit={(drafts) => void handleSubmit(drafts)}
      onDismiss={() => void handleDecline()}
    />
  );
});

export default MessageQuestion;
