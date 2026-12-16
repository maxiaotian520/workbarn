import { ipcBridge } from '@/common';
import type { TMessage } from '@/common/chat/chatLib';
import { assistantRuntimeKey, type Assistant } from '@/common/types/agent/assistantTypes';
import { localFileRef } from '@/common/types/chatFile';
import { SCREEN_ASK_AUTO, type ScreenAskTicket } from '@/common/types/screenAsk';
import { adoptAutoDecision, autoStartChoice } from '@/renderer/components/agentThread/autoAgent';
import { buildEditedInput } from '@/renderer/hooks/editResend/editedTurns';
import { messageText } from '@/renderer/hooks/editResend/useEditResend';

/**
 * A screen ask becomes an ordinary conversation (listed in the sidebar like one started on the new-chat page, in a
 * temporary workspace, without a project): the user's question with the marked image attached. Marked with
 * `workbarn_screen_ask` so it can be told apart (and cleaned up) later.
 */

/** Hidden note sent with the question (the chat shows only the question itself). */
export const SCREEN_ASK_NOTE =
  'Workbarn screen ask: the attached image is the part of the screen the user marked. Keep the answer short; it is ' +
  'shown in a small floating window beside that spot.';

/** Longest part of the question used in the conversation's name. */
const TITLE_CHARS = 24;

/** The question as it appears in the conversation's name: one line, shortened. */
export function titleQuestion(question: string): string {
  const line = question.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line;
}

/** Thrown when no agent that can answer is set up. */
export class NoScreenAskAgentError extends Error {}

export type ScreenAskStart = {
  ticket: ScreenAskTicket;
  /** The agents offered in Workbarn (the same list as the chat's agent switcher). */
  agents: Assistant[];
  locale: string;
  /** The conversation's name. */
  title: string;
  /** Called with the new conversation's id before the question is sent, so its answer can be followed from start. */
  onCreated?: (conversationId: string) => void;
};

/**
 * Creates the conversation and sends the question with the image. Auto: asks which agent, model and effort answer
 * first (as the start composers do), creates the conversation with them and moves the decision to it. Answers the
 * conversation's id. (The agent picked is remembered by the main process when the ask is submitted.)
 */
export async function startScreenAsk({ ticket, agents, locale, title, onCreated }: ScreenAskStart): Promise<string> {
  const files = [localFileRef(ticket.imagePath)];
  const named = ticket.agent === SCREEN_ASK_AUTO ? undefined : agents.find((row) => row.id === ticket.agent);
  const fallback = named ?? agents[0];
  if (!fallback) throw new NoScreenAskAgentError('No agent is available.');
  const auto = ticket.agent === SCREEN_ASK_AUTO;
  const picked = auto
    ? await autoStartChoice({ agents, assistant: fallback, text: ticket.question, files })
    : undefined;
  const assistant = picked?.assistant ?? fallback;
  const model = picked?.model;
  const marker: Record<string, unknown> = { workbarn_screen_ask: true, ...picked?.extra };
  const created = await ipcBridge.conversation.create.invoke({
    name: title,
    assistant: {
      id: assistant.id,
      locale,
      conversation_overrides: { model, thought_level: picked?.thoughtLevel },
    },
    extra: {
      workbarn_engine: assistantRuntimeKey(assistant),
      // Shown in the header when the agent does not report its model itself (Codex).
      ...(model ? { current_model_id: model } : {}),
      ...marker,
    },
  });
  if (picked) void adoptAutoDecision(picked.decisionId, created.id);
  onCreated?.(created.id);
  const hidden = [picked?.note, SCREEN_ASK_NOTE].filter(Boolean).join('\n\n');
  await ipcBridge.conversation.ensureRuntime.invoke({ conversation_id: created.id }).catch((): undefined => undefined);
  await ipcBridge.acpConversation.sendMessage.invoke({
    input: buildEditedInput(ticket.question, hidden),
    conversation_id: created.id,
    files,
  });
  return created.id;
}

/** The agent's reply in a conversation so far: its visible text messages, in order. */
export function answerOf(messages: TMessage[]): string {
  return messages
    .filter((row) => row.position === 'left' && row.type === 'text')
    .toSorted((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0))
    .map((row) => messageText(row) ?? '')
    .filter(Boolean)
    .join('\n\n');
}

/** Reads the agent's reply as stored (the authority once the reply has finished). */
export async function readAnswer(conversationId: string): Promise<string> {
  const page = await ipcBridge.database.getConversationMessages.invoke({ conversation_id: conversationId, limit: 50 });
  return answerOf(page?.items ?? []);
}
