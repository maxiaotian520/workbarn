import type { InboxDraft, InboxSendResult } from '@/common/platformTypes';

/** A reply the agent proposes, for the user to read. */
export const REPLY_FENCE = 'reply';
/** The final reply the agent hands over once the user has told it to send. */
export const SEND_FENCE = 'send';

/** All ```<fence> blocks in a text, in order. */
export const fencedBlocks = (text: string, fence: string): string[] =>
  [...text.matchAll(new RegExp('```' + fence + '[ \\t]*\\r?\\n([\\s\\S]*?)```', 'g'))]
    .map((match) => match[1].trim())
    .filter(Boolean);

/** The newest proposed reply in the agent's answers (oldest first): the last ```reply block, else null. */
export function latestReply(texts: string[]): string | null {
  for (const text of texts.toReversed()) {
    const blocks = fencedBlocks(text, REPLY_FENCE);
    if (blocks.length) return blocks.at(-1) ?? null;
  }
  return null;
}

export type SendOutcome = { sent: boolean; message: string };

/**
 * Sends `body` as the reply to the message `key`: saves it as a draft in the same thread, then sends that draft.
 * `byUser`: the user sent it with their own click (their typed text, or the draft they were shown), so it goes out
 * directly. Otherwise (a reply the agent handed over) the mail connector shows the Windows confirmation dialog first
 * and nothing goes out unless the user clicks Yes there.
 */
export async function sendMailReply(key: string, body: string, byUser = false): Promise<SendOutcome> {
  const draft = (await window.workbarnAPI.request('inboxDraft', { key, body })) as InboxDraft;
  const result = (await window.workbarnAPI.request('inboxSend', {
    key,
    draftId: draft.draftId,
    byUser,
  })) as InboxSendResult;
  return { sent: result.sent, message: result.message };
}
