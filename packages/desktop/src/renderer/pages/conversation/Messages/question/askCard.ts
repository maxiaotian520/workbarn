import type { TMessage } from '@/common/chat/chatLib';
import { parseAskBlock, type AskBlockQuestion } from '@/common/platformTypes';
import { emitter } from '@/renderer/utils/emitter';

/** What the user chose and wrote for one question of a question card. */
export type QuestionDraft = {
  /** Chosen option labels (one for a single-select question). */
  labels: string[];
  /** What the user typed or dictated. */
  text: string;
};

export const emptyQuestionDraft = (): QuestionDraft => ({ labels: [], text: '' });

export const isQuestionAnswered = (draft: QuestionDraft): boolean =>
  draft.labels.length > 0 || draft.text.trim().length > 0;

/** A reply whose ask block may be shown as a question card. */
export type AskCard = { messageId: string; questions: AskBlockQuestion[] };

const textOf = (message: TMessage): string => {
  const content = (message.content as { content?: unknown } | undefined)?.content;
  return typeof content === 'string' ? content : '';
};

/** The question card of one agent reply, or null when the message is not a reply with a well-formed ask block. */
export function askCardOfMessage(message: TMessage | undefined): AskCard | null {
  if (!message || message.type !== 'text' || message.position !== 'left' || message.hidden) return null;
  // A teammate's message is one agent talking to another, not a question to the user.
  if ((message.content as { teammateMessage?: boolean }).teammateMessage === true) return null;
  const block = parseAskBlock(textOf(message));
  return block ? { messageId: message.id, questions: block.questions } : null;
}

/**
 * The question card a conversation shows: the one of its latest text message, when an agent wrote that message.
 * Anything the user (or Workbarn on the user's behalf) sent after it means the question was answered or passed
 * over, so the card is gone. `skip` leaves messages out that the chat does not show (e.g. replaced turns).
 */
export function findAskCard(messages: TMessage[], skip?: (message: TMessage) => boolean): AskCard | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.type !== 'text' || skip?.(message)) continue;
    if (message.position === 'right') return null;
    if (message.hidden || !textOf(message).trim()) continue;
    return askCardOfMessage(message);
  }
  return null;
}

/** The words around an answer; they come from i18n so every language gets its own. */
export type AskAnswerWords = {
  /** First line, e.g. 【回答】. */
  heading: string;
  /** Stands for a question the user left open, e.g. （未回答）. */
  unanswered: string;
  /** Between chosen options, e.g. 、 */
  labelSeparator: string;
  /** Between the chosen options and the user's own words, e.g. ； */
  textSeparator: string;
};

const oneLine = (text: string): string => text.replace(/\s*\n\s*/g, ' ').trim();

/**
 * The user's message that answers an ask block, as plain text:
 *
 *   【回答】
 *   1. <question> → <label>、<label>；<own words>
 *   2. <question> → （未回答）
 *
 * A single question is not numbered.
 */
export function composeAskAnswer(
  questions: ReadonlyArray<{ question: string }>,
  drafts: ReadonlyArray<QuestionDraft | undefined>,
  words: AskAnswerWords
): string {
  const lines = questions.map((question, index) => {
    const draft = drafts[index] ?? emptyQuestionDraft();
    const parts = [draft.labels.join(words.labelSeparator), oneLine(draft.text)].filter(Boolean);
    const answer = parts.join(words.textSeparator) || words.unanswered;
    const number = questions.length > 1 ? `${index + 1}. ` : '';
    return `${number}${oneLine(question.question)} → ${answer}`;
  });
  return [words.heading, ...lines].join('\n');
}

// Cards the user put aside ("I'll say it myself"), by reply id. Kept for this window only: after a restart the
// card of a still unanswered question is offered again.
const dismissedCards = new Set<string>();

export const dismissAskCard = (messageId: string): void => {
  dismissedCards.add(messageId);
};

export const isAskCardDismissed = (messageId: string): boolean => dismissedCards.has(messageId);

export type SendBoxSendOutcome = 'sent' | 'refused' | 'unavailable';

/**
 * Sends `input` as the user's message through the send box of that conversation (see `sendbox.send`). The send box
 * of the chat that holds `origin` goes first; any other send box of the conversation is the fallback. Resolves
 * `unavailable` when no send box of the conversation is on screen.
 */
export function sendThroughSendBox(
  conversationId: string,
  input: string,
  origin?: HTMLElement | null
): Promise<SendBoxSendOutcome> {
  return new Promise((resolve) => {
    let claimed = false;
    const claim = (): boolean => {
      if (claimed) return false;
      claimed = true;
      return true;
    };
    const done = (sent: boolean): void => resolve(sent ? 'sent' : 'refused');
    if (origin) emitter.emit('sendbox.send', { conversation_id: conversationId, input, origin, claim, done });
    if (!claimed) emitter.emit('sendbox.send', { conversation_id: conversationId, input, claim, done });
    if (!claimed) resolve('unavailable');
  });
}
