import { assistants as assistantsBridge } from '@/common/adapter/ipcBridge';
import { stripTaskMarker, type InboxMessageDetail, type InboxReminder, type InboxState } from '@/common/platformTypes';
import { getConversationOrNull } from '@renderer/pages/conversation/utils/conversationCache';
import { latestReply, sendMailReply } from '@renderer/pages/inbox/mailSend';
import { sendToConversation } from './deskApi';
import { oneLine } from './deskFormat';

/**
 * Instructions for one message from the desk assistant: the text goes to that message's own assistant conversation
 * (the same one the Messages page shows), which is created when the message has none yet. The agent only drafts;
 * when the user tells it to send, it hands the reply over and the mailbox asks in its Windows dialog first.
 */

/** How a reminder's instruction is getting on. */
export type MailProgress =
  | { phase: 'working' }
  /** The agent wrote a reply for the user to read. */
  | { phase: 'drafted'; detail: string }
  /** The agent answered without a reply draft. */
  | { phase: 'answered'; detail: string }
  /** A reply waits for the user's Yes in the Windows dialog. */
  | { phase: 'confirming' }
  | { phase: 'mailSent' }
  | { phase: 'notSent'; reason: string };

/** How often a conversation is checked while the agent works on an instruction. */
const WATCH_MS = 3000;
/** The agent gets this long to start before a quiet conversation counts as finished. */
const START_GRACE_MS = 20_000;
/** A watch never runs longer than this. */
const WATCH_MAX_MS = 30 * 60_000;

type AgentAnswers = Awaited<ReturnType<(typeof import('@renderer/pages/inbox/MailAiChat'))['agentAnswers']>>;

/** Thrown when no agent that can work on messages is set up. */
export class NoMailAgentError extends Error {}

const kindOf = (reminder: InboxReminder): 'email' | 'teams' | 'whatsapp' =>
  reminder.provider === 'teams' || reminder.provider === 'whatsapp' ? reminder.provider : 'email';

const platformRequest = async <T>(
  action: 'inboxRead' | 'inboxStatus',
  payload: Record<string, unknown>
): Promise<T> => {
  if (!window.workbarnAPI) throw new Error('Workbarn desktop API unavailable.');
  return (await window.workbarnAPI.request(action, payload)) as T;
};

/**
 * Sends `text` to the assistant conversation of the reminder's message and returns that conversation's id.
 * `chatLabel` and `locale` name a conversation that has to be created.
 */
export async function sendMailInstruction(
  reminder: InboxReminder,
  text: string,
  options: { chatLabel: string; locale: string }
): Promise<string> {
  // Loaded on first use: these modules bring the chat interface with them, which the ball does not need to show.
  const [mail, inboxAssistant] = await Promise.all([
    import('@renderer/pages/inbox/MailAiChat'),
    import('@renderer/pages/inbox/InboxAssistant'),
  ]);
  const thread = await mail.findChat(reminder.key);
  const lastId = thread.at(-1);
  if (lastId && (await getConversationOrNull(lastId))) {
    // Replies handed over before this instruction were settled back then (sent or declined): they are not sent now.
    mail.claimSendRequests(lastId, await mail.agentAnswers(lastId).catch((): AgentAnswers => []));
    await sendToConversation(lastId, text);
    return lastId;
  }

  const agents = mail.replyAgents(await assistantsBridge.list.invoke());
  const assistant = agents[0];
  if (!assistant) throw new NoMailAgentError('No agent is available for messages.');
  const [detail, inbox] = await Promise.all([
    platformRequest<InboxMessageDetail>('inboxRead', { key: reminder.key }),
    platformRequest<InboxState>('inboxStatus', {}),
  ]);
  const id = await mail.createMailConversation({
    messageKey: reminder.key,
    name: mail.mailChatName(options.chatLabel, detail),
    locale: options.locale,
    assistant,
    accounts: inbox.accounts,
    // The agent's own model and effort: nothing is picked here.
    options: {},
  });
  mail.writeChat(reminder.key, [id]);
  const access = inboxAssistant.inboxContext(inbox.accounts, inbox.messages);
  await sendToConversation(id, mail.buildMailPrompt(detail, text, kindOf(reminder), access));
  return id;
}

/**
 * Follows the conversation until the agent has answered the instruction: reports progress, and when the agent hands
 * over a reply to send (the user told it to), sends it through the mailbox, which asks in its Windows dialog first.
 * Returns the function that stops watching.
 */
export function watchMailInstruction(
  messageKey: string,
  conversationId: string,
  onProgress: (progress: MailProgress) => void
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sawProcessing = false;
  let sendOutcome: MailProgress | null = null;
  const startedAt = Date.now();

  const check = async (): Promise<boolean> => {
    const mail = await import('@renderer/pages/inbox/MailAiChat');
    const conversation = await getConversationOrNull(conversationId).catch((): undefined => undefined);
    if (stopped) return true;
    if (conversation === null) return true;
    const processing = conversation?.runtime?.is_processing === true;
    sawProcessing ||= processing;
    const answers = await mail.agentAnswers(conversationId).catch((): AgentAnswers => []);
    if (stopped) return true;
    const latest = mail.claimSendRequests(conversationId, answers).at(-1);
    if (latest) {
      onProgress({ phase: 'confirming' });
      try {
        const outcome = await sendMailReply(messageKey, latest.body);
        sendOutcome = outcome.sent ? { phase: 'mailSent' } : { phase: 'notSent', reason: outcome.message };
      } catch (error) {
        sendOutcome = { phase: 'notSent', reason: error instanceof Error ? error.message : String(error) };
      }
      if (stopped) return true;
      onProgress(sendOutcome);
    }
    const elapsed = Date.now() - startedAt;
    const finished = conversation !== undefined && !processing && (sawProcessing || elapsed > START_GRACE_MS);
    if (!finished) return elapsed > WATCH_MAX_MS;
    if (!sendOutcome) {
      const texts = answers.map((answer) => stripTaskMarker(answer.text));
      const draft = latestReply(texts.slice(-1));
      onProgress(
        draft
          ? { phase: 'drafted', detail: oneLine(draft) }
          : { phase: 'answered', detail: oneLine(texts.at(-1) ?? '') }
      );
    }
    return true;
  };

  const loop = (): void => {
    timer = setTimeout(() => {
      void check()
        .catch((): boolean => false)
        .then((done) => {
          if (!done && !stopped) loop();
        });
    }, WATCH_MS);
  };
  onProgress({ phase: 'working' });
  loop();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
