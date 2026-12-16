import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ipcBridge } from '@/common';
import { mergeTextMessageContent, transformMessage, type IMessageText } from '@/common/chat/chatLib';
import type { ScreenAskTicket } from '@/common/types/screenAsk';
import { stripWorkbarnContext } from '@/common/platformTypes';
import { replyAgents } from '@renderer/pages/inbox/MailAiChat';
import { getConversationOrNull } from '@renderer/pages/conversation/utils/conversationCache';
import { NoScreenAskAgentError, readAnswer, startScreenAsk, titleQuestion } from './askAgent';
import { screenAskTicket } from './screenAskApi';

/** While no streamed text arrives, the stored messages are read this often. */
export const ANSWER_POLL_MS = 4000;
/** Without any answer after this long, the bubble says so and points to Workbarn. */
export const ANSWER_TIMEOUT_MS = 2 * 60_000;

export type ScreenAnswerPhase =
  /** Reading the ticket, creating the conversation, sending. */
  | 'starting'
  /** Sent; the agent has not written anything yet. */
  | 'waiting'
  | 'streaming'
  | 'done'
  /** The agent asks the user to allow something (only possible in Workbarn). */
  | 'permission'
  /** No answer after `ANSWER_TIMEOUT_MS`. */
  | 'timeout'
  | 'failed';

export type ScreenAnswer = {
  phase: ScreenAnswerPhase;
  ticket: ScreenAskTicket | null;
  conversationId: string | null;
  /** The answer so far (Markdown). */
  text: string;
  /** Why the question could not be asked (phase `failed`). */
  error: string;
};

const INITIAL: ScreenAnswer = { phase: 'starting', ticket: null, conversationId: null, text: '', error: '' };

/** Asks are started once per bubble, also when the page's effects run twice. */
const started = new Set<string>();

/**
 * Asks the question of a screen ask (`askId`) and follows the answer: streamed text is joined per message as it
 * arrives; when the reply finishes, the stored reply replaces it (nothing a missed frame dropped is lost). While the
 * stream is quiet the stored messages are read every few seconds; after two minutes without any answer the phase is
 * `timeout`. Auto picks the agent before the conversation is created, so the answer always comes in this one
 * conversation (no other part is started for the first message).
 */
export function useScreenAnswer(askId: string): ScreenAnswer {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<ScreenAnswer>(INITIAL);

  useEffect(() => {
    if (!askId || started.has(askId)) return undefined;
    started.add(askId);
    let stopped = false;
    let conversationId: string | null = null;
    let finished = false;
    let lastFrameAt = Date.now();
    const startedAt = Date.now();
    const parts = new Map<string, IMessageText['content']>();
    const patch = (next: Partial<ScreenAnswer>): void => {
      if (!stopped) setState((previous) => ({ ...previous, ...next }));
    };
    const streamed = (): string =>
      [...parts.values()]
        .map((content) => stripWorkbarnContext(content.content).trim())
        .filter(Boolean)
        .join('\n\n');

    const finish = async (): Promise<void> => {
      if (finished || !conversationId) return;
      finished = true;
      const stored = await readAnswer(conversationId).catch((): string => '');
      const text = stored || streamed();
      patch(text ? { phase: 'done', text } : { phase: 'timeout' });
    };

    const stopStream = ipcBridge.acpConversation.responseStream.on((frame) => {
      if (stopped || finished || !conversationId || frame.conversation_id !== conversationId) return;
      lastFrameAt = Date.now();
      if (frame.type === 'acp_permission') {
        patch({ phase: 'permission' });
        return;
      }
      if (frame.type === 'finish') {
        void finish();
        return;
      }
      if (frame.type !== 'text' && frame.type !== 'content') return;
      const message = transformMessage(frame);
      if (message?.type !== 'text' || message.position === 'right' || message.hidden) return;
      const previous = parts.get(message.msg_id);
      parts.set(message.msg_id, previous ? mergeTextMessageContent(previous, message.content) : message.content);
      const text = streamed();
      if (text) setState((current) => (stopped ? current : { ...current, text, phase: 'streaming' }));
    });

    // The stream may stay quiet (missed frames, a slow start): the stored conversation is read meanwhile.
    const poll = setInterval(() => {
      if (stopped || finished || !conversationId) return;
      if (Date.now() - lastFrameAt < ANSWER_POLL_MS) return;
      const id = conversationId;
      void (async () => {
        const [conversation, stored] = await Promise.all([
          getConversationOrNull(id).catch((): undefined => undefined),
          readAnswer(id).catch((): string => ''),
        ]);
        if (stopped || finished) return;
        const processing = conversation?.runtime?.is_processing === true;
        if (stored && !processing && conversation) {
          finished = true;
          patch({ phase: 'done', text: stored });
          return;
        }
        if (stored) {
          setState((current) =>
            stopped || stored.length <= current.text.length
              ? current
              : { ...current, text: stored, phase: current.phase === 'permission' ? current.phase : 'streaming' }
          );
          return;
        }
        if (Date.now() - startedAt >= ANSWER_TIMEOUT_MS) {
          finished = true;
          patch({ phase: 'timeout' });
        }
      })();
    }, ANSWER_POLL_MS);

    void (async () => {
      try {
        const ticket = await screenAskTicket(askId);
        patch({ ticket });
        const agents = replyAgents(await ipcBridge.assistants.list.invoke());
        await startScreenAsk({
          ticket,
          agents,
          locale: i18n.language,
          title: t('screenAsk.conversationTitle', { question: titleQuestion(ticket.question) }),
          onCreated: (id) => {
            conversationId = id;
            lastFrameAt = Date.now();
            patch({ conversationId: id });
          },
        });
        setState((current) => (stopped || current.phase !== 'starting' ? current : { ...current, phase: 'waiting' }));
      } catch (error) {
        finished = true;
        const reason =
          error instanceof NoScreenAskAgentError
            ? t('screenAsk.answer.noAgents')
            : error instanceof Error
              ? error.message
              : String(error);
        patch({ phase: 'failed', error: reason });
      }
    })();

    return () => {
      stopped = true;
      stopStream();
      clearInterval(poll);
    };
    // The ask runs once per bubble; translations read at start are enough.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [askId]);

  return state;
}
