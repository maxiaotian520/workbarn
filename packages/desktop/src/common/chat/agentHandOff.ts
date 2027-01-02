/**
 * @license
 * Copyright 2026 The Workbarn Authors
 * SPDX-License-Identifier: MIT
 */

import { WORKBARN_CONTEXT_END, WORKBARN_CONTEXT_START } from '@/common/platformTypes';

/*
 * How a conversation goes on with another agent, shared by the chat (renderer) and the phone entrance (main process).
 */

/** Earlier turns handed to an agent that takes over a conversation. */
export const HANDOFF_CHARS = 16000;
export const SWITCH_INTRO =
  'You are taking over this conversation from another AI agent; the user switched agents but it is the same ' +
  'conversation. Below is the conversation so far, for context only. Continue from it and answer my message above:';

/** Said instead when 「临时聊天」 was switched off: the same agent goes on, in a session that again knows everything. */
export const TEMP_ENDED_INTRO =
  'The user switched 「临时聊天」 (temporary chat) off. This is the same conversation going on in a new session, with ' +
  'Workbarn memory again. Below is the conversation so far, for context only. Continue from it and answer my message above:';

/** 「临时聊天」 as the user set it; kept on the conversation the user sees (its root). */
export const TEMP_CHAT_KEY = 'workbarn_temp_chat';
/**
 * On one backend conversation: its agent session began without the earlier conversation. The main process attaches no
 * memory to its messages and does not write them to memory.
 */
export const TEMP_PART_KEY = 'workbarn_temp_part';
/** What a conversation is created with when 「临时聊天」 is on before its first message. */
export const TEMP_CHAT_START = { [TEMP_CHAT_KEY]: true, [TEMP_PART_KEY]: true };

type WithExtra = { extra?: unknown } | null | undefined;
const extraOf = (row: WithExtra): Record<string, unknown> => (row?.extra ?? {}) as Record<string, unknown>;

/** Whether this backend conversation is a temporary one. */
export const isTempPart = (row: WithExtra): boolean => extraOf(row)[TEMP_PART_KEY] === true;

/** Whether 「临时聊天」 is on for a conversation (read from its root). A copy of a temporary part starts as one. */
export const isTempChat = (row: WithExtra): boolean => {
  const value = extraOf(row)[TEMP_CHAT_KEY];
  return typeof value === 'boolean' ? value : isTempPart(row);
};

/**
 * The parts whose turns the next part is told about: all of them, or, while 「临时聊天」 is on, only the temporary ones
 * at the end (none when the temporary chat is just beginning).
 */
export function partsToHandOver<T>(parts: T[], temp: boolean, rowOf: (part: T) => WithExtra): T[] {
  if (!temp) return parts;
  let from = parts.length;
  while (from > 0 && isTempPart(rowOf(parts[from - 1]))) from--;
  return parts.slice(from);
}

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

/**
 * Hidden note sent with a message Auto judged a big job: the agent answering it acts as dispatcher with the auto_*
 * tools (phase 2). Without those tools it simply does the job itself.
 */
export const AUTO_DISPATCH_NOTE =
  'Workbarn Auto: this request is a big job. If the auto_dispatch tools are available, act as the dispatcher: split ' +
  'it into independent parts (parts that depend on each other go, in order, to the same worker); send each part ' +
  'with auto_dispatch, choosing brand, model and effort from the scenario table in the auto_dispatch description ' +
  '(Claude Code for code and reasoning, Codex for images and writing, Gemini for video, audio, very long material and ' +
  'independent research parts; brand cursor, Grok, only for tiny unimportant chores in one batch), and a fallbackBrand; follow them with auto_wait / ' +
  'auto_status; check every result with auto_result, merge code parts with auto_merge (send the cross-brand review ' +
  'it asks for; ask the user when it needs the user); then answer the user with one summary. Do not change files ' +
  'yourself. If the tools are not available, do the job yourself.';

/** The conversation's own place, copied to the next part: its folder and where in Workbarn it belongs. */
const CARRIED_KEYS = new Set(['workspace', 'is_temporary_workspace', 'custom_workspace']);
/** Workbarn keys that describe one backend conversation, not the conversation the user sees. */
const PER_PART_KEYS = new Set([
  'workbarn_engine',
  'workbarn_thread',
  'workbarn_thread_parts',
  'workbarn_team_id',
  'workbarn_import',
  // Auto is a setting of the conversation (its root); the reason belongs to the part Auto chose.
  'workbarn_auto',
  'workbarn_auto_reason',
  'workbarn_auto_rule',
  // 「强力搜索」 is a setting of the conversation (its root); parts follow it through `workbarn_thread`.
  'workbarn_strong_search',
  // 「临时聊天」: the choice is the root's; whether a part is temporary is decided when it is created.
  TEMP_CHAT_KEY,
  TEMP_PART_KEY,
]);
/** Workbarn's own memory server is attached by Workbarn to every new part; it is not carried. */
const MEMORY_SERVER = 'workbarn_project_memory';

