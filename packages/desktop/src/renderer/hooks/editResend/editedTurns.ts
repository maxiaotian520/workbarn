import { WORKBARN_CONTEXT_END, WORKBARN_CONTEXT_START } from '@/common/platformTypes';

/**
 * A turn replaced by "edit and re-run": every message created in [from, until) is hidden
 * from the conversation view. Stored per conversation in this renderer's localStorage;
 * the messages themselves stay in the backend history.
 */
export type EditedTurn = { from: number; until: number };

export const EDITED_TURNS_CHANGED_EVENT = 'workbarn:edited-turns-changed';
const MAX_TURNS = 100;
const storageKey = (conversationId: string): string => `workbarn.editedTurns.${conversationId}`;

export function readEditedTurns(conversationId: string | undefined): EditedTurn[] {
  if (!conversationId || typeof localStorage === 'undefined') return [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey(conversationId)) || '[]');
    return Array.isArray(parsed)
      ? parsed.filter(
          (row): row is EditedTurn =>
            Boolean(row) && Number.isFinite((row as EditedTurn).from) && Number.isFinite((row as EditedTurn).until)
        )
      : [];
  } catch {
    return [];
  }
}

export function addEditedTurn(conversationId: string, turn: EditedTurn): void {
  const turns = [...readEditedTurns(conversationId), turn].slice(-MAX_TURNS);
  try {
    localStorage.setItem(storageKey(conversationId), JSON.stringify(turns));
  } catch {
    /* Storage full or unavailable: the old turn simply stays visible. */
  }
  window.dispatchEvent(new CustomEvent(EDITED_TURNS_CHANGED_EVENT, { detail: conversationId }));
}

export const isInEditedTurn = (createdAt: number | undefined, turns: EditedTurn[]): boolean =>
  createdAt !== undefined && turns.some((turn) => createdAt >= turn.from && createdAt < turn.until);

/** Instruction for the CLI when the latest request is replaced in the same conversation. */
export const REPLACE_LATEST_HINT =
  'The user edited and re-sent their previous request: this message REPLACES it. Ignore the previous request and any unfinished work from it; if files were already changed, check the current state before continuing.';

/** Instruction when the user edits an earlier message of a team conversation, re-run in place (see useEditResend). */
export const GROUP_EDIT_HINT =
  'The user edited one of their earlier messages and re-sent it: this message REPLACES that earlier message, and ' +
  "every message after it (yours and any other team member's) is void and hidden from the user. Answer the " +
  'edited message; if files were changed after the original message, check the current state before continuing.';

/** Intro of the history handed to a team member whose context was reset for an edit (see GroupChatPane). */
export const GROUP_EDIT_RESET_INTRO =
  'The user edited one of their earlier messages and re-sent it, so your context was reset: everything after that ' +
  'message is discarded. Below is your conversation with the user BEFORE the edited message, for context only:';

/**
 * The visible text plus a hidden block for the CLI. The block uses the project-memory markers,
 * so the chat shows only `text` while the agent still receives the instructions.
 */
export const buildEditedInput = (text: string, hidden: string): string =>
  `${text}\n\n${WORKBARN_CONTEXT_START}\n${hidden}\n${WORKBARN_CONTEXT_END}`;

const RERUN_INTRO =
  'The user is re-running an edited request in a new conversation. Below is the earlier part of the ORIGINAL conversation, ' +
  'before the edited message, for context only (later turns were discarded):';

/** Earlier turns, newest kept when over the limit, as context for a fresh conversation. */
export function buildTranscriptHint(
  turns: Array<{ role: 'user' | 'assistant'; text: string }>,
  limit = 16000,
  intro = RERUN_INTRO
): string {
  const lines: string[] = [];
  let size = 0;
  for (let index = turns.length - 1; index >= 0; index--) {
    const line = `${turns[index].role === 'user' ? 'User' : 'Assistant'}: ${turns[index].text.trim()}`;
    if (size + line.length > limit) break;
    lines.unshift(line);
    size += line.length;
  }
  return intro + '\n' + (lines.join('\n\n') || '(no earlier messages)');
}