/**
 * What the next part is created with: the conversation's folder and Workbarn page (Messages, improvement
 * workbench, app dock, Code mode…), the same MCP connections, linked to the root, for the new agent. Everything tied
 * to the previous agent (session, model, mode, team slot, skills snapshot) stays behind.
 */
export function continueWith(
  previous: Record<string, unknown> | undefined,
  rootId: string,
  engine: string,
  model?: string
): { extra: Record<string, unknown>; mcpIds: string[] } {
  const source = previous ?? {};
  const kept = Object.fromEntries(
    Object.entries(source).filter(
      ([key]) => CARRIED_KEYS.has(key) || (key.startsWith('workbarn_') && !PER_PART_KEYS.has(key))
    )
  );
  const mcpIds = Array.isArray(source.mcp_server_ids)
    ? source.mcp_server_ids.filter((id): id is string => typeof id === 'string')
    : [];
  const sessionServers = Array.isArray(source.session_mcp_servers)
    ? source.session_mcp_servers.filter((row) => (row as { name?: unknown } | null)?.name !== MEMORY_SERVER)
    : [];
  return {
    mcpIds,
    extra: {
      ...kept,
      workbarn_thread: rootId,
      workbarn_engine: engine,
      ...(mcpIds.length ? { selected_mcp_server_ids: mcpIds } : {}),
      ...(sessionServers.length ? { selected_session_mcp_servers: sessionServers } : {}),
      // Shown in the header when the agent does not report its model itself (Codex).
      ...(model ? { current_model_id: model } : {}),
    },
  };
}

/**
 * The permission the next agent starts with: full auto stays full auto (each agent names it differently, its
 * `yolo_id`); anything else starts with the new agent's own default.
 */
export function carriedPermission(
  previousMode: string | undefined,
  previousYolo: string | undefined,
  nextYolo: string | undefined
): string | undefined {
  return previousMode && previousYolo && previousMode === previousYolo && nextYolo ? nextYolo : undefined;
}

/** Intro of the conversation history a member receives the first time it is addressed in the group. */
export const JOINED_CONVERSATION_INTRO =
  'You were added to an existing conversation with the user. Below is that conversation so far, for context only:';

/** Every direct message in the group conversation: the member addressed answers, it does not coordinate. */
export const DIRECT_NOTE =
  'The user is talking to you directly in a group conversation with your teammates. Answer the user yourself. ' +
  'Do not delegate, create tasks, spawn agents or message teammates unless the user asks you to involve them.';

/**
 * Every message the user sends to one member, from whichever view or page. Without the note a Leader follows its role
 * ("hand the work to teammates") and the others answer although the user did not turn group chat on. Slash commands go
 * out bare.
 */
export const directInput = (input: string): string =>
  input.trimStart().startsWith('/') ? input : buildEditedInput(input, DIRECT_NOTE);

/** Intro of the group messages a member missed since it last took part. */
export const CATCH_UP_INTRO =
  'Shared group chat record: these are the messages in this group conversation since you last took part, which you ' +
  'have not seen. Treat them as what everyone in the chat already knows; answer the request above.';
/**
 * Hidden catch-up is capped so a long absence cannot flood the member's context; the newest messages win. A single
 * answer (e.g. a full research report the others are asked to review) must fit whole, or reviewers see it cut off.
 */
export const CATCH_UP_LIMIT = 48_000;
const LINE_LIMIT = 24_000;
const clipLine = (text: string): string => (text.length > LINE_LIMIT ? `${text.slice(0, LINE_LIMIT)}…` : text);

/** The hidden record of the messages in `lines` (one per message, oldest first); '' when there are none. */
export function catchUpText(lines: string[]): string {
  if (!lines.length) return '';
  const rows = lines.map(clipLine);
  const kept: string[] = [];
  let size = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    size += rows[index].length + 2;
    if (size > CATCH_UP_LIMIT && kept.length) break;
    kept.unshift(rows[index]);
  }
  const omitted = kept.length < lines.length ? '(Earlier messages omitted.)\n\n' : '';
  return `${CATCH_UP_INTRO}\n\n${omitted}${kept.join('\n\n')}`;
}
